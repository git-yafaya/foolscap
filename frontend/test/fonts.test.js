import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_CJK_SLOT,
  DEFAULT_FONT_ID,
  DEFAULT_FONT_PREF,
  DEFAULT_FONT_STACK,
  DEFAULT_LATIN_SLOT,
  FOLLOW_LATIN_SLOT,
  LATIN_UNICODE_RANGE,
  MANAGED_FONTS,
  applyQuickFontChoice,
  buildFontStack,
  cloneFontPreference,
  fontDisplayLabel,
  fontSlotLabel,
  getManagedFont,
  isDefaultFontPref,
  isSameFontPref,
  needsLatinIsolation,
  quoteFontFamily,
  sanitizeFontPreference,
} from '../src/core/fonts.js'
import { openFontDialog } from '../src/views/font-dialog.js'

/** 构造轻量内存 DOM，支持双槽字体对话框、标签切换、搜索、焦点与 CSS 变量预览验证。 */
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
      this.tabIndex = -1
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
      if (this.disabled) return
      this.dispatchEvent({ type: 'click', target: this, stopPropagation: () => {} })
    }

    focus() {
      doc.activeElement = this
    }

    scrollIntoView() {}

    getBoundingClientRect() {
      return { left: 100, top: 80, right: 700, bottom: 760, width: 600, height: 680 }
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
  const head = new MockElement('head')
  const body = new MockElement('body')
  const findById = (root, id) => {
    for (const child of root.children) {
      if (child.nodeType !== 1) continue
      if (child.id === id) return child
      const nested = findById(child, id)
      if (nested) return nested
    }
    return null
  }
  const doc = {
    documentElement,
    head,
    body,
    activeElement: null,
    createElement: (tag) => new MockElement(tag),
    createElementNS: (ns, tag) => new MockElement(tag, ns),
    createTextNode: (data) => new MockText(data),
    getElementById: (id) => findById(head, id) ?? findById(body, id),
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
  let font = cloneFontPreference(initialFont)
  const calls = []
  return {
    calls,
    get: (key) => (key === 'font' ? cloneFontPreference(font) : undefined),
    set: (key, value) => {
      if (key === 'font') {
        font = cloneFontPreference(value)
        calls.push(font)
      }
    },
  }
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0))

test('core/fonts 双槽模型、unicode-range、旧版 v0.4.0 迁移与快捷搭配逻辑', () => {
  assert.equal(DEFAULT_FONT_ID, 'default')
  assert.ok(LATIN_UNICODE_RANGE.includes('U+0000-024F'))
  assert.ok(!LATIN_UNICODE_RANGE.includes('U+4E00'))
  assert.ok(!LATIN_UNICODE_RANGE.includes('U+3000'))
  assert.deepEqual(
    MANAGED_FONTS.map((font) => font.id),
    ['lxgw-wenkai-mono', 'lxgw-neozhisong', 'jetbrains-mono', 'ibm-plex-mono'],
  )
  for (const font of MANAGED_FONTS) {
    assert.equal(font.license, 'SIL OFL 1.1')
    assert.equal(getManagedFont(font.id), font)
  }

  // 非法值回退为默认双槽且返回深拷贝
  for (const invalid of [null, undefined, 'Consolas', [], {}, { source: 'evil', family: 'Arial' }, { source: 'managed', id: 'nope' }]) {
    const clean = sanitizeFontPreference(invalid)
    assert.deepEqual(clean, DEFAULT_FONT_PREF)
    assert.notEqual(clean, DEFAULT_FONT_PREF)
    assert.notEqual(clean.cjk, DEFAULT_FONT_PREF.cjk)
    assert.equal(isDefaultFontPref(clean), true)
  }

  // v0.4.0 旧版单槽偏好自动迁移
  assert.deepEqual(sanitizeFontPreference({ source: 'builtin', id: 'default', family: '', label: '' }), DEFAULT_FONT_PREF)
  assert.deepEqual(
    sanitizeFontPreference({ source: 'managed', id: 'lxgw-wenkai-mono', family: 'Tampered', label: 'Fake' }),
    {
      cjk: { source: 'managed', id: 'lxgw-wenkai-mono', family: 'LXGW WenKai Mono', label: '霞鹜文楷等宽' },
      latin: FOLLOW_LATIN_SLOT,
    },
  )
  assert.deepEqual(
    sanitizeFontPreference({ source: 'managed', id: 'jetbrains-mono' }),
    {
      cjk: DEFAULT_CJK_SLOT,
      latin: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
    },
  )
  assert.deepEqual(
    sanitizeFontPreference({ source: 'system', family: '  Fira\nCode  ' }),
    {
      cjk: { source: 'system', id: 'FiraCode', family: 'FiraCode', label: 'FiraCode' },
      latin: FOLLOW_LATIN_SLOT,
    },
  )
  assert.deepEqual(
    sanitizeFontPreference({ source: 'imported', id: 'imp-1', family: 'My "Quote"\\Font', label: '我的字体' }),
    {
      cjk: { source: 'imported', id: 'imp-1', family: 'My "Quote"\\Font', label: '我的字体' },
      latin: FOLLOW_LATIN_SLOT,
    },
  )

  // applyQuickFontChoice：先选 JetBrains Mono 再选 霞鹜文楷等宽，自动保留并配对！
  const step1 = applyQuickFontChoice(DEFAULT_FONT_PREF, 'jetbrains-mono')
  assert.equal(fontDisplayLabel(step1), 'JetBrains Mono')
  const step2 = applyQuickFontChoice(step1, 'lxgw-wenkai-mono')
  assert.equal(step2.latin.id, 'jetbrains-mono')
  assert.equal(step2.cjk.id, 'lxgw-wenkai-mono')
  assert.equal(fontDisplayLabel(step2), 'JetBrains Mono + 霞鹜文楷等宽')
  assert.equal(needsLatinIsolation(step2), true)

  // 从默认状态选霞鹜文楷等宽 -> 英文自动跟随中文
  const wkOnly = applyQuickFontChoice(DEFAULT_FONT_PREF, 'lxgw-wenkai-mono')
  assert.equal(wkOnly.latin.source, 'follow')
  assert.equal(fontDisplayLabel(wkOnly), '霞鹜文楷等宽')
  assert.equal(needsLatinIsolation(wkOnly), false)

  // 快捷切回默认 -> 双槽归位
  assert.deepEqual(applyQuickFontChoice(step2, DEFAULT_FONT_ID), DEFAULT_FONT_PREF)

  // buildFontStack & quoteFontFamily
  assert.equal(buildFontStack(DEFAULT_FONT_PREF), DEFAULT_FONT_STACK)
  assert.equal(quoteFontFamily('My "Quote"\\Font'), '"My \\"Quote\\"\\\\Font"')
  assert.equal(
    buildFontStack(step2, { isolatedLatinFamily: '__FoolscapLatin' }),
    `"__FoolscapLatin", "LXGW WenKai Mono", ${DEFAULT_FONT_STACK}`,
  )
  assert.equal(
    buildFontStack(step1, { isolatedLatinFamily: '__FoolscapLatin' }),
    `"__FoolscapLatin", 'Microsoft YaHei UI', 'PingFang SC', 'Cascadia Mono', Consolas, monospace`,
  )
  assert.equal(
    buildFontStack(wkOnly),
    `"LXGW WenKai Mono", ${DEFAULT_FONT_STACK}`,
  )
  assert.equal(fontSlotLabel(DEFAULT_CJK_SLOT, 'cjk'), '默认中文（微软雅黑）')
  assert.equal(fontSlotLabel(DEFAULT_LATIN_SLOT, 'latin'), '默认等宽（Cascadia Mono）')
  assert.equal(fontSlotLabel(FOLLOW_LATIN_SLOT, 'latin'), '跟随中文字体')
  assert.equal(isSameFontPref(step2, cloneFontPreference(step2)), true)
})

test('openFontDialog 双槽标签切换、独立搭配中英文字体、实时混排预览、应用与取消双槽回滚', async () => {
  await withMockDom(async (doc) => {
    const initial = {
      cjk: { source: 'system', id: 'KaiTi', family: 'KaiTi', label: 'KaiTi' },
      latin: DEFAULT_LATIN_SLOT,
    }
    const preferences = makeMockPreferences(initial)
    const previewLog = []
    const downloaded = new Set(['jetbrains-mono'])
    const ensured = []

    const fonts = {
      listSystemFonts: async () => ['Cascadia Mono', 'Consolas', 'KaiTi', 'Sarasa Mono SC', 'Microsoft YaHei UI'],
      getImportedFonts: () => [],
      isDownloaded: (id) => downloaded.has(id),
      ensureManagedFont: async (id) => {
        ensured.push(id)
        downloaded.add(id)
        return true
      },
    }

    // 1. 打开对话框 -> 确认双槽标签、混排预览横幅，修改中英两槽后点取消 -> 完整回滚到 initial
    const pCancel = openFontDialog({
      preferences,
      fonts,
      onPreview: (pref) => previewLog.push(cloneFontPreference(pref)),
    })
    await flushMicrotasks()

    const dialog = doc.querySelector('dialog.font-dialog')
    assert.ok(dialog)
    const cjkTab = dialog.querySelector('button.font-tab')
    const latinTab = dialog.querySelectorAll('button.font-tab')[1]
    assert.equal(cjkTab.getAttribute('aria-selected'), 'true')
    assert.equal(latinTab.getAttribute('aria-selected'), 'false')
    assert.equal(cjkTab.querySelector('span.font-tab-value').textContent, 'KaiTi')
    assert.equal(latinTab.querySelector('span.font-tab-value').textContent, '默认等宽（Cascadia Mono）')
    assert.ok(dialog.querySelector('p.font-preview-sample').textContent.includes('春江潮水连海平'))

    // 中文标签页点选“霞鹜文楷等宽”（未下载 -> 调用 ensureManagedFont 并更新中文槽位）
    const wkPreset = dialog.querySelectorAll('button.font-preset-chip').find((b) => b.getAttribute('data-preset-id') === 'lxgw-wenkai-mono')
    assert.ok(wkPreset.textContent.includes('需下载'))
    wkPreset.click()
    await flushMicrotasks()
    assert.deepEqual(ensured, ['lxgw-wenkai-mono'])
    assert.equal(cjkTab.querySelector('span.font-tab-value').textContent, '霞鹜文楷等宽')

    // 键盘 ArrowRight 切到“英文字体”标签页，并选中本机 Consolas
    const tablist = dialog.querySelector('div.font-tabs')
    tablist.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault: () => {} })
    assert.equal(latinTab.getAttribute('aria-selected'), 'true')
    assert.equal(doc.activeElement, latinTab)

    const search = dialog.querySelector('input.font-search-input')
    search.value = 'consolas'
    search.dispatchEvent({ type: 'input', target: search })
    const consolasOpt = dialog.querySelector('button.font-option')
    assert.equal(consolasOpt.getAttribute('data-family'), 'Consolas')
    consolasOpt.click()

    assert.equal(latinTab.querySelector('span.font-tab-value').textContent, 'Consolas')
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, 'Consolas + 霞鹜文楷等宽')
    assert.equal(previewLog.at(-1).latin.family, 'Consolas')
    assert.equal(previewLog.at(-1).cjk.id, 'lxgw-wenkai-mono')

    // 点取消 -> 回调 onPreview 恢复 initial 双槽，不写入 preferences
    const cancelBtn = dialog.querySelectorAll('button.button').find((b) => b.textContent === '取消')
    cancelBtn.click()
    assert.equal(await pCancel, 'cancel')
    assert.deepEqual(previewLog.at(-1), sanitizeFontPreference(initial))
    assert.equal(preferences.calls.length, 0)

    // 2. 再次打开：中文保持 KaiTi，切到英文字体选 JetBrains Mono 并点击“应用”
    const pApply = openFontDialog({ preferences, fonts })
    await flushMicrotasks()
    const d2 = doc.querySelector('dialog.font-dialog')
    d2.querySelectorAll('button.font-tab')[1].click()
    const jbPreset = d2.querySelectorAll('button.font-preset-chip').find((b) => b.getAttribute('data-preset-id') === 'jetbrains-mono')
    jbPreset.click()
    await flushMicrotasks()
    assert.equal(d2.querySelector('strong.font-current-name').textContent, 'JetBrains Mono + KaiTi')

    d2.querySelector('button.primary').click()
    assert.equal(await pApply, 'apply')
    assert.deepEqual(preferences.get('font'), {
      cjk: { source: 'system', id: 'KaiTi', family: 'KaiTi', label: 'KaiTi' },
      latin: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
    })
  })
})

test('openFontDialog 导入本地字体分配给当前激活槽位，删除导入字体时双槽同步清理', async () => {
  await withMockDom(async (doc) => {
    const initial = {
      cjk: { source: 'imported', id: 'imp-shared', family: 'Shared Font', label: '共用字体' },
      latin: { source: 'imported', id: 'imp-shared', family: 'Shared Font', label: '共用字体' },
    }
    const preferences = makeMockPreferences(initial)
    const removedIds = []
    let storedImported = [{ id: 'imp-shared', family: 'Shared Font', label: '共用字体' }]

    const fonts = {
      listSystemFonts: async () => ['Consolas', 'SimSun'],
      getImportedFonts: () => [...storedImported],
      ensureImportedFontLoaded: async () => true,
      importLocalFont: async () => {
        const added = { id: 'imp-latin', family: 'My Mono', label: '自定等宽' }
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
    // 切到英文字体标签后导入本地字体 -> 应只写入 latin 槽位，保留 cjk 槽位
    dialog.querySelectorAll('button.font-tab')[1].click()
    dialog.querySelector('button.font-import-btn').click()
    await flushMicrotasks()

    assert.equal(dialog.querySelector('strong.font-current-name').textContent, '自定等宽 + 共用字体')
    // 已导入字体预览筹码应使用按唯一 ID 隔离的 CSS 字体族名（与 #49 注册别名一致）
    const importedChips = dialog.querySelectorAll('button.font-imported-select')
    assert.equal(importedChips[0].style.fontFamily, '"__FoolscapImported_imp-shared", var(--font-ui)')
    assert.equal(importedChips[1].style.fontFamily, '"__FoolscapImported_imp-latin", var(--font-ui)')

    // 删除被 cjk（及原始 saved 两槽）使用的 imp-shared -> cjk 归位默认，saved 同步清理，latin 的自定等宽保持不变
    dialog.querySelectorAll('button.font-imported-remove')[0].click()
    await flushMicrotasks()

    assert.deepEqual(removedIds, ['imp-shared'])
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, '自定等宽')
    assert.deepEqual(preferences.get('font'), DEFAULT_FONT_PREF)

    // 点背景取消 -> 不会回滚到已删字体，保持默认
    dialog.dispatchEvent({ type: 'pointerdown', clientX: 10, clientY: 10 })
    dialog.dispatchEvent({ type: 'pointerup', clientX: 10, clientY: 10 })
    assert.equal(await promise, 'cancel')
    assert.equal(doc.documentElement.style.getPropertyValue('--font-text'), DEFAULT_FONT_STACK)
  })
})

test('openFontDialog 支持“跟随中文字体”、恢复默认、列表键盘导航与无匹配空状态', async () => {
  await withMockDom(async (doc) => {
    const preferences = makeMockPreferences({
      cjk: { source: 'system', id: 'SimSun', family: 'SimSun', label: 'SimSun' },
      latin: { source: 'system', id: 'Consolas', family: 'Consolas', label: 'Consolas' },
    })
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

    // 键盘搜索框 ArrowDown -> 列表首项 -> ArrowDown / End
    search.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: () => {} })
    assert.equal(doc.activeElement, options[0])
    listbox.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: () => {} })
    assert.equal(doc.activeElement, options[1])
    listbox.dispatchEvent({ type: 'keydown', key: 'End', preventDefault: () => {} })
    assert.equal(doc.activeElement, options[2])

    // 切到英文字体点击“跟随中文字体”
    dialog.querySelectorAll('button.font-tab')[1].click()
    const followBtn = dialog.querySelectorAll('button.font-preset-chip').find((b) => b.getAttribute('data-preset-id') === FOLLOW_LATIN_SLOT.id)
    followBtn.click()
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, 'SimSun')

    // 无匹配搜索显示空态文案
    search.value = 'no-such-font'
    search.dispatchEvent({ type: 'input', target: search })
    assert.equal(dialog.querySelector('p.font-empty').textContent, '未找到匹配的字体。')

    // 恢复默认并应用 -> 双槽归位
    dialog.querySelector('button.font-reset-btn').click()
    assert.equal(dialog.querySelector('strong.font-current-name').textContent, '默认字体')
    dialog.querySelector('button.primary').click()
    assert.equal(await promise, 'apply')
    assert.deepEqual(preferences.get('font'), DEFAULT_FONT_PREF)
  })
})
