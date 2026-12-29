// 本模块负责打开、保存和关闭文件的流程；系统功能和弹窗由外部传入，因此可以脱离界面测试。
import { decodeAgain, isDirty, isPristine, openDocument, savedChange, snapshot } from '../core/document.js'
import { LINE_ENDINGS, labelOf } from '../core/encoding.js'
import { doesFilenameMatchLanguage, preferredExtension, replaceFilenameExtension } from '../core/languages.js'

const isWinDrivePath = (path) => /^[a-z]:[\\/]/i.test(path)
const normalizeWinPath = (path) => path.replaceAll('/', '\\').toLowerCase()
const samePath = (a, b) =>
  Boolean(a && b) && (a === b || (isWinDrivePath(a) && isWinDrivePath(b) && normalizeWinPath(a) === normalizeWinPath(b)))
const hasExtension = (name) => /\.[^./\\]+$/.test(name)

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

export function createFiles({ workspace, platform, confirm, notify }) {
  function openAll(files) {
    if (!files?.length) return
    const [first] = workspace.docs
    const blank = workspace.docs.length === 1 && isPristine(first) ? first : null
    let last
    for (const file of files) {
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
    return true
  }

  /** 关闭前询问未保存的改动；取消或保存失败时文档保持打开。 */
  async function close(doc) {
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
      if (choice === 'cancel') return
      if (choice === 'save' && !(await save(doc))) return
    }
    workspace.remove(doc)
  }

  return {
    openLoaded: openAll,
    openFromDialog: async () => openAll(await platform.openFiles()),
    openDropped: async (files) => openAll(await platform.readFiles(files)),
    openPaths: async (paths) => openAll(await platform.readFilesByPaths(paths)),
    save,
    close,

    /** 显示乱码时，换一种编码重新读取。 */
    reopen(doc, encoding) {
      workspace.update(doc, decodeAgain(doc, encoding))
      if (doc.lossy) notify('这种编码也无法正确读取，文件仍为只读。')
    },
  }
}
