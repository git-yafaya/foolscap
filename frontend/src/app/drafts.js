// 本模块负责自动保留草稿与视图位置：支持两阶段交接/孤儿确认，确保异常崩溃也不丢未保存文档。
import { applyChange, fromDraft, isDirty, openDocument, toDraft } from '../core/document.js'
import { LINE_ENDINGS, labelOf } from '../core/encoding.js'
import { RAW_BYTES_RELEASE_THRESHOLD, samePath } from '../core/paths.js'

const SAVE_DELAY = 600
const VIEW_STATE_SAVE_DELAY = 1500
// 脏大文件超过 1600 万字符时跳过定时序列化草稿，避免百兆文档每 600ms 卡顿界面。
const MAX_DRAFT_TEXT_LENGTH = 16_000_000

const nonNegativeInt = (value) => {
  const n = Math.trunc(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

const nonNegativeScroll = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** 从原始 JSON 字符串中提取草稿条目列表（兼容单份草稿对象或 { docs } 包装格式）。 */
function parseDraftEntries(rawJson) {
  const parsed = JSON.parse(rawJson)
  if (!parsed || typeof parsed !== 'object') return []
  if (Array.isArray(parsed.docs)) return parsed.docs
  if (Array.isArray(parsed)) return parsed
  return [parsed]
}

export function createDrafts({ workspace, platform, preferences, notify, session, getViewState, applyViewState } = {}) {
  const isSecondary = Boolean(session?.isSecondary && session?.sessionId)
  const storeKey = isSecondary ? `drafts_${session.sessionId}` : 'drafts'
  let timer
  let viewStateTimer
  let failed = false

  const canReadDisk = () =>
    typeof platform.canReadPaths === 'function' ? platform.canReadPaths() : Boolean(platform.readFileByPath)
  const isRestoreEnabled = () => preferences?.get?.('restoreSession') !== false
  const shouldPersistSession = () => isSecondary || isRestoreEnabled()

  /** 清除定时器并删除当前会话草稿存储（无 removeStore 时回退写空列表）。 */
  async function cleanup() {
    clearTimeout(timer)
    clearTimeout(viewStateTimer)
    timer = null
    viewStateTimer = null
    failed = false
    try {
      if (typeof platform.removeStore === 'function') {
        await platform.removeStore(storeKey)
      } else {
        await platform.store(storeKey, { docs: [], active: -1 })
      }
    } catch (error) {
      console.error(error)
    }
  }

  /** 将所有文档草稿及实时光标/滚动/阅读页码落盘，返回是否完整保存成功。 */
  async function flush({ forceOnce = false } = {}) {
    clearTimeout(timer)
    clearTimeout(viewStateTimer)
    timer = null
    viewStateTimer = null
    if (!forceOnce && !shouldPersistSession()) {
      await cleanup()
      return true
    }
    // 只读的无法识别文件没有可丢的改动，不进草稿。
    const kept = workspace.docs.filter((doc) => !doc.lossy)
    // 桌面端无改动且有路径的文件恢复时会从磁盘重读，草稿里不重复写正文，避免大文件占满内存与磁盘。
    const omitCleanText = canReadDisk()
    const serializable = []
    let skippedOversized = false
    for (const doc of kept) {
      const needsText = !omitCleanText || isDirty(doc) || !doc.path
      if (needsText && (doc.content?.length ?? 0) > MAX_DRAFT_TEXT_LENGTH) {
        skippedOversized = true
        continue
      }
      serializable.push(doc)
    }
    try {
      const payload = {
        docs: serializable.map((doc) => {
          const view = typeof getViewState === 'function' ? getViewState(doc) : null
          const docWithView = view
            ? {
                ...doc,
                cursor: nonNegativeInt(view.cursor ?? doc.cursor),
                scrollTop: nonNegativeScroll(view.scrollTop ?? doc.scrollTop),
                readerPage: nonNegativeInt(view.readerPage ?? doc.readerPage),
              }
            : doc
          return toDraft(docWithView, { omitCleanText })
        }),
        active: serializable.indexOf(workspace.active),
        ...(forceOnce ? { preserveOnce: true } : {}),
      }
      await platform.store(storeKey, payload)
      if (skippedOversized) {
        if (!failed) notify('大文件超出草稿自动缓存上限，请及时按 Ctrl+S 保存。')
        failed = true
        return false
      }
      failed = false
      return true
    } catch (error) {
      console.error(error)
      if (!failed) notify('内容太大，无法自动保留草稿，请及时保存文件。')
      failed = true
      return false
    }
  }

  function schedule() {
    if (!shouldPersistSession()) return
    clearTimeout(timer)
    clearTimeout(viewStateTimer)
    viewStateTimer = null
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, SAVE_DELAY)
    timer?.unref?.()
  }

  /** 光标移动、滚动或翻页后的低频静默留存（1.5 秒空闲后写入，不拖慢编辑体验）。 */
  function scheduleViewState() {
    if (!shouldPersistSession() || timer) return
    clearTimeout(viewStateTimer)
    viewStateTimer = setTimeout(() => {
      viewStateTimer = null
      void flush()
    }, VIEW_STATE_SAVE_DELAY)
    viewStateTimer?.unref?.()
  }

  // 主窗口实时关闭“恢复上次会话”时，立即停止自动留存并清理旧 drafts 文件；重新开启则恢复定时留存。
  if (!isSecondary && typeof preferences?.subscribe === 'function') {
    let prevEnabled = isRestoreEnabled()
    preferences.subscribe((next) => {
      const enabled = next?.restoreSession !== false
      if (enabled === prevEnabled) return
      prevEnabled = enabled
      if (!enabled) void cleanup()
      else schedule()
    })
  }

  async function restoreEntry(entry, readDisk) {
    if (!entry || typeof entry !== 'object') return null
    if (!entry.dirty && entry.path && readDisk) {
      let diskFile
      try {
        diskFile = await platform.readFileByPath(entry.path)
      } catch (error) {
        console.error(error)
        notify(error?.message || `无法读取“${entry.name}”，已跳过。`)
        return null
      }
      if (!diskFile) {
        notify(`找不到“${entry.name}”，文件可能已被移动或删除。`)
        return null
      }
      const { doc, mixedEol } = openDocument(diskFile)
      const releaseBytes = (doc.bytes?.byteLength ?? 0) > RAW_BYTES_RELEASE_THRESHOLD
      applyChange(doc, {
        ...(releaseBytes ? { bytes: null, canReopenFromDisk: true } : {}),
        ...(entry.languagePinned ? { language: entry.language, languagePinned: true } : {}),
        reading: Boolean(entry.reading),
        cursor: nonNegativeInt(entry.cursor),
        scrollTop: nonNegativeScroll(entry.scrollTop),
        readerPage: nonNegativeInt(entry.readerPage),
      })
      if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
      else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
      return doc
    }
    try {
      return fromDraft(entry)
    } catch (error) {
      console.error(error)
      notify(`草稿“${entry.name ?? '未命名'}”已损坏，已跳过。`)
      return null
    }
  }

  /** 读取未确认的孤儿草稿列表，兼容新版两阶段 readOrphanDrafts 与旧版 consumeOrphanDrafts。 */
  async function loadOrphanItems() {
    if (typeof platform.readOrphanDrafts === 'function') {
      const items = await platform.readOrphanDrafts()
      return Array.isArray(items) ? items : []
    }
    if (typeof platform.consumeOrphanDrafts === 'function') {
      const raws = await platform.consumeOrphanDrafts()
      return Array.isArray(raws) ? raws.map((raw) => ({ kind: 'legacy', key: '', raw })) : []
    }
    return []
  }

  return {
    isSecondary,
    storeKey,
    flush,
    cleanup,
    scheduleViewState,

    /** 恢复交接草稿、上次会话或崩溃遗留草稿（两阶段落盘后再确认删除），并恢复光标与阅读位置。 */
    async restore() {
      const readDisk = canReadDisk()
      const docs = []
      let activeDoc = null
      let handoffRestored = false
      const pendingOrphanAcks = []

      if (session?.handoffDraft) {
        try {
          const entries = parseDraftEntries(session.handoffDraft)
          for (const entry of entries) {
            const doc = await restoreEntry(entry, readDisk)
            if (doc) docs.push(doc)
          }
          activeDoc = docs[0] ?? null
          handoffRestored = docs.length > 0
        } catch (error) {
          console.error(error)
          notify('无法读取转移过来的文档草稿，已新建空白文档。')
        }
      } else if (!isSecondary) {
        const restoreEnabled = isRestoreEnabled()
        let drafts = null
        try {
          drafts = await platform.load(storeKey)
        } catch (error) {
          console.error(error)
          if (restoreEnabled) notify('无法恢复上次的草稿，已新建空白文档。')
        }

        if (restoreEnabled || drafts?.preserveOnce === true) {
          const entries = Array.isArray(drafts?.docs) ? drafts.docs : []
          for (let i = 0; i < entries.length; i++) {
            const doc = await restoreEntry(entries[i], readDisk)
            if (!doc) continue
            docs.push(doc)
            if (i === drafts.active) activeDoc = doc
          }
          // 更新重启的一次性快照恢复完毕后立即清除，确保后续关闭仍遵循“不恢复上次会话”。
          if (!restoreEnabled && drafts?.preserveOnce === true) await cleanup()
        } else if (drafts) {
          await cleanup()
        }

        // 仅主窗口在开启“恢复上次会话”时接管孤儿草稿；真正落盘后才逐条确认删除（#12）。
        if (restoreEnabled) {
          let orphanItems = []
          try {
            orphanItems = await loadOrphanItems()
          } catch (error) {
            console.error(error)
          }
          let recovered = 0
          for (const item of orphanItems) {
            let entriesList = []
            try {
              entriesList = parseDraftEntries(item?.raw)
            } catch (error) {
              console.error(error)
              continue
            }
            for (const entry of entriesList) {
              if (!entry || typeof entry !== 'object') continue
              const hasDraftMarks = !entry.path && Array.isArray(entry.annotations) && entry.annotations.length > 0
              if (!entry.dirty && !entry.path && !entry.text && !hasDraftMarks) continue
              if (!entry.dirty && entry.path && docs.some((existing) => samePath(existing.path, entry.path))) continue
              const doc = await restoreEntry(entry, readDisk)
              if (!doc) continue
              docs.push(doc)
              recovered++
            }
            if (item?.kind && item.kind !== 'legacy' && item?.key) pendingOrphanAcks.push(item)
          }
          if (recovered > 0) notify(`已恢复意外关闭窗口的 ${recovered} 份文档。`)
        }
      }

      docs.forEach((doc) => workspace.add(doc))
      if (docs.length) workspace.activate(activeDoc ?? docs[0])
      else workspace.addBlank()

      if (typeof applyViewState === 'function') {
        for (const doc of docs) {
          if (doc.cursor > 0 || doc.scrollTop > 0 || doc.readerPage > 0) {
            applyViewState(doc, { cursor: doc.cursor, scrollTop: doc.scrollTop, readerPage: doc.readerPage })
          }
        }
      }

      // 两阶段确认（#12）：先确保接管的交接草稿或孤儿草稿已完整落盘，再通知桌面壳删除源文件。
      if (handoffRestored && session?.handoffToken) {
        const persisted = await flush()
        if (persisted && !failed) {
          try {
            await platform.ackHandoff?.(session.handoffToken)
          } catch (error) {
            console.error(error)
          }
        }
      } else if (pendingOrphanAcks.length) {
        const persisted = await flush()
        if (persisted && !failed) {
          for (const item of pendingOrphanAcks) {
            try {
              await platform.ackOrphanDraft?.(item.kind, item.key)
            } catch (error) {
              console.error(error)
            }
          }
        }
      }

      for (const event of ['add', 'remove', 'reorder', 'activate', 'change']) workspace.on(event, schedule)
    },

    /** 草稿存不下且有未保存内容，此时退出会丢失。 */
    get atRisk() {
      return shouldPersistSession() && failed && workspace.docs.some(isDirty)
    },
  }
}
