// 本模块负责红笔标注存储的读取、旧路径键兼容折叠、按 ID 增量合并、防抖落盘与读错恢复保护。
import { sanitizeAnnotation } from '../core/annotations.js'
import { normalizePathKey } from '../core/paths.js'

const DEFAULT_SAVE_DELAY = 400

/** 浅拷贝标注列表，防止调用方原地修改内部缓存。 */
export const cloneAnnotationList = (list) => list.map((item) => ({ ...item }))

/** 比较两份标注列表在关键展示与锚定字段上是否一致。 */
export function annotationListsEqual(a, b) {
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

/** 按正文起始偏移、结束偏移与创建时间稳定排序标注列表。 */
export const sortAnnotations = (list) =>
  [...list].sort((a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt)

/** 创建红笔标注持久化存储协调器；仅依赖 platform 存储接口与 core 路径/清洗规则。 */
export function createAnnotationsStore({ platform, notify, saveDelay = DEFAULT_SAVE_DELAY } = {}) {
  const storedFiles = new Map()
  const baselineByPath = new Map()
  const pendingItemPatches = new Map()
  const dirtyUpdates = new Map()
  const dirtyDeletes = new Set()
  // 记录磁盘中尚未迁移的旧格式原始路径键（如混合大小写或正斜杠 UNC 键）及其独有条目，修改时一并迁移清理。
  const legacyRawKeysByKey = new Map()
  const legacyOnlyItemsByKey = new Map()
  let saveTimer = null
  let readFailed = false
  let flushPromise = null
  let corruptNotified = false

  const hasPendingChanges = () =>
    dirtyUpdates.size > 0 || dirtyDeletes.size > 0 || pendingItemPatches.size > 0

  /** 获取或创建某路径键的按 ID 增量补丁桶。 */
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
    const nextList = sortAnnotations([
      ...(storedFiles.get(key) ?? []).filter((entry) => entry.id !== copy.id),
      copy,
    ])
    storedFiles.set(key, nextList)
    baselineByPath.set(key, cloneAnnotationList(nextList))

    if (dirtyDeletes.has(key)) {
      dirtyDeletes.delete(key)
      pendingItemPatches.delete(key)
      dirtyUpdates.set(key, cloneAnnotationList(nextList))
      return
    }
    if (dirtyUpdates.has(key)) {
      dirtyUpdates.set(key, cloneAnnotationList(nextList))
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
      baselineByPath.set(key, cloneAnnotationList(nextList))
    } else {
      storedFiles.delete(key)
      baselineByPath.delete(key)
    }

    if (dirtyDeletes.has(key)) return
    if (dirtyUpdates.has(key)) {
      if (nextList.length) dirtyUpdates.set(key, cloneAnnotationList(nextList))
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
    const cloned = cloneAnnotationList(sortAnnotations(list))
    if (!cloned.length) {
      recordWholeFileDelete(key)
      return
    }
    storedFiles.set(key, cloned)
    baselineByPath.set(key, cloneAnnotationList(cloned))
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
    if (dirtyUpdates.has(key)) return cloneAnnotationList(dirtyUpdates.get(key))
    const base = Array.isArray(diskList) ? cloneAnnotationList(diskList) : []
    const patch = pendingItemPatches.get(key)
    if (!patch) return sortAnnotations(base)
    const byId = new Map()
    for (const item of base) {
      if (!patch.deletedIds.has(item.id)) byId.set(item.id, item)
    }
    for (const [id, item] of patch.upserts.entries()) {
      if (!patch.deletedIds.has(id)) byId.set(id, { ...item })
    }
    return sortAnnotations([...byId.values()])
  }

  /** 对比磁盘基线与最新全量标注，仅将有变化的条目差异写入条目级增量队列。 */
  function commitDiff(key, currentAll) {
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
      if (!prev || !annotationListsEqual([prev], [item])) {
        recordItemUpsert(key, item)
        changed = true
      }
    }
    return changed
  }

  /**
   * 从平台读取标注存储：
   * - 按 normalizePathKey 折叠同名但大小写/分隔符不同的历史路径键（含 UNC 网络共享路径），按 ID 去重合并；
   * - preserveDirty 时将未落盘的本地增删改叠加到磁盘最新内容上；
   * - 读取失败时进入保护态暂停写入，避免覆盖原有磁盘文件。
   */
  async function load({ preserveDirty = false, reportFailure = true } = {}) {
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

      const files = res?.files && typeof res.files === 'object' ? res.files : {}
      const diskByIdByKey = new Map()
      const canonicalIdsByKey = new Map()
      legacyRawKeysByKey.clear()
      legacyOnlyItemsByKey.clear()

      // 第一轮先采纳规范键上的条目，确保同一 ID 在规范键与旧键并存时以较新的规范键为准。
      const legacyEntries = []
      for (const [rawKey, list] of Object.entries(files)) {
        const key = normalizePathKey(rawKey)
        if (!key || !Array.isArray(list)) continue
        const clean = list.map(sanitizeAnnotation).filter(Boolean)
        if (rawKey === key) {
          if (!clean.length) continue
          let byId = diskByIdByKey.get(key)
          if (!byId) {
            byId = new Map()
            diskByIdByKey.set(key, byId)
          }
          let canonicalIds = canonicalIdsByKey.get(key)
          if (!canonicalIds) {
            canonicalIds = new Set()
            canonicalIdsByKey.set(key, canonicalIds)
          }
          for (const item of clean) {
            byId.set(item.id, item)
            canonicalIds.add(item.id)
          }
        } else {
          legacyEntries.push([rawKey, key, clean])
        }
      }

      // 第二轮折叠历史非规范路径键（例如升级前混合大小写 UNC 键），按 ID 合并保留原有标注。
      for (const [rawKey, key, clean] of legacyEntries) {
        let rawSet = legacyRawKeysByKey.get(key)
        if (!rawSet) {
          rawSet = new Set()
          legacyRawKeysByKey.set(key, rawSet)
        }
        rawSet.add(rawKey)
        if (!clean.length) continue

        let byId = diskByIdByKey.get(key)
        if (!byId) {
          byId = new Map()
          diskByIdByKey.set(key, byId)
        }
        const canonicalIds = canonicalIdsByKey.get(key)
        let legacyOnly = legacyOnlyItemsByKey.get(key)
        for (const item of clean) {
          if (canonicalIds?.has(item.id)) continue
          if (!byId.has(item.id)) byId.set(item.id, item)
          if (!legacyOnly) {
            legacyOnly = new Map()
            legacyOnlyItemsByKey.set(key, legacyOnly)
          }
          if (!legacyOnly.has(item.id)) legacyOnly.set(item.id, item)
        }
      }

      const diskFiles = new Map()
      for (const [key, byId] of diskByIdByKey.entries()) {
        if (byId.size) diskFiles.set(key, sortAnnotations([...byId.values()]))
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
          : sortAnnotations(cloneAnnotationList(diskFiles.get(key) ?? []))
        if (merged.length) {
          storedFiles.set(key, merged)
          baselineByPath.set(key, cloneAnnotationList(merged))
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

  /** 将当前窗口改动的条目与整文件变更增量落盘；若涉及旧格式路径键则同事务迁移并清理旧键。 */
  async function flush({ waitFor = null } = {}) {
    clearTimeout(saveTimer)
    saveTimer = null
    if (waitFor) await waitFor
    if (flushPromise) {
      await flushPromise
      if (!hasPendingChanges()) return
    }
    if (!hasPendingChanges() || readFailed) return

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

      const touchedKeys = new Set([
        ...sentUpdates.keys(),
        ...sentDeletes,
        ...sentItemPatches.keys(),
      ])
      const sentLegacyDeletes = new Map()
      const deleteSet = new Set(sentDeletes)
      for (const key of touchedKeys) {
        const legacyRawKeys = legacyRawKeysByKey.get(key)
        if (!legacyRawKeys?.size) continue
        const retired = new Set(legacyRawKeys)
        sentLegacyDeletes.set(key, retired)
        for (const rawKey of retired) deleteSet.add(rawKey)
      }

      const updates = {}
      for (const [key, list] of sentUpdates.entries()) updates[key] = cloneAnnotationList(list)
      const deletes = [...deleteSet]
      const itemPatches = {}
      for (const [key, patch] of sentItemPatches.entries()) {
        const upsertMap = new Map()
        // 清理旧路径键时，把仅存于旧键且未被本次删除的标注一并迁移进规范键，避免退场丢失或覆盖他窗规范键改动。
        if (sentLegacyDeletes.has(key)) {
          const legacyItems = legacyOnlyItemsByKey.get(key)
          if (legacyItems) {
            for (const [id, legacyItem] of legacyItems.entries()) {
              if (!patch.deletedIds.has(id) && !patch.upserts.has(id)) {
                upsertMap.set(id, { ...legacyItem })
              }
            }
          }
        }
        for (const [id, item] of patch.upserts.entries()) upsertMap.set(id, { ...item })
        const upserts = [...upsertMap.values()]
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
            if (list.length) files[key] = cloneAnnotationList(list)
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
        for (const [key, retired] of sentLegacyDeletes.entries()) {
          const currentRawKeys = legacyRawKeysByKey.get(key)
          if (!currentRawKeys) continue
          for (const rawKey of retired) currentRawKeys.delete(rawKey)
          if (!currentRawKeys.size) {
            legacyRawKeysByKey.delete(key)
            legacyOnlyItemsByKey.delete(key)
          }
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

  /** 启动防抖落盘定时器；读失败保护状态下跳过，避免覆盖原文件。 */
  function scheduleSave() {
    if (readFailed) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flush()
    }, saveDelay)
    saveTimer?.unref?.()
  }

  /** 重置未落盘的增量队列与损坏提示标志（仅在 init 重新装载存储前调用）。 */
  function resetPending() {
    clearTimeout(saveTimer)
    saveTimer = null
    dirtyUpdates.clear()
    dirtyDeletes.clear()
    pendingItemPatches.clear()
    corruptNotified = false
  }

  return {
    get: (key) => cloneAnnotationList(storedFiles.get(key) ?? []),
    has: (key) => storedFiles.has(key),
    getBaseline: (key) => cloneAnnotationList(baselineByPath.get(key) ?? []),
    hasBaseline: (key) => baselineByPath.has(key),
    hasPendingChanges,
    isReadFailed: () => readFailed,
    recordItemUpsert,
    recordItemDelete,
    recordWholeFileUpdate,
    recordWholeFileDelete,
    commitDiff,
    load,
    flush,
    scheduleSave,
    resetPending,
  }
}
