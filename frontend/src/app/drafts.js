// 本模块负责自动保留草稿：主窗口写入 drafts，独立窗口写入 drafts_<sessionId> 并在正常关闭后清理。
import { applyChange, fromDraft, isDirty, openDocument, toDraft } from '../core/document.js'
import { LINE_ENDINGS, labelOf } from '../core/encoding.js'

const SAVE_DELAY = 600
// 脏大文件超过 1600 万字符时跳过定时序列化草稿，避免百兆文档每 600ms 卡顿界面。
const MAX_DRAFT_TEXT_LENGTH = 16_000_000
const isWinDrivePath = (path) => /^[a-z]:[\\/]/i.test(path)
const normalizeWinPath = (path) => path.replaceAll('/', '\\').toLowerCase()
const samePath = (a, b) =>
  Boolean(a && b) && (a === b || (isWinDrivePath(a) && isWinDrivePath(b) && normalizeWinPath(a) === normalizeWinPath(b)))

/** 从原始 JSON 字符串中提取草稿条目列表（兼容单份草稿对象或 { docs } 包装格式）。 */
function parseDraftEntries(rawJson) {
  const parsed = JSON.parse(rawJson)
  if (!parsed || typeof parsed !== 'object') return []
  if (Array.isArray(parsed.docs)) return parsed.docs
  if (Array.isArray(parsed)) return parsed
  return [parsed]
}

export function createDrafts({ workspace, platform, preferences, notify, session } = {}) {
  const isSecondary = Boolean(session?.isSecondary && session?.sessionId)
  const storeKey = isSecondary ? `drafts_${session.sessionId}` : 'drafts'
  let timer
  let failed = false

  const canReadDisk = () =>
    typeof platform.canReadPaths === 'function' ? platform.canReadPaths() : Boolean(platform.readFileByPath)
  const isRestoreEnabled = () => preferences?.get?.('restoreSession') !== false
  const shouldPersistSession = () => isSecondary || isRestoreEnabled()

  /** 清除定时器并删除当前会话草稿存储（无 removeStore 时回退写空列表）。 */
  async function cleanup() {
    clearTimeout(timer)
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

  async function flush({ forceOnce = false } = {}) {
    clearTimeout(timer)
    if (!forceOnce && !shouldPersistSession()) {
      await cleanup()
      return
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
        docs: serializable.map((doc) => toDraft(doc, { omitCleanText })),
        active: serializable.indexOf(workspace.active),
        ...(forceOnce ? { preserveOnce: true } : {}),
      }
      await platform.store(storeKey, payload)
      if (skippedOversized) {
        if (!failed) notify('大文件超出草稿自动缓存上限，请及时按 Ctrl+S 保存。')
        failed = true
      } else {
        failed = false
      }
    } catch (error) {
      console.error(error)
      if (!failed) notify('内容太大，无法自动保留草稿，请及时保存文件。')
      failed = true
    }
  }

  function schedule() {
    if (!shouldPersistSession()) return
    clearTimeout(timer)
    timer = setTimeout(flush, SAVE_DELAY)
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
      const releaseBytes = (doc.bytes?.byteLength ?? 0) > 2 * 1024 * 1024
      applyChange(doc, {
        ...(releaseBytes ? { bytes: null, canReopenFromDisk: true } : {}),
        ...(entry.languagePinned ? { language: entry.language, languagePinned: true } : {}),
        reading: Boolean(entry.reading),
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

  return {
    isSecondary,
    storeKey,
    flush,
    cleanup,

    /** 恢复交接草稿、上次会话或崩溃遗留草稿，然后开始自动保留；关闭会话恢复时仅放行一次更新重启快照。 */
    async restore() {
      const readDisk = canReadDisk()
      const docs = []
      let activeDoc = null

      if (session?.handoffDraft) {
        try {
          const entries = parseDraftEntries(session.handoffDraft)
          for (const entry of entries) {
            const doc = await restoreEntry(entry, readDisk)
            if (doc) docs.push(doc)
          }
          activeDoc = docs[0] ?? null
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

        // 仅主窗口在开启“恢复上次会话”且确认无其他实例运行时，接管崩溃遗留的独立窗口临时草稿。
        if (restoreEnabled) {
          let orphans = []
          try {
            orphans = (await platform.consumeOrphanDrafts?.()) ?? []
          } catch (error) {
            console.error(error)
          }
          let recovered = 0
          for (const rawJson of orphans) {
            let entriesList = []
            try {
              entriesList = parseDraftEntries(rawJson)
            } catch (error) {
              console.error(error)
              continue
            }
            for (const entry of entriesList) {
              if (!entry || typeof entry !== 'object') continue
              if (!entry.dirty && !entry.path && !entry.text) continue
              if (!entry.dirty && entry.path && docs.some((existing) => samePath(existing.path, entry.path))) continue
              const doc = await restoreEntry(entry, readDisk)
              if (!doc) continue
              docs.push(doc)
              recovered++
            }
          }
          if (recovered > 0) notify(`已恢复意外关闭窗口的 ${recovered} 份文档。`)
        }
      }

      docs.forEach((doc) => workspace.add(doc))
      if (docs.length) workspace.activate(activeDoc ?? docs[0])
      else workspace.addBlank()
      for (const event of ['add', 'remove', 'reorder', 'activate', 'change']) workspace.on(event, schedule)
    },

    /** 草稿存不下且有未保存内容，此时退出会丢失。 */
    get atRisk() {
      return shouldPersistSession() && failed && workspace.docs.some(isDirty)
    },
  }
}
