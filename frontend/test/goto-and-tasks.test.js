import assert from 'node:assert/strict'
import { test } from 'node:test'
import { history, isolateHistory, redo, undo } from '@codemirror/commands'
import { EditorSelection, EditorState } from '@codemirror/state'
import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import { openDocument } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import {
  extractMarkdownTasks,
  findMarkdownTaskEdit,
  matchFrontmatter,
  toggleMarkdownTask,
} from '../src/core/markdown-tasks.js'
import { createWorkspace } from '../src/core/workspace.js'
import { createContent } from '../src/views/content.js'
import { openGoToLineDialog, parseGoToLineInput } from '../src/views/goto-line.js'

/** 构造轻量内存 DOM，支持跳转到行对话框、表单提交、选区与错误态验证。 */
function createMockDocument() {
  class MockText {
    constructor(data) {
      this.nodeType = 3
      this.data = String(data)
      this.parentNode = null
    }
    get textContent() {
      return this.data
    }
    set textContent(value) {
      this.data = String(value)
    }
  }

  class MockElement {
    constructor(tagName) {
      this.nodeType = 1
      this.tagName = tagName.toUpperCase()
      this.attributes = new Map()
      this.children = []
      this.parentNode = null
      this.listeners = new Map()
      this.open = false
      this.returnValue = ''
      this.onclick = null
      this.oninput = null
      this.onsubmit = null
      this.autofocus = false
      this.hidden = false
      this.value = ''
      this.selected = false
      this.focused = false
    }

    get id() {
      return this.attributes.get('id') ?? ''
    }
    set id(value) {
      this.setAttribute('id', value)
    }

    get className() {
      return this.attributes.get('class') ?? ''
    }
    set className(value) {
      this.setAttribute('class', value)
    }

    get textContent() {
      return this.children.map((child) => child.textContent).join('')
    }
    set textContent(value) {
      this.children = [new MockText(value)]
      this.children[0].parentNode = this
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value))
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null
    }
    removeAttribute(name) {
      this.attributes.delete(name)
    }

    append(...nodes) {
      for (const node of nodes) {
        const child = typeof node === 'string' ? new MockText(node) : node
        child.parentNode = this
        this.children.push(child)
      }
    }

    remove() {
      if (!this.parentNode) return
      const index = this.parentNode.children.indexOf(this)
      if (index !== -1) this.parentNode.children.splice(index, 1)
      this.parentNode = null
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }

    dispatchEvent(event) {
      const list = this.listeners.get(event.type) ?? []
      for (const fn of list) fn(event)
      if (event.type === 'click' && typeof this.onclick === 'function') this.onclick(event)
      if (event.type === 'input' && typeof this.oninput === 'function') this.oninput(event)
      if (event.type === 'submit' && typeof this.onsubmit === 'function') this.onsubmit(event)
    }

    click() {
      this.dispatchEvent({ type: 'click', target: this })
    }

    focus() {
      this.focused = true
    }

    select() {
      this.selected = true
    }

    getBoundingClientRect() {
      return { left: 100, top: 80, right: 460, bottom: 260, width: 360, height: 180 }
    }

    showModal() {
      this.open = true
      this.setAttribute('open', '')
    }

    close(value) {
      if (value !== undefined) this.returnValue = String(value)
      this.open = false
      this.attributes.delete('open')
      this.dispatchEvent({ type: 'close', target: this })
    }

    matches(selector) {
      const parts = selector.split('.')
      const tag = parts[0]
      const classes = parts.slice(1)
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
      if (classes.length) {
        const own = new Set(this.className.split(/\s+/).filter(Boolean))
        for (const cls of classes) {
          if (!own.has(cls)) return false
        }
      }
      return true
    }

    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (child.nodeType !== 1) continue
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  const body = new MockElement('body')
  return {
    body,
    createElement: (tag) => new MockElement(tag),
    createTextNode: (data) => new MockText(data),
    querySelector: (selector) => body.querySelector(selector),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
  }
}

function withMockDom(fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const mockDoc = createMockDocument()
  globalThis.document = mockDoc
  globalThis.window = { removeEventListener: () => {} }
  const restore = () => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }
  try {
    const result = fn(mockDoc)
    return result?.finally ? result.finally(restore) : (restore(), result)
  } catch (error) {
    restore()
    throw error
  }
}

test('toggleMarkdownTask 跳过 YAML 头部、围栏代码块与缩进代码，精确切换各类任务列表并保留 CRLF', () => {
  const doc = [
    '---',
    'title: 任务清单',
    'notes:',
    '  - [ ] frontmatter 假任务',
    '---',
    '# 待办',
    '',
    '```markdown',
    '- [ ] 围栏代码块里的假任务',
    '```',
    '',
    '~~~',
    '* [x] 波浪围栏里的假任务',
    '~~~',
    '',
    '    - [ ] 顶层四空格缩进代码假任务',
    '',
    '- [ ] 第一项任务',
    '  - [x] 嵌套子任务',
    '    - [X] 四空格深层子任务',
    '1. [ ] 有序列表任务',
    '2) [x] 右括号有序任务',
    '> ```',
    '> - [ ] 引用内代码块假任务',
    '> ```',
    '> - [ ] 引用块里的真实任务',
    '+ [ ] 加号任务',
  ].join('\r\n')

  // 与 Marked 实际渲染的 checkbox 数量和初始状态逐项对齐
  const marked = new Marked({ gfm: true })
  const renderedHtml = marked.parse(doc.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, ''))
  const initialStates = [...renderedHtml.matchAll(/<input\b[^>]*type="checkbox"[^>]*>/g)].map((m) =>
    m[0].includes('checked'),
  )
  assert.deepEqual(initialStates, [false, true, true, false, true, false, false])

  // 切换第 0 项（false -> true）：保留 CRLF，且不动 YAML 与代码块
  const t0 = toggleMarkdownTask(doc, 0, true)
  assert.ok(t0.includes('  - [ ] frontmatter 假任务\r\n'))
  assert.ok(t0.includes('- [ ] 围栏代码块里的假任务\r\n'))
  assert.ok(t0.includes('    - [ ] 顶层四空格缩进代码假任务\r\n'))
  assert.ok(t0.includes('\r\n- [x] 第一项任务\r\n'))
  assert.equal(t0.includes('\n') && !t0.replace(/\r\n/g, '').includes('\n'), true, '应完整保留 CRLF')

  // 切换第 2 项（大写 [X] -> [ ]，四空格嵌套在父列表下）
  const t2 = toggleMarkdownTask(doc, 2, false)
  assert.ok(t2.includes('    - [ ] 四空格深层子任务\r\n'))

  // 切换第 3 项（有序列表 1. [ ] -> [x]）
  const t3 = toggleMarkdownTask(doc, 3, true)
  assert.ok(t3.includes('1. [x] 有序列表任务\r\n'))

  // 切换第 5 项（引用块内围栏后的真实任务）
  const t5 = toggleMarkdownTask(doc, 5, true)
  assert.ok(t5.includes('> - [ ] 引用内代码块假任务\r\n'))
  assert.ok(t5.includes('> - [x] 引用块里的真实任务\r\n'))

  // 切换第 6 项（末尾 + [ ]）
  const t6 = toggleMarkdownTask(doc, 6, true)
  assert.ok(t6.endsWith('+ [x] 加号任务'))

  // 越界或非法序号返回原文不变
  assert.equal(toggleMarkdownTask(doc, -1, true), doc)
  assert.equal(toggleMarkdownTask(doc, 99, true), doc)
  assert.equal(toggleMarkdownTask(doc, 1.5, true), doc)
})

test('toggleMarkdownTask 支持四反引号嵌套三反引号代码块且不误匹配无内容空方括号', () => {
  const md = [
    '````md',
    '```',
    '- [ ] 四反引号内的假任务',
    '```',
    '````',
    '- [ ]',
    '- [ ]a',
    '- [ ] 真正的任务',
  ].join('\n')

  const next = toggleMarkdownTask(md, 0, true)
  assert.ok(next.includes('- [ ] 四反引号内的假任务\n'))
  assert.ok(next.includes('\n- [ ]\n'))
  assert.ok(next.includes('\n- [ ]a\n'))
  assert.ok(next.endsWith('- [x] 真正的任务'))
})

test('#35 extractMarkdownTasks / findMarkdownTaskEdit 与 Marked 渲染完全对齐（HTML 注释、折叠块、同行嵌套、列表缩进代码、段落邻接 2. [ ]）', () => {
  const md = [
    '<!--',
    '- [ ] 注释中隐藏的旧任务',
    '-->',
    '',
    '<details><summary>折叠标题</summary>',
    '- [ ] 紧跟 summary 的假任务',
    '</details>',
    '',
    '- - [ ] 甲（同行嵌套）',
    '- [ ] 乙（常规任务）',
    '',
    '普通段落第一行',
    '2. [ ] 紧跟段落的假任务',
    '',
    '- 父列表项',
    '',
    '      - [ ] 列表项中缩进代码块里的假任务',
    '',
    '  - [ ] 丙（列表内真实子任务）',
    '  > - [x] 丁（列表引用内任务）',
    '',
    '---',
    '',
    '- [ ] 戊（分隔线后任务）',
  ].join('\r\n')

  const marked = new Marked({ gfm: true })
  const renderedHtml = marked.parse(md)
  const expectedStates = [...renderedHtml.matchAll(/<input\b[^>]*type="checkbox"[^>]*>/g)].map((m) =>
    m[0].includes('checked'),
  )
  const tasks = extractMarkdownTasks(md)
  assert.equal(tasks.length, expectedStates.length)
  assert.deepEqual(tasks.map((t) => t.checked), expectedStates)
  assert.equal(tasks.length, 5)

  // 逐个点击每一个复选框，核对仅修改对应行且保留 CRLF 与全部假任务原样不变。
  const expectedLines = [
    '- - [x] 甲（同行嵌套）',
    '- [x] 乙（常规任务）',
    '  - [x] 丙（列表内真实子任务）',
    '  > - [ ] 丁（列表引用内任务）',
    '- [x] 戊（分隔线后任务）',
  ]
  for (let i = 0; i < tasks.length; i++) {
    const nextChecked = !tasks[i].checked
    const edit = findMarkdownTaskEdit(md, i, nextChecked)
    assert.equal(edit.insert, nextChecked ? '[x]' : '[ ]')
    assert.match(md.slice(edit.from, edit.to), /^\[[ xX]\]$/)

    const updated = md.slice(0, edit.from) + edit.insert + md.slice(edit.to)
    assert.ok(updated.includes('- [ ] 注释中隐藏的旧任务\r\n'))
    assert.ok(updated.includes('- [ ] 紧跟 summary 的假任务\r\n'))
    assert.ok(updated.includes('2. [ ] 紧跟段落的假任务\r\n'))
    assert.ok(updated.includes('      - [ ] 列表项中缩进代码块里的假任务\r\n'))
    assert.ok(updated.includes(expectedLines[i]), `第 ${i} 项应精确修改为：${expectedLines[i]}`)
    assert.equal(updated.replace(/\r\n/g, '').includes('\n'), false, '应完整保留 CRLF 换行符')
  }

  // 非法或越界任务编号抛出明确中文错误，绝不静默改错行。
  assert.throws(() => findMarkdownTaskEdit(md, -1, true), /无效的任务清单编号/)
  assert.throws(() => findMarkdownTaskEdit(md, 99, true), /无法定位要勾选的任务项/)

  // 水平分隔线开头的文档不被误当成 YAML frontmatter 跳过，其间任务可正常定位。
  const hrDoc = '---\n\n- [ ] 分隔线间任务\n\n---\n\n正文\n'
  assert.equal(matchFrontmatter(hrDoc), '')
  const hrEdit = findMarkdownTaskEdit(hrDoc, 0, true)
  assert.equal(hrDoc.slice(hrEdit.from, hrEdit.to), '[ ]')
  assert.equal(toggleMarkdownTask(hrDoc, 0, true), '---\n\n- [x] 分隔线间任务\n\n---\n\n正文\n')
})

test('#37 阅读模式勾选任务经由 applyTextEdit 提交局部事务，保留撤销栈（先撤勾选再撤输入）与光标/滚动位置', async () => {
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const prevSanitize = DOMPurify.sanitize
  const prevErr = console.error
  DOMPurify.sanitize = () => ({ tagName: '#fragment', children: [] })
  console.error = () => {}

  const toasts = []
  const makeNode = (tag) => {
    const attrs = new Map()
    return {
      tagName: tag.toUpperCase(),
      hidden: false,
      inert: false,
      scrollTop: 0,
      scrollHeight: 800,
      clientHeight: 400,
      textContent: '',
      children: [],
      dataset: {},
      style: { setProperty() {} },
      classList: { toggle() {} },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = [...items] },
      remove() {},
      focus() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    }
  }
  const reader = makeNode('article')
  const editorEl = makeNode('div')
  const modeEl = makeNode('div')
  globalThis.document = {
    body: { append(node) { if (node.className === 'toast') toasts.push(node.textContent) } },
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => ({ reader, editor: editorEl, mode: modeEl }[id] ?? null),
    querySelector: () => null,
  }
  globalThis.requestAnimationFrame = () => {}

  try {
    const workspace = createWorkspace()
    const doc = openDocument({
      name: 'todo.md',
      path: 'D:\\todo.md',
      bytes: encode('笔记：\n- [ ] 第一项\n- [ ] 第二项\n', 'utf-8', '\n'),
    }).doc
    workspace.add(doc)
    workspace.activate(doc)

    // 用真实 CodeMirror EditorState + history() 模拟 editor.applyTextEdit（与 editor.js 同源）
    let cmState = EditorState.create({
      doc: doc.content,
      selection: EditorSelection.cursor(3),
      extensions: [history()],
    })
    const dispatch = (tr) => {
      cmState = tr.state ? tr.state : cmState.update(tr).state
      workspace.update(doc, { content: cmState.doc })
    }

    // 1. 编辑模式下先输入几个字
    dispatch({ changes: { from: 3, to: 3, insert: '先行记录' }, selection: EditorSelection.cursor(7), userEvent: 'input.type' })
    assert.equal(doc.content.toString(), '笔记：先行记录\n- [ ] 第一项\n- [ ] 第二项\n')
    assert.equal(cmState.selection.main.head, 7)

    let applyCalls = 0
    const fakeEditor = {
      focus() {},
      scrollProgress: () => 0,
      applyTextEdit(targetDoc, { from, to, insert }) {
        applyCalls++
        assert.equal(targetDoc, doc)
        dispatch({
          changes: { from, to, insert },
          annotations: isolateHistory.of('full'),
          userEvent: 'input.task',
        })
        return true
      },
    }

    createContent({ workspace, editor: fakeEditor, copy: async () => true, shortcut: 'Ctrl+E' })

    // 2. 切入阅读模式并勾选第一项任务
    workspace.update(doc, { reading: true })
    await new Promise((r) => setTimeout(r, 20))
    reader.scrollTop = 160
    const cb = {
      checked: true,
      dataset: { taskIndex: '0' },
      closest: (sel) => (sel === 'input[type="checkbox"][data-task-index]' ? cb : null),
    }
    await reader.onchange({ target: cb })
    await new Promise((r) => setTimeout(r, 20))

    assert.equal(applyCalls, 1)
    assert.equal(doc.content.toString(), '笔记：先行记录\n- [x] 第一项\n- [ ] 第二项\n')
    assert.equal(reader.scrollTop, 160, '勾选任务后阅读滚动位置不得重置')
    assert.equal(cmState.selection.main.head, 7, '光标位置必须保留不变')

    // 3. 切回编辑模式连续 Ctrl+Z：先撤销勾选，再撤销先前输入的文字；Ctrl+Y 依次重做。
    workspace.update(doc, { reading: false })
    assert.equal(undo({ state: cmState, dispatch }), true)
    assert.equal(doc.content.toString(), '笔记：先行记录\n- [ ] 第一项\n- [ ] 第二项\n')
    assert.equal(undo({ state: cmState, dispatch }), true)
    assert.equal(doc.content.toString(), '笔记：\n- [ ] 第一项\n- [ ] 第二项\n')
    assert.equal(redo({ state: cmState, dispatch }), true)
    assert.equal(doc.content.toString(), '笔记：先行记录\n- [ ] 第一项\n- [ ] 第二项\n')
    assert.equal(redo({ state: cmState, dispatch }), true)
    assert.equal(doc.content.toString(), '笔记：先行记录\n- [x] 第一项\n- [ ] 第二项\n')

    // 4. 越界任务索引或 taskFrom 失配时，恢复复选框状态、不改正文并弹出错误提示
    workspace.update(doc, { reading: true })
    await new Promise((r) => setTimeout(r, 20))
    const staleCb = {
      checked: true,
      dataset: { taskIndex: '0', taskFrom: '999' },
      closest: (sel) => (sel === 'input[type="checkbox"][data-task-index]' ? staleCb : null),
    }
    await reader.onchange({ target: staleCb })
    assert.equal(staleCb.checked, false, '位置失配时必须回滚 checkbox.checked')
    assert.match(toasts.at(-1), /任务项位置已变化/)
  } finally {
    console.error = prevErr
    if (prevSanitize === undefined) delete DOMPurify.sanitize
    else DOMPurify.sanitize = prevSanitize
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
  }
})

test('parseGoToLineInput 解析纯行号、半角/全角行:列并拦截非法输入', () => {
  assert.deepEqual(parseGoToLineInput('42', 100), { line: 42, column: 1 })
  assert.deepEqual(parseGoToLineInput('42:5', 100), { line: 42, column: 5 })
  assert.deepEqual(parseGoToLineInput(' 42：5 ', 100), { line: 42, column: 5 })
  assert.deepEqual(parseGoToLineInput('999:12', 100), { line: 100, column: 12 })

  for (const bad of ['', '   ', 'abc', '0', '-5', '42:0', '42:abc', '42:5:1', '12.3']) {
    assert.equal(parseGoToLineInput(bad, 100), null, `应拒绝：${bad}`)
  }
})

test('openGoToLineDialog 支持预填全选、42 / 42:5 / 42：5 跳转、非法输入标红与 Esc 取消', async () => {
  await withMockDom(async (doc) => {
    const jumps = []

    // 1. 42 提交，且先关闭弹窗再调用 onJump
    let sawDialogOpenInJump = null
    const p1 = openGoToLineDialog({
      currentLine: 12,
      totalLines: 200,
      onJump: (line, col) => {
        sawDialogOpenInJump = Boolean(doc.querySelector('dialog.goto-dialog'))
        jumps.push([line, col])
      },
    })
    const d1 = doc.querySelector('dialog.goto-dialog')
    assert.ok(d1)
    assert.equal(d1.open, true)
    assert.equal(d1.getAttribute('closedby'), 'any')
    assert.equal(d1.getAttribute('role'), null)
    assert.equal(d1.getAttribute('aria-modal'), null)
    assert.equal(d1.querySelector('span.goto-hint').textContent, '1 – 200，支持 行:列')

    const input1 = d1.querySelector('input.goto-input')
    assert.equal(input1.value, '12')
    assert.equal(input1.focused, true)
    assert.equal(input1.selected, true)

    // 先输入非法字符提交 -> 标红 aria-invalid="true"、不关闭弹窗、不崩溃
    input1.value = 'abc'
    const form1 = d1.querySelector('form.goto-form')
    form1.dispatchEvent({ type: 'submit', preventDefault: () => {} })
    assert.equal(d1.open, true)
    assert.equal(input1.getAttribute('aria-invalid'), 'true')
    assert.equal(d1.querySelector('p.goto-error').hidden, false)

    // 修改输入后清除错误态，再提交 42
    input1.value = '42'
    input1.dispatchEvent({ type: 'input', target: input1 })
    assert.equal(input1.getAttribute('aria-invalid'), null)
    assert.equal(d1.querySelector('p.goto-error').hidden, true)

    form1.dispatchEvent({ type: 'submit', preventDefault: () => {} })
    assert.equal(await p1, true)
    assert.equal(sawDialogOpenInJump, false)
    assert.deepEqual(jumps, [[42, 1]])

    // 2. 半角冒号 42:5 与全角冒号 42：5
    for (const raw of ['42:5', '42：5']) {
      const p = openGoToLineDialog({
        currentLine: 1,
        totalLines: 100,
        onJump: (line, col) => jumps.push([line, col]),
      })
      const d = doc.querySelector('dialog.goto-dialog')
      d.querySelector('input.goto-input').value = raw
      d.querySelector('form.goto-form').dispatchEvent({ type: 'submit', preventDefault: () => {} })
      assert.equal(await p, true)
    }
    assert.deepEqual(jumps, [
      [42, 1],
      [42, 5],
      [42, 5],
    ])

    // 3. 按 Esc（空 returnValue）取消，不触发 onJump 且清理 DOM
    const pEsc = openGoToLineDialog({
      currentLine: 5,
      totalLines: 50,
      onJump: () => assert.fail('Esc 取消不应触发跳转'),
    })
    const dEsc = doc.querySelector('dialog.goto-dialog')
    // 防止重复打开第二个实例
    assert.equal(await openGoToLineDialog({ currentLine: 5, totalLines: 50 }), false)
    assert.equal(doc.querySelectorAll('dialog.goto-dialog').length, 1)

    dEsc.close('')
    assert.equal(await pEsc, false)
    assert.equal(doc.querySelector('dialog.goto-dialog'), null)
  })
})
