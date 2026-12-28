// 本模块负责自动保留草稿：文档一有变化就延迟存一次，下次打开时恢复。
import { fromDraft, isDirty, toDraft } from '../core/document.js'

const SAVE_DELAY = 600

export function createDrafts({ workspace, platform, notify }) {
  let timer
  let failed = false

  async function flush() {
    clearTimeout(timer)
    // 只读的无法识别文件没有可丢的改动，不进草稿。
    const kept = workspace.docs.filter((doc) => !doc.lossy)
    try {
      await platform.store('drafts', { docs: kept.map(toDraft), active: kept.indexOf(workspace.active) })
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

  return {
    flush,

    /** 恢复上次的文档，然后开始自动保留；没有草稿时新建一个空白文档。 */
    async restore() {
      const drafts = await platform.load('drafts')
      const docs = drafts?.docs.map(fromDraft) ?? []
      docs.forEach(workspace.add)
      if (docs.length) workspace.activate(docs[drafts.active] ?? docs[0])
      else workspace.addBlank()
      for (const event of ['add', 'remove', 'activate', 'change']) workspace.on(event, schedule)
    },

    /** 草稿存不下且有未保存内容，此时退出会丢失。 */
    get atRisk() {
      return failed && workspace.docs.some(isDirty)
    },
  }
}
