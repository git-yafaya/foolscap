import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCommands } from '../src/app/commands.js'
import { createRedPenController } from '../src/app/red-pen-controller.js'
import {
  RESERVED_EDIT_SHORTCUTS,
  captureShortcutFromEvent,
  findShortcutConflict,
  formatShortcut,
  normalizeLegacyKey,
  resolveCommandKeys,
  sanitizeBindingString,
  sanitizeKeybindingsMap,
} from '../src/core/keybindings.js'
import { createWorkspace } from '../src/core/workspace.js'
import { openAnnotationsListDialog } from '../src/views/annotations.js'
import { createRedPenToolbar } from '../src/views/redpen-toolbar.js'
import { openShortcutsDialog } from '../src/views/shortcuts-dialog.js'
import { bindShortcuts, shortcutText } from '../src/views/shortcuts.js'
import { createStatusbar } from '../src/views/statusbar.js'

/** 构造轻量内存 DOM，支持快捷键设置框、录键事件捕获、冲突确认与动态分发测试。 */
function createMockEnv() {
  const winListeners = new Map()

  class MockText {
    constructor(data) {
      this.nodeType = 3
      this.data = String(data)
      this.parentNode = null
    }
    get textContent() { return this.data }
    set textContent(v) { this.data = String(v) }
  }

  class MockElement {
    constructor(tagName, ns = null) {
      this.nodeType = 1
      this.tagName = ns ? tagName : tagName.toUpperCase()
      this.namespaceURI = ns
      this.attributes = new Map()
      this.children = []
      this.parentNode = null
      this.listeners = new Map()
      this.open = false
      this.returnValue = ''
      this.onclick = null
      this.oninput = null
      this.disabled = false
      this.hidden = false
      this.autofocus = false
      this.value = ''
      this.title = ''
      this.dataset = {}
      this.style = { setProperty() {} }
      this.classList = {
        contains: (name) => this.className.split(/\s+/).filter(Boolean).includes(name),
        toggle: (name, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean))
          const next = force === undefined ? !set.has(name) : Boolean(force)
          if (next) set.add(name)
          else set.delete(name)
          this.className = [...set].join(' ')
          return next
        },
      }
    }
    get id() { return this.attributes.get('id') ?? '' }
    set id(v) { this.setAttribute('id', v) }
    get className() { return this.attributes.get('class') ?? '' }
    set className(v) { this.setAttribute('class', v) }
    get textContent() { return this.children.map((c) => c.textContent).join('') }
    set textContent(v) {
      this.children = [new MockText(v)]
      this.children[0].parentNode = this
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)) }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }
    append(...nodes) {
      for (const node of nodes) {
        const child = typeof node === 'string' ? new MockText(node) : node
        child.parentNode = this
        this.children.push(child)
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null
      this.children = []
      this.append(...nodes)
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    dispatchEvent(event) {
      const list = this.listeners.get(event.type) ?? []
      for (const fn of [...list]) fn(event)
      if (event.type === 'click' && typeof this.onclick === 'function') this.onclick(event)
      if (event.type === 'input' && typeof this.oninput === 'function') this.oninput(event)
    }
    click() {
      if (this.disabled) return
      this.dispatchEvent({ type: 'click', target: this, stopPropagation: () => {} })
    }
    focus() {}
    closest(selector) {
      let cur = this
      while (cur) {
        if (cur.matches?.(selector)) return cur
        cur = cur.parentNode
      }
      return null
    }
    getBoundingClientRect() { return { left: 100, top: 80, right: 720, bottom: 760, width: 620, height: 680 } }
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
      // 支持 #id / tag.cls[attr="val"] / .cls / dialog[open] / dialog.shortcuts-dialog[open]
      if (selector.startsWith('#')) return this.id === selector.slice(1)
      let rest = selector
      const attrMatches = [...rest.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)]
      rest = rest.replace(/\[[^\]]+\]/g, '')
      const parts = rest.split('.')
      const tag = parts[0]
      const classes = parts.slice(1).filter(Boolean)
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
      if (classes.length) {
        const own = new Set(this.className.split(/\s+/).filter(Boolean))
        for (const cls of classes) {
          if (!own.has(cls)) return false
        }
      }
      for (const [, attrName, attrVal] of attrMatches) {
        if (attrName === 'open') {
          if (!this.open) return false
        } else if (attrVal === undefined) {
          if (!this.attributes.has(attrName)) return false
        } else if (this.getAttribute(attrName) !== attrVal) {
          return false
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
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
  }

  const body = new MockElement('body')
  const document = {
    body,
    createElement: (tag) => new MockElement(tag),
    createElementNS: (ns, tag) => new MockElement(tag, ns),
    createTextNode: (data) => new MockText(data),
    getElementById: (id) => body.querySelector(`#${id}`),
    querySelector: (selector) => body.querySelector(selector),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const window = {
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, [])
      winListeners.get(type).push(fn)
    },
    removeEventListener: () => {},
  }
  return { document, window, winListeners }
}

function withMockEnv(fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const env = createMockEnv()
  globalThis.document = env.document
  globalThis.window = env.window
  const restore = () => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }
  try {
    const result = fn(env)
    return result?.finally ? result.finally(restore) : (restore(), result)
  } catch (error) {
    restore()
    throw error
  }
}

function makeKeyEvent(overrides = {}) {
  let prevented = false
  let stopped = false
  return {
    key: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    getModifierState: () => false,
    preventDefault: () => { prevented = true },
    stopPropagation: () => { stopped = true },
    get prevented() { return prevented },
    get stopped() { return stopped },
    ...overrides,
  }
}

test('core/keybindings 规范化遗留短写、校验保留编辑键、格式化与冲突检测', () => {
  // 遗留短写（含 '+'、'shift++'、'alt+m'、'tab' 与独立 F1-F12）
  assert.equal(normalizeLegacyKey('s'), 'ctrl+s')
  assert.equal(normalizeLegacyKey('shift+s'), 'ctrl+shift+s')
  assert.equal(normalizeLegacyKey('alt+m'), 'ctrl+alt+m')
  assert.equal(normalizeLegacyKey('tab'), 'ctrl+tab')
  assert.equal(normalizeLegacyKey('shift+tab'), 'ctrl+shift+tab')
  assert.equal(normalizeLegacyKey('='), 'ctrl+=')
  assert.equal(normalizeLegacyKey('+'), 'ctrl++')
  assert.equal(normalizeLegacyKey('shift++'), 'ctrl+shift++')
  assert.equal(normalizeLegacyKey('ctrl+shift+r'), 'ctrl+shift+r')
  assert.equal(normalizeLegacyKey('f2'), 'f2')

  // sanitizeBindingString 与 RESERVED_EDIT_SHORTCUTS
  assert.equal(sanitizeBindingString(''), '')
  assert.equal(sanitizeBindingString('  Alt+Z '), 'alt+z')
  assert.equal(sanitizeBindingString('Ctrl+Shift+R'), 'ctrl+shift+r')
  assert.equal(sanitizeBindingString('F9'), 'f9')
  assert.equal(sanitizeBindingString('Shift+F3'), 'shift+f3')
  assert.equal(sanitizeBindingString('ctrl++'), 'ctrl++')
  assert.equal(sanitizeBindingString('a'), null)
  assert.equal(sanitizeBindingString('shift+a'), null)
  assert.equal(sanitizeBindingString('enter'), null)
  for (const reserved of ['ctrl+c', 'ctrl+v', 'ctrl+x', 'ctrl+z', 'ctrl+y', 'ctrl+a']) {
    assert.equal(RESERVED_EDIT_SHORTCUTS.has(reserved), true)
    assert.equal(sanitizeBindingString(reserved), null)
  }

  // sanitizeKeybindingsMap 忽略非法项并保留合法绑定与显式解除 ''
  assert.deepEqual(
    sanitizeKeybindingsMap({
      save: 'Ctrl+Alt+S',
      wrap: 'Alt+Z',
      print: '',
      bad: 'x',
      hijack: 'ctrl+c',
      nonStr: 123,
    }),
    { save: 'ctrl+alt+s', wrap: 'alt+z', print: '' },
  )

  // captureShortcutFromEvent 完整状态机
  assert.equal(captureShortcutFromEvent(makeKeyEvent({ key: 'Control', ctrlKey: true })).status, 'modifier-only')
  assert.equal(captureShortcutFromEvent(makeKeyEvent({ key: 'Escape' })).status, 'cancel')
  assert.equal(captureShortcutFromEvent(makeKeyEvent({ key: 'Backspace' })).status, 'clear')
  assert.equal(captureShortcutFromEvent(makeKeyEvent({ key: 'Delete' })).status, 'clear')
  assert.equal(captureShortcutFromEvent(makeKeyEvent({ key: 'a' })).status, 'need-modifier')
  assert.equal(captureShortcutFromEvent(makeKeyEvent({ key: 'Enter' })).status, 'need-modifier')
  assert.equal(captureShortcutFromEvent(makeKeyEvent({ key: 'c', ctrlKey: true })).status, 'reserved')
  assert.equal(
    captureShortcutFromEvent(makeKeyEvent({ key: 'e', ctrlKey: true, altKey: true, getModifierState: (s) => s === 'AltGraph' })).status,
    'modifier-only',
  )
  assert.deepEqual(captureShortcutFromEvent(makeKeyEvent({ key: 'R', ctrlKey: true, shiftKey: true })), {
    status: 'ok',
    binding: 'ctrl+shift+r',
  })
  assert.deepEqual(captureShortcutFromEvent(makeKeyEvent({ key: 'z', altKey: true })), {
    status: 'ok',
    binding: 'alt+z',
  })
  assert.deepEqual(captureShortcutFromEvent(makeKeyEvent({ key: 'F9' })), {
    status: 'ok',
    binding: 'f9',
  })

  // formatShortcut、resolveCommandKeys 与 findShortcutConflict
  assert.equal(formatShortcut('ctrl+shift+r'), 'Ctrl+Shift+R')
  assert.equal(formatShortcut('alt+z'), 'Alt+Z')
  assert.equal(formatShortcut('f2'), 'F2')
  assert.equal(formatShortcut('ctrl+shift++'), 'Ctrl+Shift++')
  assert.equal(formatShortcut(''), '')

  const cmds = {
    save: { label: '保存', keys: ['s'] },
    wrap: { label: '自动换行' },
    redPenMark: { label: '红笔标注', keys: ['r'] },
  }
  assert.deepEqual(resolveCommandKeys('save', cmds.save, {}), ['ctrl+s'])
  assert.deepEqual(resolveCommandKeys('save', cmds.save, { save: '' }), [])
  assert.deepEqual(resolveCommandKeys('wrap', cmds.wrap, { wrap: 'alt+z' }), ['alt+z'])
  assert.deepEqual(findShortcutConflict(cmds, { wrap: 'alt+z' }, 'save', 'alt+z'), { id: 'wrap', label: '自动换行' })
  assert.equal(findShortcutConflict(cmds, { redPenMark: '' }, 'save', 'ctrl+r'), null)
})

test('bindShortcuts 与 shortcutText 动态响应自定义快捷键，且录制对话框打开时不抢占按键', () => {
  withMockEnv((env) => {
    const ran = []
    let keybindings = { wrap: 'alt+z', save: 'f9', print: '' }
    const preferences = {
      get: (key) => (key === 'keybindings' ? { ...keybindings } : undefined),
    }
    const commands = {
      save: { label: '保存', keys: ['s'], run: () => ran.push('save') },
      print: { label: '打印…', keys: ['p'], run: () => ran.push('print') },
      wrap: { label: '自动换行', run: () => ran.push('wrap') },
      redPenMark: { label: '红笔标注', keys: ['r'], run: () => ran.push('redPenMark') },
    }

    // shortcutText 兼顾 1 参数旧写法与 3 参数覆盖写法
    assert.equal(shortcutText({ keys: ['shift+s'] }), 'Ctrl+Shift+S')
    assert.equal(shortcutText({ keys: ['f2'] }), 'F2')
    assert.equal(shortcutText(commands.save, 'save', keybindings), 'F9')
    assert.equal(shortcutText(commands.wrap, 'wrap', keybindings), 'Alt+Z')
    assert.equal(shortcutText(commands.print, 'print', keybindings), '')

    bindShortcuts(commands, preferences)
    const onKeyDown = env.winListeners.get('keydown')[0]

    // 1. Alt+Z 触发自定义绑定的 wrap；F9 触发改键后的 save；旧 Ctrl+S 和已解除的 Ctrl+P 不再触发
    const evAltZ = makeKeyEvent({ key: 'z', altKey: true })
    onKeyDown(evAltZ)
    assert.equal(evAltZ.prevented, true)

    const evF9 = makeKeyEvent({ key: 'F9' })
    onKeyDown(evF9)
    assert.equal(evF9.prevented, true)

    const evOldSave = makeKeyEvent({ key: 's', ctrlKey: true })
    onKeyDown(evOldSave)
    assert.equal(evOldSave.prevented, false)

    const evUnboundPrint = makeKeyEvent({ key: 'p', ctrlKey: true })
    onKeyDown(evUnboundPrint)
    assert.equal(evUnboundPrint.prevented, false)

    assert.deepEqual(ran, ['wrap', 'save'])

    // 2. 当快捷键设置框打开时，bindShortcuts 必须在 preventDefault/stopPropagation 前直接放行 Ctrl+R！
    const fakeShortcutsDialog = env.document.createElement('dialog')
    fakeShortcutsDialog.className = 'shortcuts-dialog'
    fakeShortcutsDialog.showModal()
    env.document.body.append(fakeShortcutsDialog)

    const evDuringRecord = makeKeyEvent({ key: 'r', ctrlKey: true })
    onKeyDown(evDuringRecord)
    assert.equal(evDuringRecord.prevented, false, '快捷键录制框打开时不应拦截 Ctrl+R')
    assert.equal(evDuringRecord.stopped, false, '快捷键录制框打开时不应阻断事件传播')
    assert.deepEqual(ran, ['wrap', 'save'])
  })
})

test('openShortcutsDialog 支持搜索、录键、冲突替换、保护编辑键提示、Esc 退出录制、清除/重置与恢复默认', async () => {
  await withMockEnv(async (env) => {
    let keybindings = {}
    const preferences = {
      get: (key) => (key === 'keybindings' ? { ...keybindings } : undefined),
      set: (key, val) => {
        if (key === 'keybindings') keybindings = { ...val }
      },
    }
    const confirmMessages = []
    let confirmChoice = 'replace'
    const commands = {
      save: { label: '保存', keys: ['s'], run: () => {} },
      redPenMark: { label: '红笔标注', keys: ['r'], run: () => {} },
      wrap: { label: '自动换行', run: () => {} },
    }

    const promise = openShortcutsDialog({
      commands,
      preferences,
      confirm: async (opts) => {
        confirmMessages.push(opts.message)
        return confirmChoice
      },
    })

    const dialog = env.document.querySelector('dialog.shortcuts-dialog')
    assert.ok(dialog)
    assert.equal(dialog.open, true)
    assert.equal(dialog.querySelectorAll('div.shortcuts-row').length, 3)

    // 1. 搜索过滤
    const search = dialog.querySelector('input.shortcuts-search-input')
    search.value = '红笔'
    search.dispatchEvent({ type: 'input', target: search })
    assert.equal(dialog.querySelectorAll('div.shortcuts-row').length, 1)
    search.value = ''
    search.dispatchEvent({ type: 'input', target: search })
    assert.equal(dialog.querySelectorAll('div.shortcuts-row').length, 3)

    // 2. 点击 wrap 行开始录键 -> 先按保留键 Ctrl+C（提示错误并保持录制）-> 再按 Alt+Z 成功保存
    dialog.querySelector('button.shortcuts-key-btn[data-command-id="wrap"]').click()
    assert.ok(dialog.querySelector('button.shortcuts-key-btn[data-command-id="wrap"]').className.includes('is-recording'))

    const evReserved = makeKeyEvent({ key: 'c', ctrlKey: true })
    dialog.dispatchEvent({ ...evReserved, type: 'keydown' })
    const feedback = dialog.querySelector('p.shortcuts-feedback')
    assert.equal(feedback.hidden, false)
    assert.ok(feedback.textContent.includes('基础编辑快捷键'))
    assert.equal(keybindings.wrap, undefined)

    const evAltZ = makeKeyEvent({ key: 'z', altKey: true })
    dialog.dispatchEvent({ ...evAltZ, type: 'keydown' })
    assert.equal(keybindings.wrap, 'alt+z')
    assert.equal(feedback.hidden, true)

    // 3. 点击 save 行开始录键 -> 按下已绑定到 redPenMark 的 Ctrl+R -> 弹出冲突确认并替换绑定
    dialog.querySelector('button.shortcuts-key-btn[data-command-id="save"]').click()
    const evConflict = makeKeyEvent({ key: 'r', ctrlKey: true })
    dialog.dispatchEvent({ ...evConflict, type: 'keydown' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(confirmMessages.length, 1)
    assert.ok(confirmMessages[0].includes('Ctrl+R') && confirmMessages[0].includes('红笔标注'))
    assert.equal(keybindings.save, 'ctrl+r')
    assert.equal(keybindings.redPenMark, '')

    // 4. 录制时按 Esc 仅退出录制，不关闭对话框；按 Backspace 清除绑定
    dialog.querySelector('button.shortcuts-key-btn[data-command-id="wrap"]').click()
    dialog.dispatchEvent({ ...makeKeyEvent({ key: 'Escape' }), type: 'keydown' })
    assert.equal(dialog.open, true, '录键中按 Esc 不应关闭设置框')
    assert.equal(dialog.querySelector('button.shortcuts-key-btn.is-recording'), null)

    dialog.querySelector('button.shortcuts-key-btn[data-command-id="wrap"]').click()
    dialog.dispatchEvent({ ...makeKeyEvent({ key: 'Backspace' }), type: 'keydown' })
    assert.equal(keybindings.wrap, undefined)

    // 5. 点击底栏“恢复全部默认”清空全部覆盖，再关闭弹窗
    const resetAllBtn = dialog.querySelectorAll('button.button').find((b) => b.textContent === '恢复全部默认')
    assert.equal(resetAllBtn.disabled, false)
    resetAllBtn.click()
    assert.deepEqual(keybindings, {})
    assert.equal(resetAllBtn.disabled, true)

    dialog.querySelector('button.primary').click()
    assert.equal(await promise, 'close')
    assert.equal(env.document.querySelector('dialog.shortcuts-dialog'), null)
  })
})

test('快捷键… 命令可绑定全局触发与分组展示，且状态栏、红笔工具栏与空列表提示均动态同步自定义按键', async () => {
  await withMockEnv(async (env) => {
    const workspace = createWorkspace()
    workspace.addBlank()

    // 挂载状态栏与红笔按钮最小 DOM
    for (const [tag, id] of [
      ['button', 'position'],
      ['span', 'count'],
      ['button', 'annotations'],
      ['button', 'language'],
      ['button', 'encoding'],
      ['button', 'eol'],
      ['button', 'redpen'],
      ['div', 'editor'],
      ['article', 'reader'],
    ]) {
      const node = env.document.createElement(tag)
      node.id = id
      env.document.body.append(node)
    }

    let keybindings = {}
    const preferences = {
      get: (key) => (key === 'keybindings' ? { ...keybindings } : undefined),
      set: (key, val) => {
        if (key === 'keybindings') keybindings = { ...val }
      },
    }
    let openedShortcutsCount = 0
    const commands = createCommands({
      workspace,
      files: {},
      preferences,
      openSearch: () => {},
      openShortcuts: () => { openedShortcutsCount++ },
    })

    // 1. commands.shortcuts 默认无绑定，归入“视图与窗口”分组（不落入“其他”），绑定 Ctrl+, 后可全局触发
    assert.equal(commands.shortcuts.label, '快捷键…')
    assert.equal(commands.shortcuts.keys, undefined)
    assert.equal(shortcutText(commands.shortcuts, 'shortcuts', keybindings), '')

    const dlgPromise = openShortcutsDialog({ commands, preferences, confirm: async () => 'replace' })
    const dlg = env.document.querySelector('dialog.shortcuts-dialog')
    const sections = dlg.querySelectorAll('section.shortcuts-group')
    const groupTitles = sections.map((s) => s.querySelector('h3.shortcuts-group-title')?.textContent)
    assert.equal(groupTitles.includes('其他'), false, 'shortcuts 命令应归入“视图与窗口”，不应落入“其他”分组')
    const viewGroup = sections.find((s) => s.querySelector('h3.shortcuts-group-title')?.textContent === '视图与窗口')
    assert.ok(viewGroup.querySelector('button.shortcuts-key-btn[data-command-id="shortcuts"]'))
    dlg.close('close')
    await dlgPromise

    keybindings = { shortcuts: 'ctrl+,' }
    assert.equal(shortcutText(commands.shortcuts, 'shortcuts', keybindings), 'Ctrl+,')
    bindShortcuts(commands, preferences)
    const onKeyDown = env.winListeners.get('keydown')[0]
    const evComma = makeKeyEvent({ key: ',', ctrlKey: true })
    onKeyDown(evComma)
    assert.equal(evComma.prevented, true)
    assert.equal(openedShortcutsCount, 1)

    // 2. 状态栏 #position 与 #annotations 悬停提示随快捷键改动与清除动态更新
    const statusbar = createStatusbar({ workspace })
    const positionBtn = env.document.getElementById('position')
    const annotationsBtn = env.document.getElementById('annotations')
    statusbar.syncShortcutHints({ goToLine: 'Alt+G', redPenList: 'Alt+L' })
    assert.equal(positionBtn.title, '跳转到行 (Alt+G)')
    assert.equal(annotationsBtn.title, '查看红笔标注列表 (Alt+L)')
    statusbar.syncShortcutHints({ goToLine: '', redPenList: '' })
    assert.equal(positionBtn.title, '跳转到行')
    assert.equal(annotationsBtn.title, '查看红笔标注列表')

    // 3. 顶部 #redpen 与划词红笔工具条在初始化及 syncTooltips 时实时反映自定义/清空快捷键
    keybindings = { redPenMark: 'alt+m', redPenNote: 'alt+n' }
    const getShortcutHint = (id) => shortcutText(commands[id], id, keybindings)
    const toolbar = createRedPenToolbar({ workspace, getShortcutHint })
    const redpenBtn = env.document.getElementById('redpen')
    const markBarBtn = env.document.querySelector('button.redpen-toolbar-btn')
    const noteBarBtn = env.document.querySelectorAll('button.redpen-toolbar-btn')[2]
    assert.equal(redpenBtn.title, '红笔标注 (Alt+M)')
    assert.equal(markBarBtn.title, '红笔划线 (Alt+M)')
    assert.equal(noteBarBtn.title, '红笔备注 (Alt+N)')

    keybindings = { redPenMark: '', redPenNote: '' }
    toolbar.syncTooltips()
    assert.equal(redpenBtn.title, '红笔标注')
    assert.equal(markBarBtn.title, '红笔划线')
    assert.equal(noteBarBtn.title, '红笔备注')

    // 4. 红笔标注空列表提示与控制器 openList() 动态透传 redPenMark 快捷键（自定义与解除绑定均自然呈现）
    const listArgs = []
    const controller = createRedPenController({
      workspace,
      annotations: { forDoc: () => [], dormantForDoc: () => [] },
      openListDialog: (opts) => listArgs.push(opts),
      getShortcutHint,
    })
    keybindings = { redPenMark: 'alt+m' }
    controller.openList()
    assert.equal(listArgs.at(-1).markShortcut, 'Alt+M')

    const pCustom = openAnnotationsListDialog({ docName: 'a.md', items: [], markShortcut: 'Alt+M' })
    const emptyCustom = env.document.querySelector('p.annotations-empty')?.textContent ?? ''
    assert.ok(emptyCustom.includes('Alt+M') && !emptyCustom.includes('Ctrl+R'))
    env.document.querySelector('dialog.annotations-list-dialog').close('close')
    await pCustom

    keybindings = { redPenMark: '' }
    controller.openList()
    assert.equal(listArgs.at(-1).markShortcut, '')

    const pUnbound = openAnnotationsListDialog({ docName: 'a.md', items: [], markShortcut: '' })
    const emptyUnbound = env.document.querySelector('p.annotations-empty')?.textContent ?? ''
    assert.ok(!emptyUnbound.includes('Ctrl+R') && emptyUnbound.includes('悬浮工具条'))
    env.document.querySelector('dialog.annotations-list-dialog').close('close')
    await pUnbound
  })
})
