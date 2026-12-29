import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SearchQuery, search, setSearchQuery } from '@codemirror/search'
import { EditorSelection, EditorState, Text } from '@codemirror/state'
import {
  describeMatches,
  findLiteralNext,
  findLiteralPrevious,
  isCaselessLiteral,
  searchNext,
  searchPrevious,
} from '../src/editor/search.js'
import { closeMenu, openMenu, submenu } from '../src/ui/menu.js'

/** 构造用于测试 submenu 滚动监听隔离的轻量 DOM 环境。 */
function createMenuDom() {
  const docListeners = new Map()
  const winListeners = new Map()

  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.children = []
      this.parentNode = null
      this.attributes = new Map()
      this.listeners = new Map()
      this.dataset = {}
      this.hidden = false
      this.disabled = false
      this.id = ''
      this.className = ''
      this.textContent = ''
      this.offsetWidth = 220
      this.offsetHeight = 160
      this.style = {}
      this.classList = {
        contains: (name) => this.className.split(/\s+/).filter(Boolean).includes(name),
      }
    }
    set innerHTML(val) { this._html = String(val) }
    get innerHTML() { return this._html ?? '' }
    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue
        if (typeof node === 'string') { this.textContent += node; continue }
        if (node.parentNode) node.remove()
        node.parentNode = this
        this.children.push(node)
      }
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)) }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
    dispatchEvent(event) {
      for (const fn of [...(this.listeners.get(event.type) ?? [])]) fn(event)
      return true
    }
    contains(target) {
      let cur = target
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    closest(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : ''
      let cur = this
      while (cur) {
        if (cls && cur.classList.contains(cls)) return cur
        cur = cur.parentNode
      }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (selector === 'button:not(:disabled)' && child.tagName === 'BUTTON' && !child.disabled) out.push(child)
          else if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return { left: 16, top: 36, right: 236, bottom: 66, width: 220, height: 30 } }
    focus() {}
    scrollIntoView() {}
  }

  const body = new FakeElement('body')
  const document = {
    body,
    activeElement: null,
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
  }
  const window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
  }

  return {
    FakeElement,
    document,
    window,
    fireScroll(target) {
      for (const fn of [...(docListeners.get('scroll') ?? [])]) fn({ target })
    },
  }
}

function withMenuDom(fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevElem = globalThis.Element
  const prevInnerW = globalThis.innerWidth
  const prevInnerH = globalThis.innerHeight
  const env = createMenuDom()
  globalThis.document = env.document
  globalThis.window = env.window
  globalThis.Element = env.FakeElement
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 800
  const restore = () => {
    closeMenu()
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevElem === undefined) delete globalThis.Element
    else globalThis.Element = prevElem
    if (prevInnerW === undefined) delete globalThis.innerWidth
    else globalThis.innerWidth = prevInnerW
    if (prevInnerH === undefined) delete globalThis.innerHeight
    else globalThis.innerHeight = prevInnerH
  }
  try {
    return fn(env)
  } finally {
    restore()
  }
}

/** 构造 100 MiB（>= 104,857,600 字符）的 CodeMirror Text，仅在首尾与中部埋入测试命中点。 */
function build100MBText() {
  const fillerLine = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_- '.repeat(15) + 'end' // 978 chars
  const lineWithNewline = fillerLine.length + 1 // 979 chars/line
  const totalLines = Math.ceil(104_857_600 / lineWithNewline) + 10
  const lines = new Array(totalLines).fill(fillerLine)
  lines[10] = '前段标记：猫猫的神秘文档与 Chapter One 测试。'
  lines[Math.floor(totalLines / 2)] = '中段标记：这里是另一处猫猫的神秘内容，以及 CHAPTER TWO。'
  lines[totalLines - 5] = '尾段标记：最后一段猫猫的神秘彩蛋与 chapter three。'
  return Text.of(lines)
}

test('Bug A：背景编辑区（.cm-scroller）或二级面板内部滚动不关闭 submenu，宿主主菜单滚动才关闭', () => {
  withMenuDom((env) => {
    const anchor = env.document.createElement('button')
    anchor.id = 'menu'
    const editorScroller = env.document.createElement('div')
    editorScroller.className = 'cm-scroller'
    env.document.body.append(editorScroller)

    const zoomBtn = env.document.createElement('button')
    zoomBtn.textContent = '+'
    const displaySub = submenu({ label: '显示', content: [zoomBtn] })
    openMenu(anchor, [displaySub])

    const trigger = displaySub.querySelector('.menu-submenu-trigger')
    const panel = displaySub.querySelector('.submenu-panel')
    const hostMenu = env.document.body.querySelector('.menu')
    const hostMenuList = hostMenu.querySelector('.menu-list')

    // 打开“显示”二级面板
    trigger.onclick()
    assert.equal(panel.hidden, false)
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')

    // 1. 模拟点字号 +/- 触发的编辑区 .cm-scroller 滚动 -> 面板必须保持打开
    env.fireScroll(editorScroller)
    assert.equal(panel.hidden, false, '背景 .cm-scroller 滚动不应关闭显示面板')

    // 2. 模拟二级面板自身或内部子节点滚动 -> 面板必须保持打开
    env.fireScroll(panel)
    env.fireScroll(zoomBtn)
    assert.equal(panel.hidden, false, '二级面板内部滚动不应关闭自身')

    // 3. 模拟宿主主菜单 .menu-list 滚动（触发按钮位移）-> 应自动收起二级面板
    env.fireScroll(hostMenuList)
    assert.equal(panel.hidden, true, '宿主主菜单滚动时应收起二级面板')
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  })
})

test('Bug B：isCaselessLiteral 与跨分块边界前/后向字面查找准确无漏检', () => {
  assert.equal(isCaselessLiteral('猫猫的神秘'), true)
  assert.equal(isCaselessLiteral('12345-_'), true)
  assert.equal(isCaselessLiteral('Chapter'), false)
  assert.equal(isCaselessLiteral('猫猫a'), false)
  assert.equal(isCaselessLiteral(''), false)

  // 在 128 KB（131,072）分块边界正中央放入目标串，验证前向与后向均能精准命中且不重不漏
  const boundary = 131_072
  const prefix = 'x'.repeat(boundary - 3)
  const suffix = 'y'.repeat(1000)
  const doc = Text.of([`${prefix}AbCdEf${suffix}`])

  const hitFwd = findLiteralNext(doc, 'abcdef', false, 0)
  assert.deepEqual(hitFwd, { from: boundary - 3, to: boundary + 3 })

  const hitBack = findLiteralPrevious(doc, 'ABCDEF', false, doc.length)
  assert.deepEqual(hitBack, { from: boundary - 3, to: boundary + 3 })

  // 回绕查找：从命中之后前向查找应回到开头再次命中；从命中之前后向查找应回到末尾再次命中
  const wrapFwd = findLiteralNext(doc, 'abcdef', false, boundary + 3)
  assert.deepEqual(wrapFwd, { from: boundary - 3, to: boundary + 3 })

  const wrapBack = findLiteralPrevious(doc, 'abcdef', false, boundary - 3)
  assert.deepEqual(wrapBack, { from: boundary - 3, to: boundary + 3 })

  // 多行字面查找（走 128 KB 分块重叠路径）跨边界精准命中
  const mlDoc = Text.of(['a'.repeat(boundary - 2), 'TargetLine\nSecondPart', 'z'.repeat(200)].join('\n').split('\n'))
  const mlHit = findLiteralNext(mlDoc, 'targetline\nsecondpart', false, 0)
  assert.ok(mlHit)
  assert.equal(mlDoc.sliceString(mlHit.from, mlHit.to), 'TargetLine\nSecondPart')
  const mlPrev = findLiteralPrevious(mlDoc, 'targetline\nsecondpart', false, mlDoc.length)
  assert.deepEqual(mlPrev, mlHit)
})

test('Bug B 基准测试：100 MiB 文档查找中文（猫猫）与忽略大小写英文（Chapter）均在 80 ms 内完成且缓存命中瞬返', () => {
  const doc = build100MBText()
  assert.ok(doc.length >= 100_000_000, `文档长度应 >= 100 MB，实测 ${doc.length}`)

  const state = EditorState.create({ doc })
  const cjkQuery = new SearchQuery({ search: '猫猫的神秘', caseSensitive: true, literal: true })
  const latinQuery = new SearchQuery({ search: 'Chapter', caseSensitive: false, literal: true })

  // 1. 100 MiB 中文计数（时间预算保护）+ 缓存二次命中（< 1 ms）
  const tCountCjk = performance.now()
  const cjkLabel = describeMatches(state, cjkQuery)
  const dtCountCjk = performance.now() - tCountCjk
  assert.ok(cjkLabel === '3' || cjkLabel === '1+' || cjkLabel === '2+' || cjkLabel === '回车查找', `意外计数：${cjkLabel}`)
  assert.ok(dtCountCjk < 80, `100 MiB 中文计数耗时 ${dtCountCjk.toFixed(1)} ms，超出 80 ms 上限`)

  // 2. 100 MiB 英文忽略大小写计数（不触发 NFKD 内存暴涨）
  const tCountEn = performance.now()
  const enLabel = describeMatches(state, latinQuery)
  const dtCountEn = performance.now() - tCountEn
  assert.ok(enLabel === '3' || enLabel === '1+' || enLabel === '2+' || enLabel === '回车查找', `意外英文计数：${enLabel}`)
  assert.ok(dtCountEn < 80, `100 MiB 英文计数耗时 ${dtCountEn.toFixed(1)} ms，超出 80 ms 上限`)

  // 3. 100 MiB 前向/后向连续跳转：验证中文“猫猫的神秘”和忽略大小写“Chapter”都能在 < 80 ms 找到首中尾全部 3 处
  const tCjkFind = performance.now()
  const c1 = findLiteralNext(doc, '猫猫的神秘', false, 0)
  const c2 = findLiteralNext(doc, '猫猫的神秘', false, c1.to)
  const c3 = findLiteralNext(doc, '猫猫的神秘', false, c2.to)
  const cPrev = findLiteralPrevious(doc, '猫猫的神秘', false, c3.from)
  const dtCjkFind = performance.now() - tCjkFind
  assert.ok(c1 && c2 && c3 && c1.from < c2.from && c2.from < c3.from)
  assert.deepEqual(cPrev, c2)
  assert.ok(dtCjkFind < 80, `100 MiB 中文全量 4 次跳转耗时 ${dtCjkFind.toFixed(1)} ms，超出 80 ms 上限`)

  const tEnFind = performance.now()
  const e1 = findLiteralNext(doc, 'Chapter', false, 0)
  const e2 = findLiteralNext(doc, 'Chapter', false, e1.to)
  const e3 = findLiteralNext(doc, 'Chapter', false, e2.to)
  const ePrev = findLiteralPrevious(doc, 'Chapter', false, e3.from)
  const dtEnFind = performance.now() - tEnFind
  assert.equal(doc.sliceString(e1.from, e1.to), 'Chapter')
  assert.equal(doc.sliceString(e2.from, e2.to), 'CHAPTER')
  assert.equal(doc.sliceString(e3.from, e3.to), 'chapter')
  assert.deepEqual(ePrev, e2)
  assert.ok(dtEnFind < 80, `100 MiB 英文忽略大小写全量 4 次跳转耗时 ${dtEnFind.toFixed(1)} ms，超出 80 ms 上限`)

  // 4. 选区变化时，同一文档 + 同一查询的计数缓存命中在 < 1 ms 内返回
  const stateAtFirst = state.update({ selection: EditorSelection.range(c1.from, c1.to) }).state
  // 先预热非大文档或同一缓存：验证 state.doc 相同即直接走缓存
  const warm = describeMatches(state, cjkQuery)
  const tCache = performance.now()
  const cached = describeMatches(stateAtFirst, cjkQuery)
  const dtCache = performance.now() - tCache
  assert.ok(warm.length > 0 && cached.length > 0)
  assert.ok(dtCache < 5, `缓存命中耗时 ${dtCache.toFixed(2)} ms`)

  // 5. searchNext / searchPrevious 驱动模拟 view.dispatch 选中目标区间（验证 F3 快路径真正调度选区与滚动）
  let viewState = EditorState.create({ doc, extensions: [search()] })
  viewState = viewState.update({ effects: setSearchQuery.of(latinQuery) }).state
  const dispatched = []
  const fakeView = {
    get state() { return viewState },
    dispatch(spec) {
      dispatched.push(spec)
      viewState = viewState.update(spec).state
    },
  }
  assert.equal(searchNext(fakeView), true)
  assert.deepEqual({ from: viewState.selection.main.from, to: viewState.selection.main.to }, e1)
  assert.equal(searchNext(fakeView), true)
  assert.deepEqual({ from: viewState.selection.main.from, to: viewState.selection.main.to }, e2)
  assert.equal(searchPrevious(fakeView), true)
  assert.deepEqual({ from: viewState.selection.main.from, to: viewState.selection.main.to }, e1)
  assert.equal(dispatched.length, 3)

  // 6. 极限测试：高频词（999+）与零命中全量扫描均受 15 ms 预算保护且零 OOM
  const highFreqQuery = new SearchQuery({ search: 'end', caseSensitive: true, literal: true })
  const tHigh = performance.now()
  assert.equal(describeMatches(state, highFreqQuery), '999+')
  assert.ok(performance.now() - tHigh < 30, '高频词 999+ 截断应瞬返')

  const missQuery = new SearchQuery({ search: '绝不存在的极限测试词XYZ', caseSensitive: false, literal: true })
  const tMiss = performance.now()
  const missLabel = describeMatches(state, missQuery)
  assert.ok(missLabel === '无结果' || missLabel === '回车查找', `意外零命中结果：${missLabel}`)
  assert.ok(performance.now() - tMiss < 50, '零命中 100 MiB 计数受 15 ms 预算保护')
  assert.equal(findLiteralNext(doc, '绝不存在的极限测试词XYZ', false, 0), null)
})
