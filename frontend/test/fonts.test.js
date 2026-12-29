import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_FONT_ID,
  DEFAULT_FONT_PREF,
  DEFAULT_FONT_STACK,
  MANAGED_FONTS,
  buildFontStack,
  fontDisplayLabel,
  getManagedFont,
  isSameFontPref,
  quoteFontFamily,
  sanitizeFontPreference,
} from '../src/core/fonts.js'
import { openFontDialog } from '../src/views/font-dialog.js'

/** 构造轻量内存 DOM，支持自定义字体对话框、搜索、焦点与 CSS 变量预览验证。 */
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
      this.onkeydown = null
      this.autofocus = false
      this.disabled = false
      this.hidden = false
      this.value = ''
      const cssProps = new Map()
      this.style = {
        fontFamily: '',
        setProperty: (name, value) => cssProps.set(name, String(value)),
        getPropertyValue: (name) => cssProps.get(name) ?? '',
        removeProperty: (name) => cssProps.delete(name),
      }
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

    get role() {
      return this.attributes.get('role') ?? ''
    }
    set role(value) {
      this.setAttribute('role', value)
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

    append(...nodes) {
      for (const node of nodes) {
        const child = typeof node === 'string' ? new MockText(node) : node
        child.parentNode = this
        this.children.push(child)
      }
    }

    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null
      this.children = []
      this.append(...nodes)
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
      if (event.type === 'keydown' && typeof this.onkeydown === 'function') this.onkeydown(event)
    }

    click() {
      this.dispatchEvent({ type: 'click', target: this, stopPropagation: () => {} })
    }

    focus() {
      doc.activeElement = this
    }

    scrollIntoView() {}

    getBoundingClientRect() {
      return { left: 100, top: 80, right: 660, bottom: 640, width: 560, height: 560 }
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

  const documentElement = new MockElement('html')
  const body = new MockElement('body')
  const doc = {
    documentElement,
    body,
    activeElement: null,
    createElement: (tag) => new MockElement(tag),
    createElementNS: (ns, tag) => new MockElement(tag, ns),
    createTextNode: (data) => new MockText(data),
    querySelector: (selector) => body.querySelector(selector),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
  }
  return doc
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

function makeMockPreferences(initialFont = DEFAULT_FONT_PREF) {
  let font = sanitizeFontPreference(initialFont)
  const calls = []
  return {
    calls,
    get: (key) => (key === 'font' ? { ...font } : undefined),
    set: (key, value) => {
      if (key === 'font') {
        font = sanitizeFontPreference(value)
        calls.push(font)
      }
    },
  }
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0))

test('core/fonts 定义 4 套 SIL OFL 1.1 精选字体、规范化偏好并安全构建回退栈', () => {
  assert.equal(DEFAULT_FONT_ID, 'default')
  assert.deepEqual(
    MANAGED_FONTS.map((font) => font.id),
    ['lxgw-wenkai-mono', 'lxgw-neozhisong', 'jetbrains-mono', 'ibm-plex-mono'],
  )
  for (const font of MANAGED_FONTS) {
    assert.equal(font.license, 'SIL OFL 1.1')
    assert.ok(['cjk', 'mono'].includes(font.category))
    assert.ok(font.label && font.family && font.sizeHint && font.description)
    assert.equal(getManagedFont(font.id), font)
  }
  assert.equal(getManagedFont('unknown'), null)

  // sanitizeFontPreference：非法值与损坏结构全部回退为默认字体，且不共享引用
  for (const invalid of [null, undefined, 'Consolas', [], {}, { source: 'evil', family: 'Arial' }, { source: 'managed', id: 'nope' }, { source: 'system', family: '   ' }, { source: 'imported', id: 'x', family: '' }]) {
    const clean = sanitizeFontPreference(invalid)
    assert.deepEqual(clean, DEFAULT_FONT_PREF)
    assert.notEqual(clean, DEFAULT_FONT_PREF)
  }

  // managed 始终按清单规范化
  assert.deepEqual(
    sanitizeFontPreference({ source: 'managed', id: 'lxgw-wenkai-mono', family: 'Tampered', label: 'Fake' }),
    { source: 'managed', id: 'lxgw-wenkai-mono', family: 'LXGW WenKai Mono', label: '霞鹜文楷等宽' },
  )

  // system 与 imported 去除控制字符并补全缺省标签
  assert.deepEqual(
    sanitizeFontPreference({ source: 'system', family: '  Fira\nCode  ' }),
    { source: 'system', id: 'FiraCode', family: 'FiraCode', label: 'FiraCode' },
  )
  assert.deepEqual(
    sanitizeFontPreference({ source: 'imported', id: 'imp-1', family: 'My "Quote"\\Font', label: '我的字体' }),
    { source: 'imported', id: 'imp-1', family: 'My "Quote"\\Font', label: '我的字体' },
  )

  // buildFontStack 正确转义引号与反斜杠
  assert.equal(buildFontStack(DEFAULT_FONT_PREF), DEFAULT_FONT_STACK)
  assert.equal(quoteFontFamily('My "Quote"\\Font'), '"My \\"Quote\\"\\\\Font"')
  assert.equal(
    buildFontStack({ source: 'system', family: 'My "Quote"\\Font' }),
    '"My \\"Quote\\"\\\\Font", \'Cascadia Mono\', Consolas, \'Microsoft YaHei UI\', \'PingFang SC\', monospace',
  )
  assert.equal(fontDisplayLabel(DEFAULT_FONT_PREF), '默认字体')
  assert.equal(fontDisplayLabel({ source: 'managed', id: 'lxgw-neozhisong' }), '霞鹜新致宋')
  assert.equal(isSameFontPref({ source: 'system', family: 'Consolas' }, { source: 'system', id: 'Consolas', family: 'Consolas' }), true)
})

test('openFontDialog 支持搜索过滤、选中实时预览、应用持久化与取消回滚', async () => {
  await withMockDom(async (doc) => {
    const preferences = makeMockPreferences(DEFAULT_FONT_PREF)
    const fonts = {
      listSystemFonts: async () => ['Cascadia Mono', 'Consolas', 'Sarasa Mono SC', 'Microsoft YaHei UI'],
      getImportedFonts: () => [],
    }

    // 1. 浏览、搜索、实时预览后取消 -> 必须恢复原默认字体栈且不写入 preferences
    const pCancel = openFontDialog({ preferences, fonts })
    await flushMicrotasks()

    const dialog = doc.querySelector('dialog.font-dialog')
    assert.ok(dialog)
    assert.equal(dialog.open, true)
    assert.equal(dialog.getAttribute('closedby'), 'any')
    assert.equal(dialog.getAttribute('role'), null)
    assert.equal(dialog.getAttribute('aria-modal'), null)
    assert.equal(dialog.querySelectorAll('button.font-option').length, 4)

    // 搜索过滤（大小写不敏感）
    const search = dialog.querySelector('input.font-search-input')
    search.value = 'sarasa'
    search.dispatchEvent({ type: 'input', target: search })
    const filtered = dialog.querySelectorAll('button.font-option')
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].getAttribute('data-family'), 'Sarasa Mono SC')
    assert.equal(filtered[0].querySelector('span.font-option-sample').style.fontFamily, '"Sarasa Mono SC", var(--font-ui)')

    // 点击选中立即实时预览
    filtered[0].click()
    assert.equal(filtered[0].getAttribute('aria-selected'), 'true')
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, 'Sarasa Mono SC')
    assert.equal(
      doc.documentElement.style.getPropertyValue('--font-text'),
      buildFontStack({ source: 'system', family: 'Sarasa Mono SC' }),
    )

    // 点击取消 -> 回滚到默认字体栈，不调用 preferences.set
    const cancelBtn = dialog.querySelectorAll('button.button').find((b) => b.textContent === '取消')
    cancelBtn.click()
    assert.equal(await pCancel, 'cancel')
    assert.equal(doc.querySelector('dialog.font-dialog'), null)
    assert.equal(doc.documentElement.style.getPropertyValue('--font-text'), DEFAULT_FONT_STACK)
    assert.equal(preferences.calls.length, 0)

    // 2. 再次打开、选中 Consolas 并点击“应用” -> 持久化写入 preferences 并保持预览
    const pApply = openFontDialog({ preferences, fonts })
    await flushMicrotasks()
    const d2 = doc.querySelector('dialog.font-dialog')
    const consolas = d2.querySelectorAll('button.font-option').find((b) => b.getAttribute('data-family') === 'Consolas')
    consolas.click()
    const applyBtn = d2.querySelector('button.primary')
    applyBtn.click()
    assert.equal(await pApply, 'apply')
    assert.deepEqual(preferences.get('font'), {
      source: 'system',
      id: 'Consolas',
      family: 'Consolas',
      label: 'Consolas',
    })
    assert.equal(
      doc.documentElement.style.getPropertyValue('--font-text'),
      buildFontStack({ source: 'system', family: 'Consolas' }),
    )
  })
})

test('openFontDialog 支持导入本地字体立即预览、删除已导入字体并清理失效偏好', async () => {
  await withMockDom(async (doc) => {
    const initialImported = { source: 'imported', id: 'imp-old', family: 'Old Serif', label: '旧宋体' }
    const preferences = makeMockPreferences(initialImported)
    const removedIds = []
    const loadedIds = []
    let storedImported = [{ id: 'imp-old', family: 'Old Serif', label: '旧宋体' }]

    const fonts = {
      listSystemFonts: async () => ['Consolas'],
      getImportedFonts: () => [...storedImported],
      ensureImportedFontLoaded: async (id) => {
        loadedIds.push(id)
        return true
      },
      importLocalFont: async () => {
        const added = { id: 'imp-new', family: 'Custom Kai', label: '自定楷体' }
        storedImported.push(added)
        return added
      },
      removeImportedFont: async (id) => {
        removedIds.push(id)
        storedImported = storedImported.filter((item) => item.id !== id)
      },
    }

    const promise = openFontDialog({ preferences, fonts })
    await flushMicrotasks()

    const dialog = doc.querySelector('dialog.font-dialog')
    assert.equal(dialog.querySelectorAll('div.font-imported-chip').length, 1)
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, '旧宋体')

    // 导入新字体 -> 新增芯片并立即选中预览
    const importBtn = dialog.querySelector('button.font-import-btn')
    importBtn.click()
    await flushMicrotasks()

    assert.equal(dialog.querySelectorAll('div.font-imported-chip').length, 2)
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, '自定楷体')
    assert.equal(
      doc.documentElement.style.getPropertyValue('--font-text'),
      buildFontStack({ source: 'imported', id: 'imp-new', family: 'Custom Kai', label: '自定楷体' }),
    )

    // 点击旧导入字体芯片 -> 触发 ensureImportedFontLoaded 并切换预览
    const oldChipBtn = dialog.querySelectorAll('button.font-imported-select')[0]
    oldChipBtn.click()
    await flushMicrotasks()
    assert.deepEqual(loadedIds, ['imp-old'])
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, '旧宋体')

    // 删除当前正在使用（且原本保存）的旧导入字体 -> 回退到默认字体并同步清理 preferences
    const removeOldBtn = dialog.querySelectorAll('button.font-imported-remove')[0]
    removeOldBtn.click()
    await flushMicrotasks()

    assert.deepEqual(removedIds, ['imp-old'])
    assert.equal(dialog.querySelectorAll('div.font-imported-chip').length, 1)
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, '默认字体')
    assert.deepEqual(preferences.get('font'), DEFAULT_FONT_PREF)

    // 点背景外回退关闭 -> 不应回滚回已删除的旧字体，保持默认字体
    dialog.dispatchEvent({ type: 'pointerdown', clientX: 10, clientY: 10 })
    dialog.dispatchEvent({ type: 'pointerup', clientX: 10, clientY: 10 })
    assert.equal(await promise, 'cancel')
    assert.equal(doc.documentElement.style.getPropertyValue('--font-text'), DEFAULT_FONT_STACK)
  })
})

test('openFontDialog 支持键盘列表导航、恢复默认与无匹配空状态', async () => {
  await withMockDom(async (doc) => {
    const preferences = makeMockPreferences({ source: 'system', family: 'Consolas' })
    const fonts = {
      listSystemFonts: async () => ['Cascadia Mono', 'Consolas', 'SimSun'],
      getImportedFonts: () => [],
    }

    const promise = openFontDialog({ preferences, fonts })
    await flushMicrotasks()

    const dialog = doc.querySelector('dialog.font-dialog')
    const search = dialog.querySelector('input.font-search-input')
    const listbox = dialog.querySelector('div.font-listbox')
    const options = dialog.querySelectorAll('button.font-option')

    // 搜索框按 ArrowDown 聚焦到第一项，列表框内按 ArrowDown/End 切换焦点
    search.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: () => {} })
    assert.equal(doc.activeElement, options[0])
    listbox.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: () => {} })
    assert.equal(doc.activeElement, options[1])
    listbox.dispatchEvent({ type: 'keydown', key: 'End', preventDefault: () => {} })
    assert.equal(doc.activeElement, options[2])

    // 无匹配搜索显示空态文案
    search.value = 'no-such-font'
    search.dispatchEvent({ type: 'input', target: search })
    assert.equal(dialog.querySelectorAll('button.font-option').length, 0)
    assert.equal(dialog.querySelector('p.font-empty').textContent, '未找到匹配的字体。')

    // 点击恢复默认再应用 -> 切回 DEFAULT_FONT_PREF
    dialog.querySelector('button.font-reset-btn').click()
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, '默认字体')
    dialog.querySelector('button.primary').click()
    assert.equal(await promise, 'apply')
    assert.deepEqual(preferences.get('font'), DEFAULT_FONT_PREF)
  })
})
