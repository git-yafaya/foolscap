// 本模块负责自动保留草稿与视图位置：支持两阶段交接/孤儿确认、独立视图位置小文件与读失败防覆盖保护。
import { applyChange, fromDraft, isDirty, openDocument, toDraft } from '../core/document.js'
import { LINE_ENDINGS, labelOf } from '../core/encoding.js'
import { RAW_BYTES_RELEASE_THRESHOLD, normalizePathKey, samePath } from '../core/paths.js'

const SAVE_DELAY = 600
const VIEW_STATE_SAVE_DELAY = 1500
const READ_RETRY_DELAY = 20
// 脏大文件超过 1600 万字符时跳过定时序列化草稿，避免百兆文档每 600ms 卡顿界面。
const MAX_DRAFT_TEXT_LENGTH = 16_000_000
const WIN_UNC_PATH_RE = /^[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+/

const nonNegativeInt = (value) => {
  const n = Math.trunc(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

const nonNegativeScroll = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** 规范化路径比对键，兼容 Windows 盘符与 UNC 网络共享路径。 */
function normalizeFilePathKey(filePath) {
  if (typeof filePath !== 'string') return ''
  const trimmed = filePath.trim()
  if (!trimmed) return ''
  return WIN_UNC_PATH_RE.test(trimmed) ? trimmed.replaceAll('/', '\\').toLowerCase() : normalizePathKey(trimmed)
}

function sameFilePath(a, b) {
  if (samePath(a, b)) return true
  const keyA = normalizeFilePathKey(a)
  const keyB = normalizeFilePathKey(b)
  return Boolean(keyA && keyB) && keyA === keyB
}

/** 从原始 JSON 字符串中解析草稿条目列表与 preserveOnce 标记（兼容单份草稿对象或 { docs } 包装格式）。 */
function parseDraftPayload(rawJson) {
  const parsed = JSON.parse(rawJson)
  if (!parsed || typeof parsed !== 'object') return { entries: [], preserveOnce: false }
  if (Array.isArray(parsed.docs)) {
    return { entries: parsed.docs, preserveOnce: parsed.preserveOnce === true }
  }
  if (Array.isArray(parsed)) return { entries: parsed, preserveOnce: false }
  return { entries: [parsed], preserveOnce: parsed.preserveOnce === true }
}

export function createDrafts({
  workspace,
  platform,
  preferences,
  notify,
  session,
  getViewState,
  applyViewState,
  retryDelay = READ_RETRY_DELAY,
  viewStateDelay = VIEW_STATE_SAVE_DELAY,
} = {}) {
  const isSecondary = Boolean(session?.isSecondary && session?.sessionId)
  const storeKey = isSecondary ? `drafts_${session.sessionId}` : 'drafts'
  const viewStateKey = isSecondary ? `view_state_${session.sessionId}` : 'view_state'
  let timer
  let viewStateTimer
  let failed = false
  let readBlocked = false
  let hasViewStateFile = false
  let pendingHandoffToken = ''

  const canReadDisk = () =>
    typeof platform.canReadPaths === 'function' ? platform.canReadPaths() : Boolean(platform.readFileByPath)
  const isRestoreEnabled = () => preferences?.get?.('restoreSession') !== false
  const shouldPersistSession = () => isSecondary || isRestoreEnabled()

  /** 采样文档当前的光标、滚动位置与阅读页码。 */
  function sampleView(doc) {
    const view = typeof getViewState === 'function' ? getViewState(doc) : null
    return {
      cursor: nonNegativeInt(view?.cursor ?? doc.cursor),
      scrollTop: nonNegativeScroll(view?.scrollTop ?? doc.scrollTop),
      readerPage: nonNegativeInt(view?.readerPage ?? doc.readerPage),
    }
  }

  /** 若存在尚未确认的交接令牌，则通知桌面壳删除一次性 handoff 文件并清空令牌。 */
  async function ackPendingHandoff() {
    if (!pendingHandoffToken) return
    const token = pendingHandoffToken
    try {
      await platform.ackHandoff?.(token)
      pendingHandoffToken = ''
    } catch (error) {
      console.error(error)
    }
  }

  /** 清理独立的视图位置小文件（仅在本次会话实际读写过时才触发，避免无谓 I/O）。 */
  async function clearViewStateFile() {
    if (!hasViewStateFile) return
    hasViewStateFile = false
    try {
      if (typeof platform.removeStore === 'function') {
        await platform.removeStore(viewStateKey)
      } else {
        await platform.store(viewStateKey, { version: 1, entries: [] })
      }
    } catch (error) {
      console.error(error)
    }
  }

  /** 仅将光标、滚动位置与阅读页码写入独立的轻量存储，绝不触发大文档正文序列化。 */
  async function flushViewState() {
    clearTimeout(viewStateTimer)
    viewStateTimer = null
    if (!shouldPersistSession() || readBlocked) return false
    const kept = workspace.docs.filter((doc) => !doc.lossy)
    const entries = kept.map((doc, index) => {
      const view = sampleView(doc)
      return {
        index,
        path: doc.path ? normalizeFilePathKey(doc.path) : null,
        name: doc.name,
        cursor: view.cursor,
        scrollTop: view.scrollTop,
        readerPage: view.readerPage,
      }
    })
    try {
      await platform.store(viewStateKey, { version: 1, entries })
      hasViewStateFile = true
      return true
    } catch (error) {
      console.error(error)
      return false
    }
  }

  /** 清除定时器并删除当前会话草稿存储（无 removeStore 时回退写空列表）；读失败保护态绝不删除原草稿。 */
  async function cleanup() {
    clearTimeout(timer)
    clearTimeout(viewStateTimer)
    timer = null
    viewStateTimer = null
    if (readBlocked) return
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
    await clearViewStateFile()
    // 独立窗口显式保存或放弃关闭后，清理尚未确认的超大交接文件，避免下次启动重复打开。
    await ackPendingHandoff()
  }

  /** 将所有文档草稿及实时光标/滚动/阅读页码落盘，返回是否完整保存成功。 */
  async function flush({ forceOnce = false } = {}) {
    clearTimeout(timer)
    clearTimeout(viewStateTimer)
    timer = null
    viewStateTimer = null
    if (readBlocked) {
      failed = true
      return false
    }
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
          const view = sampleView(doc)
          return toDraft({ ...doc, ...view }, { omitCleanText })
        }),
        active: serializable.indexOf(workspace.active),
        ...(forceOnce ? { preserveOnce: true } : {}),
      }
      await platform.store(storeKey, payload)
      await clearViewStateFile()
      if (skippedOversized) {
        if (!failed) notify('大文件超出草稿自动缓存上限，请及时按 Ctrl+S 保存。')
        failed = true
        return false
      }
      failed = false
      // 草稿已完整落盘（如超大交接文档已保存或缩减到上限以内），此时安全确认并清理交接文件。
      await ackPendingHandoff()
      return true
    } catch (error) {
      console.error(error)
      if (!failed) notify('内容太大，无法自动保留草稿，请及时保存文件。')
      failed = true
      return false
    }
  }

  function schedule() {
    if (!shouldPersistSession() || readBlocked) return
    clearTimeout(timer)
    clearTimeout(viewStateTimer)
    viewStateTimer = null
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, SAVE_DELAY)
    timer?.unref?.()
  }

  /** 光标移动、滚动或翻页后的低频静默留存：仅写入独立轻量视图位置文件，不重写正文草稿。 */
  function scheduleViewState() {
    if (!shouldPersistSession() || readBlocked || timer) return
    clearTimeout(viewStateTimer)
    viewStateTimer = setTimeout(() => {
      viewStateTimer = null
      void flushViewState()
    }, viewStateDelay)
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

  /** 带单次短暂重试的读取辅助，抵御杀软或瞬时文件占用导致的假性读取失败。 */
  async function loadWithRetry(reader) {
    try {
      return await reader()
    } catch (error) {
      if (error instanceof SyntaxError) throw error
      if (retryDelay > 0) await new Promise((resolve) => setTimeout(resolve, retryDelay))
      return reader()
    }
  }

  /** 安全读取当前会话主草稿存储：区分缺失、损坏已备份与底层 I/O 失败。 */
  async function loadPrimaryDrafts(restoreEnabled) {
    if (typeof platform.loadDraftsStore === 'function') {
      let res
      try {
        res = await loadWithRetry(() => platform.loadDraftsStore(storeKey))
      } catch (error) {
        console.error(error)
        readBlocked = true
        failed = true
        notify('无法读取上次的草稿文件，为保护原有草稿已暂停覆盖写入，请及时手动保存。')
        return null
      }
      if (res?.status === 'missing') return null
      if (res?.status === 'corrupt_backed_up') {
        notify(`草稿文件已损坏，原文件已备份至 ${res.backupPath}，已新建空白文档。`)
        return null
      }
      if (!res?.raw) return null
      try {
        return JSON.parse(res.raw)
      } catch (error) {
        console.error(error)
        readBlocked = true
        failed = true
        notify('无法读取上次的草稿文件，为保护原有草稿已暂停覆盖写入，请及时手动保存。')
        return null
      }
    }

    try {
      return await loadWithRetry(() => platform.load(storeKey))
    } catch (error) {
      console.error(error)
      readBlocked = true
      failed = true
      if (error instanceof SyntaxError) {
        if (restoreEnabled) notify('无法恢复上次的草稿，已新建空白文档。')
      } else {
        notify('无法读取上次的草稿文件，为保护原有草稿已暂停覆盖写入，请及时手动保存。')
      }
      return null
    }
  }

  /** 将独立 view_state 中的最新位置覆盖回已恢复的主草稿文档，兼容旧版仅内嵌在 drafts.json 中的位置。 */
  async function overlayViewState(docs) {
    if (!docs.length || typeof platform.load !== 'function') return
    let savedView = null
    try {
      savedView = await platform.load(viewStateKey)
    } catch {
      return
    }
    const entries = Array.isArray(savedView?.entries) ? savedView.entries : []
    if (!entries.length) return
    hasViewStateFile = true
    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i]
      const match = doc.path
        ? entries.find((item) => item?.path && sameFilePath(item.path, doc.path))
        : entries.find((item) => item && !item.path && item.index === i && item.name === doc.name) ??
          entries.find((item) => item && !item.path && item.index === i)
      if (!match) continue
      applyChange(doc, {
        cursor: nonNegativeInt(match.cursor),
        scrollTop: nonNegativeScroll(match.scrollTop),
        readerPage: nonNegativeInt(match.readerPage),
      })
    }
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
      // 手动固定过的编码（或旧版草稿中记录的非默认东亚编码）重读时优先沿用，避免 Big5/Shift_JIS 退回乱码。
      const preferredEncoding =
        entry.encodingPinned === true ||
        (entry.encodingPinned === undefined && entry.encoding && entry.encoding !== 'utf-8' && entry.encoding !== 'gbk')
          ? entry.encoding
          : null
      const { doc, mixedEol } = openDocument(diskFile, { preferredEncoding })
      const releaseBytes = (doc.bytes?.byteLength ?? 0) > RAW_BYTES_RELEASE_THRESHOLD
      applyChange(doc, {
        ...(releaseBytes ? { bytes: null, canReopenFromDisk: true } : {}),
        ...(entry.languagePinned ? { language: entry.language, languagePinned: true } : {}),
        encodingPinned: Boolean((entry.encodingPinned || preferredEncoding) && doc.encoding === entry.encoding && !doc.lossy),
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
    viewStateKey,
    flush,
    flushViewState,
    cleanup,
    scheduleViewState,

    /** 恢复交接草稿、上次会话或崩溃遗留草稿（两阶段落盘后再确认删除），并恢复光标与阅读位置。 */
    async restore() {
      const readDisk = canReadDisk()
      const docs = []
      let activeDoc = null
      let handoffRestored = false
      let cleanupPrimaryAfterRestore = false
      const pendingOrphanAcks = []
      const preserveOnceOrphanAcks = []

      if (session?.handoffDraft) {
        try {
          const { entries } = parseDraftPayload(session.handoffDraft)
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
        const drafts = await loadPrimaryDrafts(restoreEnabled)

        if (!readBlocked) {
          if (restoreEnabled || drafts?.preserveOnce === true) {
            const entries = Array.isArray(drafts?.docs) ? drafts.docs : []
            for (let i = 0; i < entries.length; i++) {
              const doc = await restoreEntry(entries[i], readDisk)
              if (!doc) continue
              docs.push(doc)
              if (i === drafts.active) activeDoc = doc
            }
            if (docs.length) await overlayViewState(docs)
            // 更新重启的一次性快照待文档恢复到工作区后再清除，确保后续关闭仍遵循“不恢复上次会话”。
            if (!restoreEnabled && drafts?.preserveOnce === true) cleanupPrimaryAfterRestore = true
          } else if (drafts) {
            cleanupPrimaryAfterRestore = true
          }
        }

        // 主窗口始终检查遗留孤儿草稿：开启会话恢复时全部接管；关闭会话恢复时仅接管更新重启产生的 preserveOnce 一次性草稿。
        let orphanItems = []
        try {
          orphanItems = await loadOrphanItems()
        } catch (error) {
          console.error(error)
        }
        let recoveredCrash = 0
        for (const item of orphanItems) {
          let payload
          try {
            payload = parseDraftPayload(item?.raw)
          } catch (error) {
            console.error(error)
            continue
          }
          if (!restoreEnabled && !payload.preserveOnce) continue
          for (const entry of payload.entries) {
            if (!entry || typeof entry !== 'object') continue
            const hasDraftMarks = !entry.path && Array.isArray(entry.annotations) && entry.annotations.length > 0
            if (!entry.dirty && !entry.path && !entry.text && !hasDraftMarks) continue
            if (!entry.dirty && entry.path && docs.some((existing) => sameFilePath(existing.path, entry.path))) continue
            const doc = await restoreEntry(entry, readDisk)
            if (!doc) continue
            docs.push(doc)
            if (restoreEnabled) recoveredCrash++
          }
          if (item?.kind && item.kind !== 'legacy' && item?.key) {
            if (restoreEnabled) pendingOrphanAcks.push(item)
            else preserveOnceOrphanAcks.push(item)
          }
        }
        if (recoveredCrash > 0) notify(`已恢复意外关闭窗口的 ${recoveredCrash} 份文档。`)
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

      if (cleanupPrimaryAfterRestore) await cleanup()

      // 关闭“恢复上次会话”时恢复的一次性更新孤儿草稿：文档已进入工作区，直接清理一次性源文件以免下次重复弹出。
      if (preserveOnceOrphanAcks.length) {
        for (const item of preserveOnceOrphanAcks) {
          try {
            await platform.ackOrphanDraft?.(item.kind, item.key)
          } catch (error) {
            console.error(error)
          }
        }
      }

      // 两阶段确认（#12 / #46）：先尝试落盘接管；成功时 flush 内部立即 ackHandoff，超大未保存文档则保留令牌待保存或关闭清理。
      if (handoffRestored && session?.handoffToken) {
        pendingHandoffToken = session.handoffToken
        await flush()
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

    /** 读取原草稿失败时的防覆盖保护状态。 */
    get readBlocked() {
      return readBlocked
    },

    /** 草稿存不下或读失败保护下有未保存内容，此时退出会丢失。 */
    get atRisk() {
      return (shouldPersistSession() || readBlocked) && (failed || readBlocked) && workspace.docs.some(isDirty)
    },
  }
}
