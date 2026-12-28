// 本模块管理打开了哪些文档、当前是哪一个，是修改文档的唯一入口；改动后发出事件，由各界面自行更新。
import { applyChange, createBlank } from './document.js'

const UNTITLED = '未命名'

/**
 * 事件：
 *   add(doc)                            新打开一个文档
 *   remove(doc)                         文档已关闭
 *   activate(doc, { previous, byUser })  切换了当前文档
 *   change(doc, changed)                文档有改动，changed 只含真正变化的字段
 */
export function createWorkspace() {
  const listeners = { add: [], remove: [], activate: [], change: [] }
  const docs = []
  let active = null

  const emit = (event, ...args) => listeners[event].forEach((listener) => listener(...args))

  function add(doc) {
    docs.push(doc)
    emit('add', doc)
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
    addBlank,
    activate,
    cycle: (step) => activate(docs.at((docs.indexOf(active) + step) % docs.length), { byUser: true }),
    remove,
    update,
  }
}
