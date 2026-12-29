// 测试主菜单“显示”二级面板、自绘主题下拉框、“关于…”入口及键盘无障碍协调。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCommands } from '../src/app/commands.js'
import { loadPreferences } from '../src/app/preferences.js'
import { createWorkspace } from '../src/core/workspace.js'
import { closeMenu, openMenu } from '../src/ui/menu.js'
import { segmented } from '../src/ui/segmented.js'
import { select } from '../src/ui/select.js'
import { reportError } from '../src/ui/toast.js'
import { createMainMenu } from '../src/views/main-menu.js'

/** 构造最小可用的 DOM 环境，支持事件冒泡、属性匹配与焦点追踪。 */
function createDom({ width = 1280, height = 800 } = {}) {
  const docListeners = new Map()
  const winListeners = new Map()
  let activeElement = null

  function matchesSingle(el, selector) {
    if (!selector) return false
    if (selector === '[hidden]') return el.hidden
    if (selector === 'button:not(:disabled)') return el.tagName === 'BUTTON' && !el.disabled
    if (selector === 'dialog.palette-dialog') return el.tagName === 'DIALOG' && el.classList.contains('palette-dialog')
    if (selector === 'dialog.font-dialog') return el.tagName === 'DIALOG' && el.classList.contains('font-dialog')
    if (selector === 'button.font-option') return el.tagName === 'BUTTON' && el.classList.contains('font-option')
    if (selector === 'button.font-imported-select') return el.tagName === 'BUTTON' && el.classList.contains('font-imported-select')
    if (selector === 'button.font-preset-chip') return el.tagName === 'BUTTON' && el.classList.contains('font-preset-chip')
    if (selector === '[aria-checked=true]') return el.getAttribute('aria-checked') === 'true'
    if (selector.startsWith('.')) return el.classList.contains(selector.slice(1))
    if (selector.startsWith('#')) return el.id === selector.slice(1)
    if (selector.startsWith('[')) {
      const eq = selector.indexOf('=')
      if (eq < 0) return el.hasAttribute(selector.slice(1, -1))
      const name = selector.slice(1, eq)
      const val = selector.slice(eq + 1, -1).replace(/^['"]|['"]$/g, '')
      return el.getAttribute(name) === val
    }
    return el.tagName === selector.toUpperCase()
  }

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
      this._innerHTML = ''
      this.value = ''
      this.returnValue = ''
      this.offsetWidth = 220
      this.offsetHeight = 160
      this._rect = { left: 1020, top: 300, right: 1240, bottom: 330, width: 220, height: 30 }
      this.style = {
        _props: new Map(),
        setProperty(name, val) { this._props.set(name, String(val)) },
        getPropertyValue(name) { return this._props.get(name) ?? '' },
        removeProperty(name) { this._props.delete(name) },
      }
      this.classList = {
        contains: (name) => this.className.split(/\s+/).filter(Boolean).includes(name),
        toggle: (name, force) => {
          const list = new Set(this.className.split(/\s+/).filter(Boolean))
          const next = force === undefined ? !list.has(name) : Boolean(force)
          if (next) list.add(name)
          else list.delete(name)
          this.className = [...list].join(' ')
          return next
        },
      }
    }

    get innerHTML() { return this._innerHTML }
    set innerHTML(val) {
      this._innerHTML = String(val)
      this.children = []
    }

    get firstChild() { return this.children[0] ?? null }

    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') {
          this.textContent += node
          continue
        }
        if (!node) continue
        if (node.parentNode) node.remove()
        node.parentNode = this
        this.children.push(node)
      }
    }

    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null
      this.children = []
      this.append(...nodes)
    }

    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }

    setAttribute(name, value) {
      const str = String(value)
      this.attributes.set(name, str)
      if (name === 'id') this.id = str
      if (name === 'hidden') this.hidden = true
    }

    getAttribute(name) {
      if (name === 'id' && this.id) return this.id
      return this.attributes.has(name) ? this.attributes.get(name) : null
    }

    hasAttribute(name) {
      return name === 'hidden' ? this.hidden : this.attributes.has(name)
    }

    removeAttribute(name) {
      this.attributes.delete(name)
      if (name === 'hidden') this.hidden = false
    }

    contains(node) {
      let cur = node
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }

    closest(selector) {
      let cur = this
      while (cur) {
        if (matchesSingle(cur, selector)) return cur
        cur = cur.parentNode
      }
      return null
    }

    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSingle(child, selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    }

    getBoundingClientRect() { return { ...this._rect } }

    focus() { activeElement = this }

    scrollIntoView() {}

    showModal() { this._open = true }

    close(value = '') {
      this._open = false
      this.returnValue = value
      this.dispatchEvent({ type: 'close', target: this })
    }

    click() {
      this.onclick?.({ target: this, currentTarget: this })
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }

    dispatchEvent(event) {
      const evt = {
        type: event.type,
        key: event.key,
        target: event.target ?? this,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true },
        stopPropagation() { this.propagationStopped = true },
      }
      let cur = this
      while (cur && !evt.propagationStopped) {
        evt.currentTarget = cur
        const prop = cur[`on${evt.type}`]
        if (typeof prop === 'function') prop.call(cur, evt)
        const set = cur.listeners.get(evt.type)
        if (set) for (const fn of [...set]) fn.call(cur, evt)
        cur = cur.parentNode
      }
      return evt
    }
  }

  const root = new FakeElement('html')
  const head = new FakeElement('head')
  const body = new FakeElement('body')
  root.append(head, body)

  const doc = {
    documentElement: root,
    head,
    body,
    get activeElement() { return activeElement },
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    getElementById: (id) => root.querySelector(`#${id}`),
    querySelector: (selector) => root.querySelector(selector),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
    firePointerDown(target) {
      for (const fn of [...(docListeners.get('pointerdown') ?? [])]) fn({ target })
    },
    fireScroll(target) {
      for (const fn of [...(docListeners.get('scroll') ?? [])]) fn({ target })
    },
  }

  const win = {
    innerWidth: width,
    innerHeight: height,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
    fireResize() {
      for (const fn of [...(winListeners.get('resize') ?? [])]) fn({})
    },
  }

  return { FakeElement, doc, win, docListeners, winListeners }
}

function withDom(opts, fn) {
  const env = createDom(opts)
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLDialogElement: globalThis.HTMLDialogElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
  }
  globalThis.window = env.win
  globalThis.document = env.doc
  globalThis.Element = env.FakeElement
  globalThis.HTMLDialogElement = { prototype: { closedBy: '' } }
  globalThis.requestAnimationFrame = (cb) => cb()
  globalThis.innerWidth = env.win.innerWidth
  globalThis.innerHeight = env.win.innerHeight

  const restore = () => {
    closeMenu()
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete globalThis[key]
      else globalThis[key] = val
    }
  }
  try {
    const result = fn(env)
    return result?.finally ? result.finally(restore) : (restore(), result)
  } catch (error) {
    restore()
    throw error
  }
}

async function setupMainMenu(env, { onOpenAbout, onOpenRecent, onClearRecent, fonts } = {}) {
  const menuButton = env.doc.createElement('button')
  menuButton.id = 'menu'
  menuButton._rect = { left: 40, top: 9, right: 70, bottom: 39, width: 30, height: 30 }
  env.doc.body.append(menuButton)

  const workspace = createWorkspace()
  workspace.addBlank()
  const preferences = await loadPreferences({
    platform: { load: async () => null, store: async () => {} },
    onError: assert.fail,
  })
  const commands = createCommands({ workspace, files: {}, preferences, openSearch: () => {} })
  createMainMenu({ commands, preferences, fonts, onOpenRecent, onClearRecent, onOpenAbout })
  return { menuButton, preferences }
}

/** 按按钮文案定位主菜单中的指定二级入口与其对应浮层面板。 */
function findSubmenu(menu, label) {
  const sub = menu.querySelectorAll('.menu-submenu').find((node) => {
    const trigger = node.querySelector('.menu-submenu-trigger')
    return trigger?.querySelector('span')?.textContent === label
  })
  return {
    trigger: sub?.querySelector('.menu-submenu-trigger') ?? null,
    panel: sub?.querySelector('.submenu-panel') ?? null,
  }
}

test('主菜单收起“显示”二级面板与“关于…”入口：无原生 select，层层展开不关闭父菜单并实时切换主题', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const aboutCalls = []
    const { menuButton, preferences } = await setupMainMenu(env, {
      onOpenAbout: () => aboutCalls.push('about'),
    })

    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    assert.ok(menu, '主菜单应打开')
    assert.equal(menu.style.left, '40px', '左上角菜单按钮应左对齐展开主菜单')
    assert.equal(menu.style.right, 'auto')
    assert.equal(menu.querySelectorAll('select').length, 0, '绝不使用原生 <select>')

    // 顶层菜单精简：仅保留单一“关于…”入口，不含旧版底部更新三项
    const itemLabels = menu.querySelectorAll('.menu-item').map((btn) => btn.querySelector('span')?.textContent)
    assert.ok(itemLabels.includes('显示'), '主菜单应包含“显示”二级入口')
    assert.ok(itemLabels.includes('关于…'), '主菜单底部应包含“关于…”入口')
    assert.equal(itemLabels.includes('更新内容…'), false, '更新内容应已收归关于窗口')
    assert.equal(itemLabels.includes('检查更新…'), false, '检查更新应已收归关于窗口')
    assert.equal(itemLabels.includes('自动检查更新'), false, '自动检查更新应已收归关于窗口')

    const { trigger: displayTrigger, panel: displayPanel } = findSubmenu(menu, '显示')
    assert.ok(displayTrigger && displayPanel)
    assert.equal(displayTrigger.getAttribute('aria-haspopup'), 'menu')
    assert.equal(displayTrigger.getAttribute('aria-expanded'), 'false')
    assert.equal(displayPanel.hidden, true)

    // 点击“显示”顺着箭头在主菜单右侧展开二级浮层面板，不关闭主菜单
    menu._rect = { left: 40, top: 45, right: 260, bottom: 403, width: 220, height: 358 }
    displayTrigger._rect = { left: 45, top: 300, right: 255, bottom: 330, width: 210, height: 30 }
    env.doc.firePointerDown(displayTrigger)
    displayTrigger.click()
    assert.ok(env.doc.querySelector('.menu'), '展开显示面板不得关闭主菜单')
    assert.equal(displayTrigger.getAttribute('aria-expanded'), 'true')
    assert.equal(displayPanel.hidden, false)
    assert.equal(displayPanel.dataset.side, 'right')
    assert.equal(displayPanel.style.left, '266px')
    assert.deepEqual(
      displayPanel.querySelectorAll('.menu-row').map((r) => r.children[0].textContent),
      ['字体', '字号', '外观', '主题', '标签页'],
    )

    // 面板内点击主题下拉触发器（第 2 个自绘下拉）与“象牙白”选项：主菜单与显示面板均保持打开
    const trigger = displayPanel.querySelectorAll('.select-trigger')[1]
    const popup = displayPanel.querySelectorAll('.select-popup')[1]
    trigger._rect = { left: 860, top: 380, right: 980, bottom: 408, width: 120, height: 28 }
    assert.equal(trigger.getAttribute('aria-haspopup'), 'listbox')
    assert.equal(trigger.querySelector('.select-value').textContent, '稿纸')

    env.doc.firePointerDown(trigger)
    trigger.click()
    assert.ok(env.doc.querySelector('.menu'))
    assert.equal(displayPanel.hidden, false)
    assert.equal(popup.hidden, false)
    assert.equal(popup.dataset.placement, 'bottom')

    const options = popup.querySelectorAll('.select-option')
    assert.equal(options.length, 6)
    const ivory = options.find((opt) => opt.dataset.value === 'ivory')
    env.doc.firePointerDown(ivory)
    ivory.click()
    assert.equal(preferences.get('palette'), 'ivory')
    assert.ok(env.doc.querySelector('.menu'), '切换内置主题后主菜单应保持打开')
    assert.equal(displayPanel.hidden, false, '切换内置主题后显示面板应保持打开')
    assert.equal(popup.hidden, true)
    assert.equal(trigger.querySelector('.select-value').textContent, '象牙白')
    assert.equal(trigger.getAttribute('aria-label'), '主题：象牙白')
    assert.equal(ivory.getAttribute('aria-selected'), 'true')
    assert.equal(env.doc.activeElement, trigger)

    // 点击主菜单中的“关于…”会先收起显示面板并关闭主菜单，然后触发回调
    const aboutButton = menu.querySelectorAll('.menu-item').find((btn) => btn.querySelector('span')?.textContent === '关于…')
    env.doc.firePointerDown(aboutButton)
    assert.equal(displayPanel.hidden, true)
    aboutButton.click()
    assert.equal(aboutCalls.length, 1)
    assert.equal(env.doc.querySelector('.menu'), null)
  })
})

test('在“显示”面板内点击“自定义…”关闭所有菜单并打开自定义调色盘，已自定义时仍可再次打开', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const { menuButton, preferences } = await setupMainMenu(env)
    preferences.set('palette', 'custom')

    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const { trigger: displayTrigger, panel: displayPanel } = findSubmenu(menu, '显示')
    displayTrigger.click()

    const trigger = displayPanel.querySelectorAll('.select-trigger')[1]
    assert.equal(trigger.querySelector('.select-value').textContent, '自定义')

    trigger.click()
    const customOption = displayPanel.querySelectorAll('.select-popup')[1].querySelectorAll('.select-option').at(-1)
    assert.equal(customOption.dataset.value, 'custom')
    assert.equal(customOption.getAttribute('aria-selected'), 'true')

    env.doc.firePointerDown(customOption)
    customOption.click()

    assert.equal(env.doc.querySelector('.menu'), null, '点击自定义后应关闭主菜单')
    assert.equal(displayPanel.hidden, true, '显示面板应随主菜单关闭收起')
    const dialog = env.doc.querySelector('dialog.palette-dialog')
    assert.ok(dialog, '应打开自定义三色调色盘对话框')
    dialog.close('cancel')
  })
})

test('分层键盘无障碍：ArrowRight 进入显示面板，三级 Escape / ArrowLeft 逐层收起且不串扰', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const { menuButton, preferences } = await setupMainMenu(env)
    menuButton.click()

    const menu = env.doc.querySelector('.menu')
    const { trigger: displayTrigger, panel: displayPanel } = findSubmenu(menu, '显示')
    const selectTrigger = displayPanel.querySelectorAll('.select-trigger')[1]
    const popup = displayPanel.querySelectorAll('.select-popup')[1]
    const options = popup.querySelectorAll('.select-option')

    // 显示面板收起时，主菜单的 ArrowDown 跳过面板内隐藏按钮
    displayTrigger.focus()
    displayTrigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    assert.equal(displayPanel.contains(env.doc.activeElement), false, '收起时主菜单方向键不应进入显示面板')

    // 在“显示”项上按 ArrowRight 展开二级面板并聚焦首个按钮
    displayTrigger.focus()
    displayTrigger.dispatchEvent({ type: 'keydown', key: 'ArrowRight' })
    assert.equal(displayPanel.hidden, false)
    assert.equal(displayPanel.contains(env.doc.activeElement), true)

    // 在主题触发器上按 Enter 打开下拉框，验证 ArrowDown / End / Home / ArrowUp
    selectTrigger.focus()
    selectTrigger.dispatchEvent({ type: 'keydown', key: 'Enter' })
    assert.equal(popup.hidden, false)
    assert.equal(env.doc.activeElement, options[0])

    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    assert.equal(env.doc.activeElement, options[1])
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'End' })
    assert.equal(env.doc.activeElement, options[5])
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Home' })
    assert.equal(env.doc.activeElement, options[0])
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowUp' })
    assert.equal(env.doc.activeElement, options[5])

    // 第 1 次 Escape：只关闭主题下拉框，显示面板与主菜单保持打开
    const esc1 = env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Escape' })
    assert.equal(esc1.propagationStopped, true)
    assert.equal(popup.hidden, true)
    assert.equal(displayPanel.hidden, false)
    assert.equal(env.doc.activeElement, selectTrigger)
    assert.ok(env.doc.querySelector('.menu'))

    // 按 Space 重开下拉框，选择宣纸并按 Enter 确认
    selectTrigger.dispatchEvent({ type: 'keydown', key: ' ' })
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Enter' })
    assert.equal(preferences.get('palette'), 'rice')
    assert.equal(popup.hidden, true)
    assert.equal(displayPanel.hidden, false)

    // 第 2 次 Escape（或 ArrowLeft）：只关闭“显示”面板并归还焦点给“显示”按钮，主菜单保持打开
    const esc2 = env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Escape' })
    assert.equal(esc2.propagationStopped, true)
    assert.equal(displayPanel.hidden, true)
    assert.equal(env.doc.activeElement, displayTrigger)
    assert.ok(env.doc.querySelector('.menu'))

    // 再按 Enter 展开显示面板，验证 ArrowLeft 也能只关闭显示面板
    displayTrigger.dispatchEvent({ type: 'keydown', key: 'Enter' })
    assert.equal(displayPanel.hidden, false)
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' })
    assert.equal(displayPanel.hidden, true)
    assert.equal(env.doc.activeElement, displayTrigger)
    assert.ok(env.doc.querySelector('.menu'))

    // 第 3 次 Escape：关闭主菜单
    displayTrigger.dispatchEvent({ type: 'keydown', key: 'Escape' })
    assert.equal(env.doc.querySelector('.menu'), null)
  })
})

test('视口边界自适应与关闭级联清理：状态栏右对齐、右侧不足翻向左侧、下方不足向上翻转、关闭清空所有监听', async () => {
  await withDom({ width: 1280, height: 480 }, async (env) => {
    // 位于右半区的状态栏按钮仍应右对齐展开
    const statusButton = env.doc.createElement('button')
    statusButton.id = 'encoding'
    statusButton._rect = { left: 1180, top: 452, right: 1240, bottom: 476, width: 60, height: 24 }
    env.doc.body.append(statusButton)
    openMenu(statusButton, [{ label: 'UTF-8', run: () => {} }])
    const statusMenu = env.doc.querySelector('.menu')
    assert.equal(statusMenu.style.right, '40px')
    assert.equal(statusMenu.style.left, 'auto')
    closeMenu()

    const { menuButton } = await setupMainMenu(env)
    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const { trigger: displayTrigger, panel: displayPanel } = findSubmenu(menu, '显示')

    // 若主菜单靠近右边缘（右侧空间不足），显示面板自动翻到左侧
    menu._rect = { left: 1020, top: 42, right: 1240, bottom: 400, width: 220, height: 358 }
    displayTrigger._rect = { left: 1025, top: 300, right: 1235, bottom: 330, width: 210, height: 30 }
    displayTrigger.click()
    assert.equal(displayPanel.dataset.side, 'left')

    // 主题触发器贴近视口底部时，下拉列表自动向上翻转
    const trigger = displayPanel.querySelectorAll('.select-trigger')[1]
    const popup = displayPanel.querySelectorAll('.select-popup')[1]
    trigger._rect = { left: 320, top: 420, right: 480, bottom: 448, width: 160, height: 28 }
    popup.offsetHeight = 200
    trigger.click()
    assert.equal(popup.hidden, false)
    assert.equal(popup.dataset.placement, 'top')
    assert.equal(popup.style.top, '')
    assert.equal(popup.style.bottom, '64px')

    // 直接关闭主菜单时，级联收起显示面板与主题下拉框并清理全部全局监听
    closeMenu()
    assert.equal(displayPanel.hidden, true)
    assert.equal(popup.hidden, true)
    assert.equal(env.docListeners.get('pointerdown')?.size ?? 0, 0)
    assert.equal(env.docListeners.get('scroll')?.size ?? 0, 0)
    assert.equal(env.winListeners.get('resize')?.size ?? 0, 0)

    // 独立使用 select() 时支持 setValue 程序同步
    const standalone = select({
      label: '演示',
      value: 'a',
      options: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }],
      onChange: assert.fail,
    })
    standalone.setValue('b')
    assert.equal(standalone.querySelector('.select-value').textContent, '乙')

    // segmented.setValue 遇到未知 id 不抛错，reportError 对非 Error 抛值不显示 undefined
    const seg = segmented({ label: '示例', value: 'a', options: [{ id: 'a', label: '甲' }], onChange: () => {} })
    assert.doesNotThrow(() => seg.setValue('missing'))
    const prevErr = console.error
    console.error = () => {}
    try {
      reportError('纯字符串错误')
      assert.equal(env.doc.querySelector('.toast')?.textContent, '纯字符串错误')
    } finally {
      console.error = prevErr
    }
  })
})

test('显示面板内“字体”自绘下拉框：未下载字体显示“需下载”并关菜单触发确认、自定义字体打开选字窗口', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const selectedManaged = []
    const mockFonts = {
      isDownloaded: (id) => id === 'jetbrains-mono',
      selectDefault: () => {},
      selectManagedFont: async (id) => { selectedManaged.push(id); return true },
      getImportedFonts: () => [],
      listSystemFonts: async () => ['Cascadia Mono', 'Microsoft YaHei UI'],
    }
    const { menuButton, preferences } = await setupMainMenu(env, { fonts: mockFonts })
    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const { trigger: displayTrigger, panel: displayPanel } = findSubmenu(menu, '显示')
    displayTrigger.click()

    const fontTrigger = displayPanel.querySelectorAll('.select-trigger')[0]
    const fontPopup = displayPanel.querySelectorAll('.select-popup')[0]
    assert.equal(fontTrigger.querySelector('.select-value').textContent, '默认字体')

    fontTrigger.click()
    const opts = fontPopup.querySelectorAll('.select-option')
    assert.equal(opts.length, 6, '默认字体 + 4 个精选开源字体 + 自定义字体…')

    const wenkai = opts.find((o) => o.dataset.value === 'lxgw-wenkai-mono')
    const jb = opts.find((o) => o.dataset.value === 'jetbrains-mono')
    assert.equal(wenkai.querySelector('.select-option-hint')?.textContent, '需下载')
    assert.equal(jb.querySelector('.select-option-hint'), null)

    // 点击未下载字体：先收起菜单再调用 selectManagedFont 弹出下载确认框
    wenkai.click()
    assert.equal(env.doc.querySelector('.menu'), null)
    assert.deepEqual(selectedManaged, ['lxgw-wenkai-mono'])

    // 当偏好已配置中英双槽搭配时，触发器直接显示“英文字体 + 中文字体”
    preferences.set('font', {
      cjk: { source: 'managed', id: 'lxgw-wenkai-mono', family: 'LXGW WenKai Mono', label: '霞鹜文楷等宽' },
      latin: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
    })
    menuButton.click()
    const { trigger: displayTrigger2, panel: panel2 } = findSubmenu(env.doc.querySelector('.menu'), '显示')
    displayTrigger2.click()
    assert.equal(panel2.querySelectorAll('.select-trigger')[0].querySelector('.select-value').textContent, 'JetBrains Mono + 霞鹜文楷等宽')

    // 点击“自定义字体…”：关闭菜单并打开双槽自定义字体弹窗
    panel2.querySelectorAll('.select-trigger')[0].click()
    const customFontOpt = panel2.querySelectorAll('.select-popup')[0].querySelectorAll('.select-option').at(-1)
    customFontOpt.click()
    assert.equal(env.doc.querySelector('.menu'), null)
    const fontDialog = env.doc.querySelector('dialog.font-dialog')
    assert.ok(fontDialog, '应打开自定义字体对话框')
    fontDialog.close('cancel')
  })
})

test('主菜单“最近打开”二级面板、新增命令项及右键坐标上下文菜单边界自适应', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const openedRecent = []
    let cleared = 0
    const { menuButton, preferences } = await setupMainMenu(env, {
      onOpenRecent: (p) => openedRecent.push(p),
      onClearRecent: () => { cleared++ },
    })

    // 1. 空列表显示“暂无最近打开的文件”且清空按钮禁用
    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const labels = menu.querySelectorAll('.menu-item').map((btn) => btn.querySelector('span')?.textContent)
    assert.ok(labels.includes('最近打开'))
    assert.ok(labels.includes('恢复关闭的标签页'))
    assert.ok(labels.includes('打印…'))
    assert.ok(labels.includes('跳转到行…'))
    assert.ok(labels.includes('自动补全括号'))
    const autoPairBtn = menu.querySelectorAll('.menu-item').find((btn) => btn.querySelector('span')?.textContent === '自动补全括号')
    assert.equal(autoPairBtn.getAttribute('aria-checked'), 'true')
    assert.ok(labels.includes('恢复上次会话'))
    const restoreBtn = menu.querySelectorAll('.menu-item').find((btn) => btn.querySelector('span')?.textContent === '恢复上次会话')
    assert.equal(restoreBtn.getAttribute('aria-checked'), 'true')

    const { trigger: recentTrigger, panel: recentPanel } = findSubmenu(menu, '最近打开')
    recentTrigger.click()
    assert.equal(recentPanel.hidden, false)
    assert.equal(recentPanel.querySelector('.menu-empty')?.textContent, '暂无最近打开的文件')
    assert.equal(recentPanel.querySelectorAll('.menu-item').at(-1).disabled, true)
    closeMenu()

    // 2. 有最近记录时展示文件名与目录，点击条目关菜单并触发打开，清空按钮可用
    preferences.set('recentFiles', ['D:\\docs\\notes.md', 'C:\\tmp\\app.lua'])
    menuButton.click()
    const { trigger: rt2, panel: rp2 } = findSubmenu(env.doc.querySelector('.menu'), '最近打开')
    rt2.click()
    const items = rp2.querySelectorAll('.menu-item')
    assert.equal(items.length, 3, '2 条最近文件 + 1 个清空按钮')
    assert.equal(items[0].querySelector('.recent-name')?.textContent, 'notes.md')
    assert.equal(items[0].querySelector('.recent-dir')?.textContent, 'D:\\docs')
    items[0].click()
    assert.deepEqual(openedRecent, ['D:\\docs\\notes.md'])
    assert.equal(env.doc.querySelector('.menu'), null)

    menuButton.click()
    const { trigger: rt3, panel: rp3 } = findSubmenu(env.doc.querySelector('.menu'), '最近打开')
    rt3.click()
    rp3.querySelectorAll('.menu-item').at(-1).click()
    assert.equal(cleared, 1)

    // 3. 右键坐标上下文菜单靠近右下角时自动向左上翻转并保持在视口内
    const anchor = env.doc.createElement('div')
    env.doc.body.append(anchor)
    openMenu(anchor, [{ label: '关闭标签页', run: () => {} }], { point: { x: 1260, y: 780 } })
    const ctxMenu = env.doc.querySelector('.menu')
    assert.ok(ctxMenu)
    assert.equal(ctxMenu.style.top, 'auto')
    assert.ok(Number.parseInt(ctxMenu.style.left, 10) < 1200)
    closeMenu()
  })
})
