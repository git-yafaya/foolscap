import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Marked } from 'marked'
import { toggleMarkdownTask } from '../src/core/markdown-tasks.js'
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
