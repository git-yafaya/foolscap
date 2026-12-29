// 本模块负责打开、保存和关闭文件的流程；系统功能和弹窗由外部传入，因此可以脱离界面测试。
import { decodeAgain, isDirty, isPristine, openDocument, savedChange, snapshot } from '../core/document.js'
import { LINE_ENDINGS, labelOf } from '../core/encoding.js'

const isWinDrivePath = (path) => /^[a-z]:[\\/]/i.test(path)
const normalizeWinPath = (path) => path.replaceAll('/', '\\').toLowerCase()
const samePath = (a, b) =>
  Boolean(a && b) && (a === b || (isWinDrivePath(a) && isWinDrivePath(b) && normalizeWinPath(a) === normalizeWinPath(b)))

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
    const name = doc.path || doc.bytes || /\.\w+$/.test(doc.name) ? doc.name : `${doc.name}.txt`
    const expectedModTime = doc.modTime ?? 0
    let target = await platform.saveFile({
      name,
      path: doc.path,
      bytes: pending.bytes,
      saveAs,
      expectedModTime,
      force: false,
    })
    if (target?.conflict) {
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
      target = await platform.saveFile({
        name,
        path: doc.path,
        bytes: pending.bytes,
        saveAs: false,
        expectedModTime,
        force: true,
      })
    }
    if (!target || target.conflict) return false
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
