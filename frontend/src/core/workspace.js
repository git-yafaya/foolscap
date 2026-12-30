// 本模块管理打开了哪些文档、当前是哪一个，是修改文档的唯一入口；改动后发出事件，由各界面自行更新。
import { applyChange, createBlank } from './document.js'

const UNTITLED = '未命名'

/**
 * 事件：
 *   add(doc, { index })                 新打开或按位置恢复一个文档
 *   remove(doc)                         文档已关闭
 *   reorder(doc, toIndex, fromIndex)    标签页顺序调整
 *   activate(doc, { previous, byUser })  切换了当前文档
 *   change(doc, changed)                文档有改动，changed 只含真正变化的字段
 */
export function createWorkspace() {
  const listeners = { add: [], remove: [], reorder: [], activate: [], change: [] }
  const docs = []
  let active = null

  const emit = (event, ...args) => listeners[event].forEach((listener) => listener(...args))

  /** 添加文档；传入合法 index 时按该位置插入，用于按原位恢复关闭的标签页与跨窗口停靠。 */
  function add(doc, options) {
    const index = options?.index
    const at = Number.isFinite(index) ? Math.max(0, Math.min(docs.length, Math.trunc(index))) : docs.length
    docs.splice(at, 0, doc)
    emit('add', doc, { index: at })
  }

  /** 将已打开文档移动到目标位置，供标签页拖拽重排使用。 */
  function move(doc, toIndex) {
    const from = docs.indexOf(doc)
    if (from < 0 || docs.length < 2) return false
    const to = Math.max(0, Math.min(docs.length - 1, Math.trunc(toIndex)))
    if (from === to) return false
    docs.splice(from, 1)
    docs.splice(to, 0, doc)
    emit('reorder', doc, to, from)
    return true
  }

  /** byUser 表示用户亲手切换标签页，界面据此决定是否播放动画。 */
  function activate(doc, { byUser = false } = {}) {
    if (doc === active) return
    const previous = active
    active = doc
    emit('activate', doc, { previous, byUser })
  }

  function addBlank() {
    const names = new Set(docs.map((doc) => doc.name))
    let name = UNTITLED
    for (let i = 2; names.has(name); i++) name = `${UNTITLED} ${i}`
    const doc = createBlank(name)
    add(doc)
    activate(doc)
  }

  /** 至少保留一个文档：关掉最后一个时补一个空白的。 */
  function remove(doc) {
    const index = docs.indexOf(doc)
    if (index < 0) return
    docs.splice(index, 1)
    if (!docs.length) addBlank()
    else if (doc === active) activate(docs[Math.min(index, docs.length - 1)])
    emit('remove', doc)
  }

  function update(doc, change) {
    const changed = applyChange(doc, change)
    if (Object.keys(changed).length) emit('change', doc, changed)
  }

  return {
    get docs() {
      return [...docs]
    },
    get active() {
      return active
    },
    on: (event, listener) => listeners[event].push(listener),
    add,
    move,
    addBlank,
    activate,
    cycle: (step) => activate(docs.at((docs.indexOf(active) + step) % docs.length), { byUser: true }),
    remove,
    update,
  }
}
