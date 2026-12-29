// 本模块负责非侵入式红笔校对（划线 / 更改 / 备注）的数据协调、跨窗口条目级增量合并、未定位保留与草稿持久化迁移。
import {
  ANNOTATION_KINDS,
  MAX_QUOTE_LENGTH,
  createAnnotationFromText,
  normalizeAnnotationPath,
  reanchorAnnotationsPartitioned,
  sanitizeAnnotation,
} from '../core/annotations.js'
import { isDirty } from '../core/document.js'

export { createRedPenController } from './red-pen-controller.js'

const SAVE_DELAY = 400
const MAX_NOTE_LENGTH = 4000
const VALID_KINDS = new Set(ANNOTATION_KINDS)

const cloneList = (list) => list.map((item) => ({ ...item }))

const listsEqual = (a, b) => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x.id !== y.id ||
      x.kind !== y.kind ||
      x.from !== y.from ||
      x.to !== y.to ||
      x.quote !== y.quote ||
      x.replacement !== y.replacement ||
      x.note !== y.note
    ) {
      return false
    }
  }
  return true
}

const sortMarks = (list) => [...list].sort((a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt)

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
  return { anchored: sortMarks(anchored), dormant: sortMarks(dormant) }
}

/** 创建红笔标注协调器；系统存储和提示由外部注入，保持 app 层不碰界面。 */
export function createAnnotations({ workspace, platform, notify } = {}) {
  const storedFiles = new Map()
  const baselineByPath = new Map()
  const pendingItemPatches = new Map()
  const dirtyUpdates = new Map()
  const dirtyDeletes = new Set()
  const byDoc = new WeakMap()
  const dormantByDoc = new WeakMap()
  const pathByDoc = new WeakMap()
  const dirtyMappedDocs = new WeakSet()
  const listeners = new Set()
  let saveTimer = null
  let initialized = false
  let readFailed = false
  let recoverPromise = null
  let syncPromise = null
  let flushPromise = null
  let corruptNotified = false

  const allForDoc = (doc) => {
    if (!doc) return []
    const anchored = byDoc.get(doc) ?? []
    const dormant = dormantByDoc.get(doc) ?? []
    return dormant.length ? sortMarks([...anchored, ...dormant]) : anchored
  }

  const hasPendingDiskChanges = () =>
    dirtyUpdates.size > 0 || dirtyDeletes.size > 0 || pendingItemPatches.size > 0

  const emit = (doc) => {
    const snapshot = forDoc(doc)
    for (const listener of listeners) listener(doc, snapshot)
  }

  /** 获取或创建某路径的按 ID 增量补丁桶。 */
  function ensurePatchEntry(key) {
    let entry = pendingItemPatches.get(key)
    if (!entry) {
      entry = { upserts: new Map(), deletedIds: new Set() }
      pendingItemPatches.set(key, entry)
    }
    return entry
  }

  /** 将单条新增或更新的标注记入条目级增量队列，同时刷新本地合并快照与基线。 */
  function recordItemUpsert(key, item) {
    if (!key || !item?.id) return
    const copy = { ...item }
    const nextList = sortMarks([...(storedFiles.get(key) ?? []).filter((entry) => entry.id !== copy.id), copy])
    storedFiles.set(key, nextList)
    baselineByPath.set(key, cloneList(nextList))

    if (dirtyDeletes.has(key)) {
      dirtyDeletes.delete(key)
      pendingItemPatches.delete(key)
      dirtyUpdates.set(key, cloneList(nextList))
      return
    }
    if (dirtyUpdates.has(key)) {
      dirtyUpdates.set(key, cloneList(nextList))
      return
    }
    const patch = ensurePatchEntry(key)
    patch.deletedIds.delete(copy.id)
    patch.upserts.set(copy.id, copy)
  }

  /** 将单条删除的标注 ID 记入条目级增量队列，不覆盖同文件其他窗口新增的标注。 */
  function recordItemDelete(key, id) {
    if (!key || !id) return
    const nextList = (storedFiles.get(key) ?? []).filter((entry) => entry.id !== id)
    if (nextList.length) {
      storedFiles.set(key, nextList)
      baselineByPath.set(key, cloneList(nextList))
    } else {
      storedFiles.delete(key)
      baselineByPath.delete(key)
    }

    if (dirtyDeletes.has(key)) return
    if (dirtyUpdates.has(key)) {
      if (nextList.length) dirtyUpdates.set(key, cloneList(nextList))
      else {
        dirtyUpdates.delete(key)
        dirtyDeletes.add(key)
      }
      return
    }
    const patch = ensurePatchEntry(key)
    patch.upserts.delete(id)
    patch.deletedIds.add(id)
  }

  /** 记录整份文件级别的标注写入（用于首次保存、另存为复制与原子改名迁移）。 */
  function recordWholeFileUpdate(key, list) {
    if (!key) return
    const cloned = cloneList(sortMarks(list))
    if (!cloned.length) {
      recordWholeFileDelete(key)
      return
    }
    storedFiles.set(key, cloned)
    baselineByPath.set(key, cloneList(cloned))
    dirtyUpdates.set(key, cloned)
    dirtyDeletes.delete(key)
    pendingItemPatches.delete(key)
  }

  /** 记录整份文件级别的标注删除（用于清空全部或原子改名移除旧路径）。 */
  function recordWholeFileDelete(key) {
    if (!key) return
    storedFiles.delete(key)
    baselineByPath.delete(key)
    dirtyUpdates.delete(key)
    pendingItemPatches.delete(key)
    dirtyDeletes.add(key)
  }

  /** 将尚未落盘的本地增删改增量叠加到磁盘最新列表上，供多窗口同步与读失败恢复复用。 */
  function mergeFileWithPending(diskList, key) {
    if (dirtyDeletes.has(key)) return []
    if (dirtyUpdates.has(key)) return cloneList(dirtyUpdates.get(key))
    const base = Array.isArray(diskList) ? cloneList(diskList) : []
    const patch = pendingItemPatches.get(key)
    if (!patch) return sortMarks(base)
    const byId = new Map()
    for (const item of base) {
      if (!patch.deletedIds.has(item.id)) byId.set(item.id, item)
    }
    for (const [id, item] of patch.upserts.entries()) {
      if (!patch.deletedIds.has(id)) byId.set(id, { ...item })
    }
    return sortMarks([...byId.values()])
  }

  /** 对比磁盘基线与最新全量标注，仅将有变化的条目差异写入条目级增量队列。 */
  function commitDiffToDisk(key, currentAll) {
    const baseline = baselineByPath.get(key) ?? []
    const baseById = new Map(baseline.map((item) => [item.id, item]))
    const nextById = new Map(currentAll.map((item) => [item.id, item]))
    let changed = false

    for (const id of baseById.keys()) {
      if (!nextById.has(id)) {
        recordItemDelete(key, id)
        changed = true
      }
    }
    for (const [id, item] of nextById.entries()) {
      const prev = baseById.get(id)
      if (!prev || !listsEqual([prev], [item])) {
        recordItemUpsert(key, item)
        changed = true
      }
    }
    return changed
  }

  /** 同步未存盘草稿的红笔列表到 doc.draftAnnotations，供草稿跨重启持久化（#15）。 */
  function syncDraftAnnotations(doc, list) {
    if (!workspace || !doc || doc.path) return
    const current = Array.isArray(doc.draftAnnotations) ? doc.draftAnnotations : []
    if (listsEqual(current, list)) return
    workspace.update(doc, { draftAnnotations: cloneList(list) })
  }

  /** 将候选标注全集按当前文档重新锚定，分离显示列表与未定位列表；不主动写回磁盘。 */
  function applyPoolToDoc(doc, pool, { emitIfUnchanged = false } = {}) {
    const { anchored, dormant } = partitionReanchored(doc.content, pool)
    const prevAnchored = byDoc.get(doc) ?? []
    const prevDormant = dormantByDoc.get(doc) ?? []
    const changed = !listsEqual(anchored, prevAnchored) || !listsEqual(dormant, prevDormant)
    byDoc.set(doc, anchored)
    dormantByDoc.set(doc, dormant)
    if (changed || emitIfUnchanged) emit(doc)
    return changed
  }

  /** 从平台读取标注存储；保留并按 ID 合并进行中的内存脏变更，读取失败时暂停写入保护原文件。 */
  async function loadStore({ preserveDirty = false, reportFailure = true } = {}) {
    try {
      let res
      if (typeof platform?.loadAnnotationsStore === 'function') {
        res = await platform.loadAnnotationsStore()
      } else {
        const saved = await platform?.load?.('annotations')
        const files = saved && typeof saved === 'object' && saved.files && typeof saved.files === 'object' ? saved.files : {}
        res = { status: saved ? 'ok' : 'missing', backupPath: '', files }
      }
      readFailed = false
      const diskFiles = new Map()
      const files = res?.files && typeof res.files === 'object' ? res.files : {}
      for (const [rawKey, list] of Object.entries(files)) {
        const key = normalizeAnnotationPath(rawKey)
        if (!key || !Array.isArray(list)) continue
        const clean = sortMarks(list.map(sanitizeAnnotation).filter(Boolean))
        if (clean.length) diskFiles.set(key, clean)
      }

      const allKeys = new Set(diskFiles.keys())
      if (preserveDirty) {
        for (const key of dirtyDeletes) allKeys.add(key)
        for (const key of dirtyUpdates.keys()) allKeys.add(key)
        for (const key of pendingItemPatches.keys()) allKeys.add(key)
      }

      storedFiles.clear()
      baselineByPath.clear()
      for (const key of allKeys) {
        const merged = preserveDirty
          ? mergeFileWithPending(diskFiles.get(key) ?? [], key)
          : sortMarks(cloneList(diskFiles.get(key) ?? []))
        if (merged.length) {
          storedFiles.set(key, merged)
          baselineByPath.set(key, cloneList(merged))
        }
      }

      if (res?.status === 'corrupt_backed_up' && reportFailure && !corruptNotified) {
        corruptNotified = true
        notify?.(`红笔标注文件已损坏，原文件已备份至 ${res.backupPath}。`)
      }
      return true
    } catch (error) {
      console.error(error)
      readFailed = true
      if (reportFailure) notify?.('无法读取红笔标注文件，为保护原有标注已暂停保存。')
      return false
    }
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
          prevBaselines.set(key, cloneList(baselineByPath.get(key) ?? []))
        }
      }

      const ok = await loadStore({ preserveDirty: true, reportFailure: false })
      if (!ok) return false

      for (const doc of refreshSet) {
        if (!doc) continue
        if (workspace && !workspace.docs.includes(doc)) continue
        const key = normalizeAnnotationPath(doc.path)
        if (!key) continue
        const latest = storedFiles.get(key) ?? []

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

        const nextAnchored = sortMarks(keptAnchored)
        const nextDormant = sortMarks(keptDormant)
        const changed = !listsEqual(nextAnchored, currentAnchored) || !listsEqual(nextDormant, currentDormant)
        byDoc.set(doc, nextAnchored)
        dormantByDoc.set(doc, nextDormant)
        if (changed) emit(doc)
      }

      if (hasPendingDiskChanges() && !readFailed) scheduleSave()
      return true
    })().finally(() => {
      syncPromise = null
    })
    return syncPromise
  }

  /** 读失败状态下，在下一次用户主动编辑前重试一次读取；成功后按 ID 合并磁盘已有标注与本地新改动。 */
  function retryLoadOnUserEdit() {
    if (!readFailed || recoverPromise) return
    recoverPromise = syncFromDisk({ force: true }).finally(() => {
      recoverPromise = null
    })
  }

  /** 将当前窗口改动的条目与整文件变更增量落盘；无改动或读失败保护状态下绝对不碰磁盘。 */
  async function flush() {
    clearTimeout(saveTimer)
    saveTimer = null
    if (recoverPromise) await recoverPromise
    if (flushPromise) {
      await flushPromise
      if (!hasPendingDiskChanges()) return
    }
    if (!hasPendingDiskChanges() || readFailed) return

    const run = (async () => {
      const sentUpdates = new Map(dirtyUpdates)
      const sentDeletes = new Set(dirtyDeletes)
      const sentItemPatches = new Map()
      for (const [key, patch] of pendingItemPatches.entries()) {
        if (sentUpdates.has(key) || sentDeletes.has(key)) continue
        sentItemPatches.set(key, {
          upserts: new Map(patch.upserts),
          deletedIds: new Set(patch.deletedIds),
        })
      }

      const updates = {}
      for (const [key, list] of sentUpdates.entries()) updates[key] = cloneList(list)
      const deletes = [...sentDeletes]
      const itemPatches = {}
      for (const [key, patch] of sentItemPatches.entries()) {
        const upserts = [...patch.upserts.values()].map((item) => ({ ...item }))
        const deletedIds = [...patch.deletedIds]
        if (upserts.length || deletedIds.length) itemPatches[key] = { upserts, deletedIds }
      }

      if (!Object.keys(updates).length && !deletes.length && !Object.keys(itemPatches).length) return

      try {
        if (typeof platform?.patchAnnotationsStore === 'function') {
          await platform.patchAnnotationsStore({ updates, deletes, itemPatches })
        } else if (typeof platform?.store === 'function') {
          const files = {}
          for (const [key, list] of storedFiles.entries()) {
            if (list.length) files[key] = cloneList(list)
          }
          await platform.store('annotations', { version: 1, files })
        }

        for (const [key, ref] of sentUpdates.entries()) {
          if (dirtyUpdates.get(key) === ref) dirtyUpdates.delete(key)
        }
        for (const key of sentDeletes) {
          if (!dirtyUpdates.has(key) && !pendingItemPatches.has(key)) dirtyDeletes.delete(key)
        }
        for (const [key, sentPatch] of sentItemPatches.entries()) {
          const current = pendingItemPatches.get(key)
          if (!current) continue
          for (const [id, sentItem] of sentPatch.upserts.entries()) {
            if (current.upserts.get(id) === sentItem) current.upserts.delete(id)
          }
          for (const id of sentPatch.deletedIds) {
            if (!current.upserts.has(id)) current.deletedIds.delete(id)
          }
          if (!current.upserts.size && !current.deletedIds.size) pendingItemPatches.delete(key)
        }
      } catch (error) {
        console.error(error)
        notify?.('红笔标注保存失败，请检查本地数据目录写入权限。')
      }
    })()

    flushPromise = run
    try {
      await run
    } finally {
      if (flushPromise === run) flushPromise = null
    }
  }

  function scheduleSave() {
    if (readFailed) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flush()
    }, SAVE_DELAY)
    saveTimer?.unref?.()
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
      if (Array.isArray(doc.draftAnnotations) && !listsEqual(nextAll, doc.draftAnnotations)) {
        syncDraftAnnotations(doc, nextAll)
      }
      return
    }

    const stored = storedFiles.get(key) ?? []
    applyPoolToDoc(doc, stored, { emitIfUnchanged: true })
    if (refreshFromDisk && initialized && !readFailed) {
      void syncFromDisk({ targetDocs: [doc] })
    }
  }

  /** 返回当前文档已定位到正文的红笔标注列表（编辑器与阅读页仅渲染此列表）。 */
  function forDoc(doc) {
    if (!doc) return []
    return cloneList(byDoc.get(doc) ?? [])
  }

  /** 返回当前文档暂时无法定位的红笔标注列表（供列表弹窗展示，待正文恢复后自动重锚）。 */
  function dormantForDoc(doc) {
    if (!doc) return []
    return cloneList(dormantByDoc.get(doc) ?? [])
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

    byDoc.set(doc, sortMarks(next))
    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    if (key) {
      recordItemUpsert(key, savedItem)
      if (readFailed) retryLoadOnUserEdit()
      else scheduleSave()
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
      byDoc.set(doc, sortMarks(next))
    } else {
      updated = { ...dormant[dormantIdx], ...normalized }
      const next = [...dormant]
      next[dormantIdx] = updated
      dormantByDoc.set(doc, sortMarks(next))
    }

    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    if (key) {
      recordItemUpsert(key, updated)
      if (readFailed) retryLoadOnUserEdit()
      else scheduleSave()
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
      recordItemDelete(key, id)
      if (readFailed) retryLoadOnUserEdit()
      else scheduleSave()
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
      recordWholeFileDelete(key)
      if (readFailed) retryLoadOnUserEdit()
      else scheduleSave()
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
    const clean = sortMarks(mappedList.map(sanitizeAnnotation).filter(Boolean))
    const current = byDoc.get(doc) ?? []
    if (listsEqual(clean, current)) return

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
    const baseline = baselineByPath.get(key) ?? []
    if (listsEqual(nextAll, baseline)) {
      dirtyMappedDocs.delete(doc)
      emit(doc)
      return
    }
    dirtyMappedDocs.delete(doc)
    if (commitDiffToDisk(key, nextAll)) {
      if (readFailed) retryLoadOnUserEdit()
      else scheduleSave()
    }
    emit(doc)
  }

  /** 读取持久化标注并绑定工作区生命周期事件（另存为复制、改名迁移、保存落盘与重载恢复）。 */
  async function init() {
    dirtyUpdates.clear()
    dirtyDeletes.clear()
    pendingItemPatches.clear()
    corruptNotified = false
    await loadStore({ preserveDirty: false, reportFailure: true })

    if (!initialized && workspace) {
      initialized = true
      workspace.on('add', (doc) => attachDoc(doc, { refreshFromDisk: true }))
      workspace.on('remove', (doc) => {
        dirtyMappedDocs.delete(doc)
      })
      workspace.on('change', (doc, changed) => {
        if ('path' in changed) {
          const prevKey = pathByDoc.get(doc) ?? ''
          const nextKey = normalizeAnnotationPath(doc.path)
          if (nextKey !== prevKey) {
            const allCurrent = allForDoc(doc)
            const pathChangeKind = changed.lastPathChangeKind ?? doc.lastPathChangeKind ?? null
            const isAtomicRename = pathChangeKind === 'rename'
            pathByDoc.set(doc, nextKey)
            dirtyMappedDocs.delete(doc)
            if (allCurrent.length) {
              if (
                isAtomicRename &&
                prevKey &&
                !workspace.docs.some((other) => other !== doc && normalizeAnnotationPath(other.path) === prevKey)
              ) {
                recordWholeFileDelete(prevKey)
              }
              if (nextKey) {
                recordWholeFileUpdate(nextKey, allCurrent)
                // 未存盘草稿首次保存后，把 draftAnnotations 迁移到 annotations.json 并清空草稿内冗余副本。
                if (doc.draftAnnotations?.length) {
                  workspace.update(doc, { draftAnnotations: [] })
                }
                if (readFailed) retryLoadOnUserEdit()
                else void flush()
              }
              emit(doc)
            } else if (nextKey && storedFiles.has(nextKey)) {
              attachDoc(doc, { refreshFromDisk: true })
            } else {
              if (
                isAtomicRename &&
                prevKey &&
                !workspace.docs.some((other) => other !== doc && normalizeAnnotationPath(other.path) === prevKey) &&
                (storedFiles.has(prevKey) || baselineByPath.has(prevKey))
              ) {
                recordWholeFileDelete(prevKey)
                if (!readFailed) void flush()
              }
              if (nextKey && doc.draftAnnotations?.length) {
                workspace.update(doc, { draftAnnotations: [] })
              }
            }
          }
        } else if ('saved' in changed && !('content' in changed) && doc.saved != null && !isDirty(doc)) {
          // 同一路径按 Ctrl+S 保存正文后，将编辑期间暂缓的标注位移/删除差异写入磁盘。
          if (dirtyMappedDocs.has(doc)) {
            const key = normalizeAnnotationPath(doc.path)
            dirtyMappedDocs.delete(doc)
            if (key && commitDiffToDisk(key, allForDoc(doc))) {
              if (readFailed) retryLoadOnUserEdit()
              else void flush()
            }
          }
        }

        // 外部重载或换编码重读时，按全集（含未定位条目）或放弃脏编辑后的磁盘基线重新锚定。
        if ('content' in changed && ('bytes' in changed || 'saved' in changed || 'encoding' in changed)) {
          const key = normalizeAnnotationPath(doc.path)
          const hadDirtyEdits = dirtyMappedDocs.has(doc)
          dirtyMappedDocs.delete(doc)
          const pool =
            hadDirtyEdits && key
              ? baselineByPath.get(key) ?? storedFiles.get(key) ?? allForDoc(doc)
              : allForDoc(doc)
          if (pool.length) applyPoolToDoc(doc, pool)
          else if (key && storedFiles.has(key)) applyPoolToDoc(doc, storedFiles.get(key))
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
            const mergedAnchored = woken.length ? sortMarks([...nextAnchored, ...woken]) : nextAnchored
            const changedLists = !listsEqual(mergedAnchored, currentAnchored) || !listsEqual(stillDormant, currentDormant)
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
    isReadFailed: () => readFailed,
  }
}
