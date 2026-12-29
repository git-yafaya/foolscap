// 本模块负责打开、保存、关闭、最近文件、标签恢复与外部修改同步的流程；系统功能和弹窗由外部传入。
import { applyChange, decodeAgain, fromDraft, isDirty, isPristine, openDocument, savedChange, snapshot, toDraft } from '../core/document.js'
import { LINE_ENDINGS, labelOf } from '../core/encoding.js'
import { doesFilenameMatchLanguage, preferredExtension, replaceFilenameExtension } from '../core/languages.js'

const MAX_RECENT_FILES = 10
const MAX_CLOSED_TABS = 20
const isWinDrivePath = (path) => /^[a-z]:[\\/]/i.test(path)
const normalizeWinPath = (path) => path.replaceAll('/', '\\').toLowerCase()
const samePath = (a, b) =>
  Boolean(a && b) && (a === b || (isWinDrivePath(a) && isWinDrivePath(b) && normalizeWinPath(a) === normalizeWinPath(b)))
const hasExtension = (name) => /\.[^./\\]+$/.test(name)
const fileBaseName = (filePath) => String(filePath ?? '').split(/[\\/]/).filter(Boolean).pop() || String(filePath ?? '')

/** 计算保存对话框的建议文件名，使未命名文档与“另存为”自动匹配当前语言的标准后缀。 */
function resolveSaveName(doc, { saveAs }) {
  if (!doc.path) {
    const needsExt = !doc.bytes
      ? !doesFilenameMatchLanguage(doc.name, doc.language) || !hasExtension(doc.name)
      : doc.languagePinned && !doesFilenameMatchLanguage(doc.name, doc.language)
    return needsExt ? replaceFilenameExtension(doc.name, preferredExtension(doc.language)) : doc.name
  }
  if (saveAs && doc.languagePinned && !doesFilenameMatchLanguage(doc.name, doc.language)) {
    return replaceFilenameExtension(doc.name, preferredExtension(doc.language))
  }
  return doc.name
}

export function createFiles({ workspace, platform, preferences, confirm, notify }) {
  const closedTabs = []
  let syncingExternal = false

  /** 将已打开或保存的本地路径置顶写入最近打开列表（去重且最多 10 条）。 */
  function recordRecent(filePath) {
    if (!preferences || !filePath) return
    const trimmed = String(filePath).trim()
    if (!trimmed) return
    const current = preferences.get('recentFiles') ?? []
    const next = [trimmed, ...current.filter((item) => !samePath(item, trimmed))].slice(0, MAX_RECENT_FILES)
    preferences.set('recentFiles', next)
  }

  /** 从最近打开列表中移除失效路径。 */
  function removeRecent(filePath) {
    if (!preferences || !filePath) return
    const current = preferences.get('recentFiles') ?? []
    const next = current.filter((item) => !samePath(item, filePath))
    if (next.length !== current.length) preferences.set('recentFiles', next)
  }

  /** 从磁盘按单路径读取文件，兼容 readFilesByPaths 与 readFileByPath 两种接口。 */
  async function readSingleDiskFile(filePath) {
    if (!filePath) return null
    if (typeof platform.readFilesByPaths === 'function') {
      const list = await platform.readFilesByPaths([filePath])
      return list?.[0] ?? null
    }
    if (typeof platform.readFileByPath === 'function') {
      return (await platform.readFileByPath(filePath)) ?? null
    }
    return null
  }

  const canReadDisk = () =>
    typeof platform.canReadPaths === 'function'
      ? platform.canReadPaths()
      : Boolean(platform.readFilesByPaths || platform.readFileByPath)

  function openAll(files) {
    if (!files?.length) return
    const [first] = workspace.docs
    const blank = workspace.docs.length === 1 && isPristine(first) ? first : null
    let last
    for (const file of files) {
      if (file.path) recordRecent(file.path)
      const existing = file.path && workspace.docs.find((doc) => samePath(doc.path, file.path))
      if (existing) {
        last = existing
        continue
      }
      const { doc, mixedEol } = openDocument(file)
      workspace.add(doc)
      last = doc
      if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
      else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
    }
    if (last) workspace.activate(last)
    if (blank && workspace.docs.length > 1) workspace.remove(blank)
  }

  /** 返回是否真的存好了；用户取消时返回 false，出错时抛错。 */
  async function save(doc, { saveAs = false } = {}) {
    if (doc.lossy) throw new Error('这个文件的编码无法识别，保存会损坏原文件。请先在右下角更换编码。')
    const pending = snapshot(doc)
    const name = resolveSaveName(doc, { saveAs })
    const expectedModTime = doc.modTime ?? 0
    let renameTo = ''

    // 已保存文件在手动切换为不匹配的语言后，首次 Ctrl+S 询问是否顺带改后缀重命名。
    if (
      doc.path &&
      !saveAs &&
      doc.languagePinned &&
      doc.renameDeclinedLanguage !== doc.language &&
      !doesFilenameMatchLanguage(doc.name, doc.language)
    ) {
      const ext = preferredExtension(doc.language)
      const suggestedName = replaceFilenameExtension(doc.name, ext)
      if (suggestedName !== doc.name) {
        const langLabel = doc.language ?? '纯文本'
        workspace.activate(doc)
        const choice = await confirm({
          title: `是否将文件后缀改为 .${ext}？`,
          message: `当前语言已设为“${langLabel}”，是否将“${doc.name}”重命名为“${suggestedName}”并保存？`,
          actions: [
            { id: 'cancel', label: '取消' },
            { id: 'keep', label: '保持原名' },
            { id: 'rename', label: '重命名并保存', kind: 'primary' },
          ],
        })
        if (choice === 'keep') workspace.update(doc, { renameDeclinedLanguage: doc.language })
        else if (choice === 'rename') renameTo = suggestedName
        else return false
      }
    }

    let useSaveAs = saveAs
    let force = false
    let overwriteDest = false
    const runSave = () =>
      platform.saveFile({
        name,
        path: doc.path,
        bytes: pending.bytes,
        saveAs: useSaveAs,
        expectedModTime,
        force,
        ...(renameTo ? { renameTo, overwriteDest } : {}),
      })

    let target = await runSave()
    while (target?.conflict || target?.destExists) {
      if (target.conflict) {
        if (force) return false
        workspace.activate(doc)
        const choice = await confirm({
          title: `“${doc.name}”已被其他程序修改`,
          message: '继续保存会覆盖磁盘上的新内容。',
          actions: [
            { id: 'cancel', label: '取消' },
            { id: 'overwrite', label: '仍然保存', kind: 'danger' },
          ],
        })
        if (choice !== 'overwrite') return false
        force = true
        useSaveAs = false
      } else if (target.destExists) {
        if (overwriteDest) return false
        workspace.activate(doc)
        const destName = target.name || renameTo
        const choice = await confirm({
          title: `“${destName}”已存在`,
          message: '同目录下已有同名文件，是否覆盖该文件？',
          actions: [
            { id: 'cancel', label: '取消' },
            { id: 'overwrite', label: '覆盖', kind: 'danger' },
          ],
        })
        if (choice !== 'overwrite') return false
        overwriteDest = true
      }
      target = await runSave()
    }
    if (!target || target.conflict || target.destExists) return false
    workspace.update(doc, savedChange(doc, pending, target))
    if (target.path) recordRecent(target.path)
    return true
  }

  /** 关闭前询问未保存的改动；返回是否真的关闭。关闭非空白标签时压入恢复栈。 */
  async function close(doc) {
    const index = workspace.docs.indexOf(doc)
    if (index < 0) return false
    let discardedDirtyDisk = false
    if (isDirty(doc)) {
      workspace.activate(doc)
      const choice = await confirm({
        title: `保存对“${doc.name}”的更改？`,
        message: '不保存的话，这些更改会丢失。',
        actions: [
          { id: 'discard', label: '不保存', kind: 'danger' },
          { id: 'cancel', label: '取消' },
          { id: 'save', label: '保存', kind: 'primary' },
        ],
      })
      if (choice === 'cancel') return false
      if (choice === 'save' && !(await save(doc))) return false
      if (choice === 'discard' && doc.path) discardedDirtyDisk = true
    }
    if (!isPristine(doc)) {
      closedTabs.push({
        path: doc.path,
        draft: toDraft(doc),
        index,
        wasDirty: discardedDirtyDisk ? false : isDirty(doc),
      })
      if (closedTabs.length > MAX_CLOSED_TABS) closedTabs.shift()
    }
    workspace.remove(doc)
    return true
  }

  /** 按原位恢复最近关闭的标签页；本地干净文件优先重读磁盘，未保存草稿直接还原。 */
  async function reopenClosed() {
    while (closedTabs.length) {
      const entry = closedTabs.pop()
      const existing = entry.path && workspace.docs.find((doc) => samePath(doc.path, entry.path))
      if (existing) {
        workspace.activate(existing)
        return true
      }

      const [first] = workspace.docs
      const blank = workspace.docs.length === 1 && isPristine(first) ? first : null
      let doc = null
      let mixedEol = false

      if (entry.path && !entry.wasDirty && canReadDisk()) {
        const diskFile = await readSingleDiskFile(entry.path)
        if (!diskFile) {
          notify(`找不到“${entry.draft.name}”，文件可能已被移动或删除。`)
          return false
        }
        const opened = openDocument(diskFile)
        doc = opened.doc
        mixedEol = opened.mixedEol
        applyChange(doc, {
          ...(entry.draft.languagePinned ? { language: entry.draft.language, languagePinned: true } : {}),
          reading: Boolean(entry.draft.reading),
        })
        recordRecent(doc.path)
      } else {
        doc = fromDraft(entry.draft)
      }

      workspace.add(doc, { index: Math.min(entry.index, workspace.docs.length) })
      workspace.activate(doc)
      if (blank && workspace.docs.length > 1) workspace.remove(blank)
      if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
      else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
      return true
    }
    return false
  }

  /** 打开最近打开列表中的指定路径；若文件已不存在则清理记录并提示。 */
  async function openRecent(filePath) {
    if (!filePath) return false
    const existing = workspace.docs.find((doc) => samePath(doc.path, filePath))
    if (existing) {
      workspace.activate(existing)
      recordRecent(existing.path)
      return true
    }
    const diskFile = await readSingleDiskFile(filePath)
    if (!diskFile) {
      removeRecent(filePath)
      notify(`找不到“${fileBaseName(filePath)}”，已从最近打开列表中移除。`)
      return false
    }
    openAll([diskFile])
    return true
  }

  /** 清空最近打开记录。 */
  function clearRecent() {
    preferences?.set('recentFiles', [])
  }

  /** 将磁盘最新文件内容覆盖回现有文档，保留阅读状态与用户手动固定的语言。 */
  function applyReloadedDiskFile(doc, diskFile) {
    const { doc: reloaded, mixedEol } = openDocument(diskFile)
    workspace.update(doc, {
      content: reloaded.content,
      bytes: reloaded.bytes,
      encoding: reloaded.encoding,
      eol: reloaded.eol,
      lossy: reloaded.lossy,
      saved: reloaded.saved,
      modTime: reloaded.modTime,
      promptedExternalModTime: null,
      ...(doc.languagePinned ? {} : { language: reloaded.language }),
    })
    return mixedEol
  }

  /** 窗口回到前台时批量检测已打开文件的外部修改：干净文档静默同步，脏文档每个版本只询问一次。 */
  async function syncExternalChanges() {
    if (syncingExternal || typeof platform.statFiles !== 'function') return
    syncingExternal = true
    try {
      const tracked = workspace.docs.filter((doc) => doc.path && doc.modTime != null)
      if (!tracked.length) return
      const stats = (await platform.statFiles(tracked.map((doc) => doc.path))) ?? []
      if (!Array.isArray(stats) || !stats.length) return

      for (const doc of tracked) {
        if (!workspace.docs.includes(doc)) continue
        const stat = stats.find((item) => item && samePath(item.path, doc.path))
        if (!stat || !stat.exists || stat.modTime === doc.modTime) continue

        if (!isDirty(doc)) {
          const diskFile = await readSingleDiskFile(doc.path)
          if (!diskFile || !workspace.docs.includes(doc) || isDirty(doc)) continue
          const mixedEol = applyReloadedDiskFile(doc, diskFile)
          if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
          else if (mixedEol) notify(`“${doc.name}”已同步外部修改，且混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
          else notify(`“${doc.name}”已同步外部修改。`)
          continue
        }

        if (doc.promptedExternalModTime === stat.modTime) continue
        workspace.update(doc, { promptedExternalModTime: stat.modTime })
        workspace.activate(doc)
        const choice = await confirm({
          title: `“${doc.name}”已被其他程序修改`,
          message: '当前标签页有未保存的更改，是否放弃本地更改并重新加载磁盘上的新内容？',
          actions: [
            { id: 'keep', label: '保留当前内容' },
            { id: 'reload', label: '重新加载', kind: 'danger' },
          ],
        })
        if (choice !== 'reload' || !workspace.docs.includes(doc)) continue
        const diskFile = await readSingleDiskFile(doc.path)
        if (!diskFile || !workspace.docs.includes(doc)) continue
        const mixedEol = applyReloadedDiskFile(doc, diskFile)
        if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
        else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
      }
    } finally {
      syncingExternal = false
    }
  }

  return {
    openLoaded: openAll,
    openFromDialog: async () => openAll(await platform.openFiles()),
    openDropped: async (files) => openAll(await platform.readFiles(files)),
    openPaths: async (paths) => openAll(await platform.readFilesByPaths(paths)),
    openRecent,
    clearRecent,
    canReopenClosed: () => closedTabs.length > 0,
    reopenClosed,
    syncExternalChanges,
    save,
    close,

    /** 显示乱码时，换一种编码重新读取。 */
    reopen(doc, encoding) {
      workspace.update(doc, decodeAgain(doc, encoding))
      if (doc.lossy) notify('这种编码也无法正确读取，文件仍为只读。')
    },
  }
}
