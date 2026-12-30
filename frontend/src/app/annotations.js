// 本模块负责非侵入式红笔校对（划线 / 更改 / 备注）的文档级增删改、重锚定位、未定位保留、草稿同步与生命周期协调。
import {
  ANNOTATION_KINDS,
  MAX_QUOTE_LENGTH,
  createAnnotationFromText,
  normalizeAnnotationPath,
  reanchorAnnotationsPartitioned,
  sanitizeAnnotation,
} from '../core/annotations.js'
import { isDirty } from '../core/document.js'
import {
  annotationListsEqual,
  cloneAnnotationList,
  createAnnotationsStore,
  sortAnnotations,
} from './annotations-store.js'

export { createRedPenController } from './red-pen-controller.js'

const MAX_NOTE_LENGTH = 4000
const VALID_KINDS = new Set(ANNOTATION_KINDS)

/** 按校对类型规整 kind、replacement 与 note；保留 replacement 首尾空白与换行，仅在空串时降级类型。 */
function normalizePayload({ kind, replacement = '', note = '' } = {}) {
  const rawReplacement = String(replacement ?? '')
  const cleanNote = String(note ?? '').trim().slice(0, MAX_NOTE_LENGTH)
  const hasReplacement = rawReplacement.length > 0
  const rawKind = VALID_KINDS.has(kind) ? kind : hasReplacement ? 'replace' : cleanNote ? 'note' : 'mark'
  if (rawKind === 'mark') return { kind: 'mark', replacement: '', note: '' }
  if (rawKind === 'replace') {
    if (hasReplacement) return { kind: 'replace', replacement: rawReplacement, note: cleanNote }
    return cleanNote ? { kind: 'note', replacement: '', note: cleanNote } : { kind: 'mark', replacement: '', note: '' }
  }
  return cleanNote ? { kind: 'note', replacement: '', note: cleanNote } : { kind: 'mark', replacement: '', note: '' }
}

/** 将标注列表按当前文档正文重新锚定，分离已定位与暂时未定位条目（避免编码切换或外部修改导致丢失）。 */
function partitionReanchored(content, list) {
  const { anchored = [], dormant = [] } = reanchorAnnotationsPartitioned(content, list)
  return { anchored: sortAnnotations(anchored), dormant: sortAnnotations(dormant) }
}

/** 创建红笔标注协调器；底层存储与增量合并委托给 annotations-store，保持 app 层不碰界面。 */
export function createAnnotations({ workspace, platform, notify } = {}) {
  const store = createAnnotationsStore({ platform, notify })
  const byDoc = new WeakMap()
  const dormantByDoc = new WeakMap()
  const pathByDoc = new WeakMap()
  const dirtyMappedDocs = new WeakSet()
  const listeners = new Set()
  let initialized = false
  let recoverPromise = null
  let syncPromise = null

  const allForDoc = (doc) => {
    if (!doc) return []
    const anchored = byDoc.get(doc) ?? []
    const dormant = dormantByDoc.get(doc) ?? []
    return dormant.length ? sortAnnotations([...anchored, ...dormant]) : anchored
  }

  const emit = (doc) => {
    const snapshot = forDoc(doc)
    for (const listener of listeners) listener(doc, snapshot)
  }

  /** 同步未存盘草稿的红笔列表到 doc.draftAnnotations，供草稿跨重启持久化（#15）。 */
  function syncDraftAnnotations(doc, list) {
    if (!workspace || !doc || doc.path) return
    const current = Array.isArray(doc.draftAnnotations) ? doc.draftAnnotations : []
    if (annotationListsEqual(current, list)) return
    workspace.update(doc, { draftAnnotations: cloneAnnotationList(list) })
  }

  /** 将候选标注全集按当前文档重新锚定，分离显示列表与未定位列表；不主动写回磁盘。 */
  function applyPoolToDoc(doc, pool, { emitIfUnchanged = false } = {}) {
    const { anchored, dormant } = partitionReanchored(doc.content, pool)
    const prevAnchored = byDoc.get(doc) ?? []
    const prevDormant = dormantByDoc.get(doc) ?? []
    const changed = !annotationListsEqual(anchored, prevAnchored) || !annotationListsEqual(dormant, prevDormant)
    byDoc.set(doc, anchored)
    dormantByDoc.set(doc, dormant)
    if (changed || emitIfUnchanged) emit(doc)
    return changed
  }

  /** 触发一次保存或读失败重试，保持用户主动编辑后的统一持久化语义。 */
  function triggerPersist({ immediate = false } = {}) {
    if (store.isReadFailed()) {
      retryLoadOnUserEdit()
      return
    }
    if (immediate) void store.flush({ waitFor: recoverPromise })
    else store.scheduleSave()
  }

  /** 将磁盘上的最新标注与已打开文档合并同步（窗口获焦、重新打开文件与读失败恢复共用）。 */
  async function syncFromDisk({ targetDocs = null, force = false } = {}) {
    if (syncPromise) {
      if (!force) return syncPromise
      await syncPromise
    }
    syncPromise = (async () => {
      const openDocs = workspace?.docs ?? []
      const refreshSet = new Set(openDocs)
      if (Array.isArray(targetDocs)) {
        for (const doc of targetDocs) {
          if (doc && (!workspace || workspace.docs.includes(doc))) refreshSet.add(doc)
        }
      }
      const prevBaselines = new Map()
      for (const doc of refreshSet) {
        const key = normalizeAnnotationPath(doc?.path)
        if (key && !prevBaselines.has(key)) {
          prevBaselines.set(key, store.getBaseline(key))
        }
      }

      const ok = await store.load({ preserveDirty: true, reportFailure: false })
      if (!ok) return false

      for (const doc of refreshSet) {
        if (!doc) continue
        if (workspace && !workspace.docs.includes(doc)) continue
        const key = normalizeAnnotationPath(doc.path)
        if (!key) continue
        const latest = store.get(key)

        if (!dirtyMappedDocs.has(doc)) {
          applyPoolToDoc(doc, latest)
          continue
        }

        // 正在编辑的脏文档：保留本地编辑偏移与删除，仅合入其他窗口的新增/外部删除。
        const prevBaseline = prevBaselines.get(key) ?? []
        const prevIds = new Set(prevBaseline.map((item) => item.id))
        const latestById = new Map(latest.map((item) => [item.id, item]))
        const currentAnchored = byDoc.get(doc) ?? []
        const currentDormant = dormantByDoc.get(doc) ?? []
        const keptAnchored = []
        const keptDormant = []
        const seenLocalIds = new Set()

        for (const item of currentAnchored) {
          seenLocalIds.add(item.id)
          const remote = latestById.get(item.id)
          if (!remote) continue
          keptAnchored.push({
            ...item,
            kind: remote.kind,
            replacement: remote.replacement,
            note: remote.note,
          })
        }
        for (const item of currentDormant) {
          seenLocalIds.add(item.id)
          const remote = latestById.get(item.id)
          if (!remote) continue
          keptDormant.push({ ...remote })
        }

        const externalAdded = latest.filter((item) => !prevIds.has(item.id) && !seenLocalIds.has(item.id))
        if (externalAdded.length) {
          const { anchored: addedAnchored, dormant: addedDormant } = partitionReanchored(doc.content, externalAdded)
          keptAnchored.push(...addedAnchored)
          keptDormant.push(...addedDormant)
        }

        const nextAnchored = sortAnnotations(keptAnchored)
        const nextDormant = sortAnnotations(keptDormant)
        const changed = !annotationListsEqual(nextAnchored, currentAnchored) || !annotationListsEqual(nextDormant, currentDormant)
        byDoc.set(doc, nextAnchored)
        dormantByDoc.set(doc, nextDormant)
        if (changed) emit(doc)
      }

      if (store.hasPendingChanges() && !store.isReadFailed()) store.scheduleSave()
      return true
    })().finally(() => {
      syncPromise = null
    })
    return syncPromise
  }

  /** 读失败状态下，在下一次用户主动编辑前重试一次读取；成功后按 ID 合并磁盘已有标注与本地新改动。 */
  function retryLoadOnUserEdit() {
    if (!store.isReadFailed() || recoverPromise) return
    recoverPromise = syncFromDisk({ force: true }).finally(() => {
      recoverPromise = null
    })
  }

  /** 将当前窗口改动的标注增量落盘（若有进行中的读失败恢复则先等待恢复完成）。 */
  function flush() {
    return store.flush({ waitFor: recoverPromise })
  }

  /** 将某个已打开文档与持久化的红笔标注对齐（仅重锚不写回磁盘，可选异步拉取跨窗口最新磁盘变更）。 */
  function attachDoc(doc, { refreshFromDisk = false } = {}) {
    if (!doc) return
    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    dirtyMappedDocs.delete(doc)

    if (!key) {
      const sourceList =
        Array.isArray(doc.draftAnnotations) && doc.draftAnnotations.length ? doc.draftAnnotations : allForDoc(doc)
      applyPoolToDoc(doc, sourceList, { emitIfUnchanged: true })
      const nextAll = allForDoc(doc)
      if (Array.isArray(doc.draftAnnotations) && !annotationListsEqual(nextAll, doc.draftAnnotations)) {
        syncDraftAnnotations(doc, nextAll)
      }
      return
    }

    applyPoolToDoc(doc, store.get(key), { emitIfUnchanged: true })
    if (refreshFromDisk && initialized && !store.isReadFailed()) {
      void syncFromDisk({ targetDocs: [doc] })
    }
  }

  /** 返回当前文档已定位到正文的红笔标注列表（编辑器与阅读页仅渲染此列表）。 */
  function forDoc(doc) {
    if (!doc) return []
    return cloneAnnotationList(byDoc.get(doc) ?? [])
  }

  /** 返回当前文档暂时无法定位的红笔标注列表（供列表弹窗展示，待正文恢复后自动重锚）。 */
  function dormantForDoc(doc) {
    if (!doc) return []
    return cloneAnnotationList(dormantByDoc.get(doc) ?? [])
  }

  /** 添加或更新选区红笔标注（划线 / 更改 / 备注）；超长选区拒绝截断，相同范围合并保留或升级。 */
  function addMark(doc, range, { kind, replacement = '', note = '' } = {}) {
    if (!doc || !range) return null
    if (range.to - range.from > MAX_QUOTE_LENGTH) return null

    const hasExplicitKind = VALID_KINDS.has(kind)
    const rawReplacement = String(replacement ?? '')
    const cleanNote = String(note ?? '').trim().slice(0, MAX_NOTE_LENGTH)
    const payload = normalizePayload({
      kind: hasExplicitKind ? kind : rawReplacement.length > 0 ? 'replace' : cleanNote ? 'note' : 'mark',
      replacement: rawReplacement,
      note: cleanNote,
    })
    const candidate = createAnnotationFromText(doc.content, {
      from: range.from,
      to: range.to,
      ...payload,
    })
    if (!candidate) return null

    const current = byDoc.get(doc) ?? []
    const existingIndex = current.findIndex((item) => item.from === candidate.from && item.to === candidate.to)
    let savedItem = candidate
    let next
    if (existingIndex >= 0) {
      const existing = current[existingIndex]
      const keepExisting = !hasExplicitKind && rawReplacement.length === 0 && !cleanNote
      const merged = keepExisting
        ? { kind: existing.kind, replacement: existing.replacement, note: existing.note }
        : normalizePayload({
            kind: hasExplicitKind
              ? kind
              : rawReplacement.length > 0
                ? 'replace'
                : cleanNote
                  ? existing.replacement.length > 0
                    ? 'replace'
                    : 'note'
                  : existing.kind,
            replacement:
              rawReplacement.length > 0
                ? rawReplacement
                : kind === 'replace'
                  ? existing.replacement
                  : hasExplicitKind
                    ? ''
                    : existing.replacement,
            note: cleanNote || (kind === 'mark' ? '' : existing.note),
          })
      savedItem = {
        ...existing,
        quote: candidate.quote,
        prefix: candidate.prefix,
        suffix: candidate.suffix,
        ...merged,
      }
      next = [...current]
      next[existingIndex] = savedItem
    } else {
      next = [...current, candidate]
    }

    byDoc.set(doc, sortAnnotations(next))
    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    if (key) {
      store.recordItemUpsert(key, savedItem)
      triggerPersist()
    } else {
      syncDraftAnnotations(doc, allForDoc(doc))
    }
    emit(doc)
    return { ...savedItem }
  }

  /** 更新已有红笔标注（含未定位条目）的类型、建议改字与备注说明。 */
  function updateAnnotation(doc, id, { kind, replacement = '', note = '' } = {}) {
    if (!doc || !id) return null
    const anchored = byDoc.get(doc) ?? []
    const anchoredIdx = anchored.findIndex((item) => item.id === id)
    const dormant = dormantByDoc.get(doc) ?? []
    const dormantIdx = anchoredIdx < 0 ? dormant.findIndex((item) => item.id === id) : -1
    if (anchoredIdx < 0 && dormantIdx < 0) return null

    const normalized = normalizePayload({ kind, replacement, note })
    let updated
    if (anchoredIdx >= 0) {
      updated = { ...anchored[anchoredIdx], ...normalized }
      const next = [...anchored]
      next[anchoredIdx] = updated
      byDoc.set(doc, sortAnnotations(next))
    } else {
      updated = { ...dormant[dormantIdx], ...normalized }
      const next = [...dormant]
      next[dormantIdx] = updated
      dormantByDoc.set(doc, sortAnnotations(next))
    }

    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    if (key) {
      store.recordItemUpsert(key, updated)
      triggerPersist()
    } else {
      syncDraftAnnotations(doc, allForDoc(doc))
    }
    emit(doc)
    return { ...updated }
  }

  /** 兼容旧调用：仅更新已有标注的备注文字（清空备注且无改字建议时退回纯红笔划线）。 */
  function updateNote(doc, id, note) {
    if (!doc || !id) return null
    const existing =
      (byDoc.get(doc) ?? []).find((item) => item.id === id) ??
      (dormantByDoc.get(doc) ?? []).find((item) => item.id === id)
    if (!existing) return null
    const cleanNote = String(note ?? '').trim().slice(0, MAX_NOTE_LENGTH)
    const nextKind = existing.replacement.length > 0 ? 'replace' : cleanNote ? 'note' : 'mark'
    return updateAnnotation(doc, id, { kind: nextKind, replacement: existing.replacement, note: cleanNote })
  }

  /** 删除单条红笔标注（覆盖已定位与未定位条目）。 */
  function remove(doc, id) {
    if (!doc || !id) return false
    const anchored = byDoc.get(doc) ?? []
    const dormant = dormantByDoc.get(doc) ?? []
    const nextAnchored = anchored.filter((item) => item.id !== id)
    const nextDormant = dormant.filter((item) => item.id !== id)
    if (nextAnchored.length === anchored.length && nextDormant.length === dormant.length) return false

    byDoc.set(doc, nextAnchored)
    dormantByDoc.set(doc, nextDormant)
    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    if (key) {
      store.recordItemDelete(key, id)
      triggerPersist()
    } else {
      syncDraftAnnotations(doc, allForDoc(doc))
    }
    emit(doc)
    return true
  }

  /** 清空指定文档的全部红笔标注（同时清理已定位与未定位条目）。 */
  function clearDoc(doc) {
    if (!doc) return false
    const anchored = byDoc.get(doc) ?? []
    const dormant = dormantByDoc.get(doc) ?? []
    if (!anchored.length && !dormant.length) return false

    byDoc.set(doc, [])
    dormantByDoc.set(doc, [])
    dirtyMappedDocs.delete(doc)
    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    if (key) {
      store.recordWholeFileDelete(key)
      triggerPersist()
    } else {
      syncDraftAnnotations(doc, [])
    }
    emit(doc)
    return true
  }

  /**
   * 接收编辑器文档改动后增量映射得到的最新已定位标注列表：
   * - 始终保留 dormantByDoc 中的未定位标注不被误删；
   * - 有路径且处于未保存编辑态时先仅更新内存，待 Ctrl+S 保存后落盘，避免“不保存”关闭破坏原文件标注。
   */
  function syncMapped(doc, mappedList) {
    if (!doc || !Array.isArray(mappedList)) return
    const clean = sortAnnotations(mappedList.map(sanitizeAnnotation).filter(Boolean))
    const current = byDoc.get(doc) ?? []
    if (annotationListsEqual(clean, current)) return

    byDoc.set(doc, clean)
    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    if (!key) {
      syncDraftAnnotations(doc, allForDoc(doc))
      emit(doc)
      return
    }

    if (isDirty(doc)) {
      dirtyMappedDocs.add(doc)
      emit(doc)
      return
    }

    // 正文已回到已保存状态（例如 Ctrl+Z 撤销回原点，或干净文档直接映射）：对比磁盘基线按需同步。
    const nextAll = allForDoc(doc)
    const baseline = store.getBaseline(key)
    if (annotationListsEqual(nextAll, baseline)) {
      dirtyMappedDocs.delete(doc)
      emit(doc)
      return
    }
    dirtyMappedDocs.delete(doc)
    if (store.commitDiff(key, nextAll)) triggerPersist()
    emit(doc)
  }

  /** 处理文档路径变化（首次保存、另存为复制、原子改名迁移）。 */
  function handlePathChange(doc, changed) {
    const prevKey = pathByDoc.get(doc) ?? ''
    const nextKey = normalizeAnnotationPath(doc.path)
    if (nextKey === prevKey) return

    const allCurrent = allForDoc(doc)
    const pathChangeKind = changed.lastPathChangeKind ?? doc.lastPathChangeKind ?? null
    const isAtomicRename = pathChangeKind === 'rename'
    const hasOtherWithPrevKey =
      Boolean(prevKey) &&
      workspace.docs.some((other) => other !== doc && normalizeAnnotationPath(other.path) === prevKey)

    pathByDoc.set(doc, nextKey)
    dirtyMappedDocs.delete(doc)

    if (allCurrent.length) {
      if (isAtomicRename && prevKey && !hasOtherWithPrevKey) {
        store.recordWholeFileDelete(prevKey)
      }
      if (nextKey) {
        store.recordWholeFileUpdate(nextKey, allCurrent)
        // 未存盘草稿首次保存后，把 draftAnnotations 迁移到 annotations.json 并清空草稿内冗余副本。
        if (doc.draftAnnotations?.length) workspace.update(doc, { draftAnnotations: [] })
        triggerPersist({ immediate: true })
      }
      emit(doc)
      return
    }

    if (nextKey && store.has(nextKey)) {
      attachDoc(doc, { refreshFromDisk: true })
      return
    }

    if (isAtomicRename && prevKey && !hasOtherWithPrevKey && (store.has(prevKey) || store.hasBaseline(prevKey))) {
      store.recordWholeFileDelete(prevKey)
      if (!store.isReadFailed()) void flush()
    }
    if (nextKey && doc.draftAnnotations?.length) workspace.update(doc, { draftAnnotations: [] })
  }

  /** 读取持久化标注并绑定工作区生命周期事件（另存为复制、改名迁移、保存落盘与重载恢复）。 */
  async function init() {
    store.resetPending()
    await store.load({ preserveDirty: false, reportFailure: true })

    if (!initialized && workspace) {
      initialized = true
      workspace.on('add', (doc) => attachDoc(doc, { refreshFromDisk: true }))
      workspace.on('remove', (doc) => {
        dirtyMappedDocs.delete(doc)
      })
      workspace.on('change', (doc, changed) => {
        if ('path' in changed) {
          handlePathChange(doc, changed)
        } else if ('saved' in changed && !('content' in changed) && doc.saved != null && !isDirty(doc)) {
          // 同一路径按 Ctrl+S 保存正文后，将编辑期间暂缓的标注位移/删除差异写入磁盘。
          if (dirtyMappedDocs.has(doc)) {
            const key = normalizeAnnotationPath(doc.path)
            dirtyMappedDocs.delete(doc)
            if (key && store.commitDiff(key, allForDoc(doc))) triggerPersist({ immediate: true })
          }
        }

        // 外部重载或换编码重读时，按全集（含未定位条目）或放弃脏编辑后的磁盘基线重新锚定。
        if ('content' in changed && ('bytes' in changed || 'saved' in changed || 'encoding' in changed)) {
          const key = normalizeAnnotationPath(doc.path)
          const hadDirtyEdits = dirtyMappedDocs.has(doc)
          dirtyMappedDocs.delete(doc)
          const pool =
            hadDirtyEdits && key
              ? store.hasBaseline(key)
                ? store.getBaseline(key)
                : store.has(key)
                  ? store.get(key)
                  : allForDoc(doc)
              : allForDoc(doc)
          if (pool.length) applyPoolToDoc(doc, pool)
          else if (key && store.has(key)) applyPoolToDoc(doc, store.get(key))
        } else if ('content' in changed && doc.reading) {
          // 阅读模式本地修改正文（如勾选任务或采纳更改）：仅重锚已定位条目并尝试唤醒未定位条目，
          // 不把因本地编辑/采纳被替换掉的条目误转入未定位列表。
          const currentAnchored = byDoc.get(doc) ?? []
          const currentDormant = dormantByDoc.get(doc) ?? []
          if (currentAnchored.length || currentDormant.length) {
            const key = normalizeAnnotationPath(doc.path)
            if (key && isDirty(doc)) dirtyMappedDocs.add(doc)
            const nextAnchored = partitionReanchored(doc.content, currentAnchored).anchored
            const { anchored: woken, dormant: stillDormant } = partitionReanchored(doc.content, currentDormant)
            const mergedAnchored = woken.length ? sortAnnotations([...nextAnchored, ...woken]) : nextAnchored
            const changedLists =
              !annotationListsEqual(mergedAnchored, currentAnchored) || !annotationListsEqual(stillDormant, currentDormant)
            byDoc.set(doc, mergedAnchored)
            dormantByDoc.set(doc, stillDormant)
            if (!key) syncDraftAnnotations(doc, allForDoc(doc))
            if (changedLists) emit(doc)
          }
        }
      })
    }

    for (const doc of workspace?.docs ?? []) attachDoc(doc)
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return {
    init,
    flush,
    syncFromDisk,
    forDoc,
    dormantForDoc,
    addMark,
    updateAnnotation,
    updateNote,
    remove,
    clearDoc,
    syncMapped,
    subscribe,
    isReadFailed: store.isReadFailed,
  }
}
