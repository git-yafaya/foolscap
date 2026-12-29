// 本模块负责自动保留草稿：文档一有变化就延迟存一次，下次打开时恢复。
import { applyChange, fromDraft, isDirty, openDocument, toDraft } from '../core/document.js'
import { LINE_ENDINGS, labelOf } from '../core/encoding.js'

const SAVE_DELAY = 600

export function createDrafts({ workspace, platform, notify }) {
  let timer
  let failed = false

  const canReadDisk = () =>
    typeof platform.canReadPaths === 'function' ? platform.canReadPaths() : Boolean(platform.readFileByPath)

  async function flush() {
    clearTimeout(timer)
    // 只读的无法识别文件没有可丢的改动，不进草稿。
    const kept = workspace.docs.filter((doc) => !doc.lossy)
    // 桌面端无改动且有路径的文件恢复时会从磁盘重读，草稿里不重复写正文，避免大文件占满内存与磁盘。
    const omitCleanText = canReadDisk()
    try {
      await platform.store('drafts', {
        docs: kept.map((doc) => toDraft(doc, { omitCleanText })),
        active: kept.indexOf(workspace.active),
      })
      failed = false
    } catch (error) {
      console.error(error)
      if (!failed) notify('内容太大，无法自动保留草稿，请及时保存文件。')
      failed = true
    }
  }

  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(flush, SAVE_DELAY)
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
      applyChange(doc, {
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
    flush,

    /** 恢复上次的文档，然后开始自动保留；没有草稿或读取失败时新建一个空白文档。 */
    async restore() {
      let drafts = null
      try {
        drafts = await platform.load('drafts')
      } catch (error) {
        console.error(error)
        notify('无法恢复上次的草稿，已新建空白文档。')
      }
      const readDisk = canReadDisk()
      const entries = Array.isArray(drafts?.docs) ? drafts.docs : []
      const docs = []
      let activeDoc = null
      for (let i = 0; i < entries.length; i++) {
        const doc = await restoreEntry(entries[i], readDisk)
        if (!doc) continue
        docs.push(doc)
        if (i === drafts.active) activeDoc = doc
      }
      docs.forEach((doc) => workspace.add(doc))
      if (docs.length) workspace.activate(activeDoc ?? docs[0])
      else workspace.addBlank()
      for (const event of ['add', 'remove', 'reorder', 'activate', 'change']) workspace.on(event, schedule)
    },

    /** 草稿存不下且有未保存内容，此时退出会丢失。 */
    get atRisk() {
      return failed && workspace.docs.some(isDirty)
    },
  }
}
