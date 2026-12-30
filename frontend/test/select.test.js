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
    if (selector.includes('.') && !selector.startsWith('.')) {
      const [tag, ...classes] = selector.split('.')
      return el.tagName === tag.toUpperCase() && classes.every((c) => el.classList.contains(c))
    }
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
      if (name === 'role' && this.role) return this.role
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
        pointerType: event.pointerType,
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

async function setupMainMenu(env, { onOpenAbout, onOpenRecent, onClearRecent, fonts, files = {}, redPen } = {}) {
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
  const commands = createCommands({ workspace, files, preferences, openSearch: () => {}, redPen })
  createMainMenu({ commands, preferences, fonts, onOpenRecent, onClearRecent, onOpenAbout })
  return { menuButton, preferences }
}

/** 提取主菜单顶层列表的直接可见分组结构（菜单项文案、二级入口文案或分隔线）。 */
function topLevelLayout(menu) {
  const list = menu.querySelector('.menu-list')
  return list.children.map((node) => {
    if (node.tagName === 'HR') return 'separator'
    if (node.classList.contains('menu-submenu')) {
      return `${node.querySelector('.menu-submenu-trigger')?.querySelector('span')?.textContent} ›`
    }
    return node.querySelector('span')?.textContent ?? node.textContent
  })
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

    // 顶层菜单按 4 组精简为 14 项 + 3 条分隔线，彻底消除竖向滚动条
    assert.deepEqual(topLevelLayout(menu), [
      '新建',
      '打开…',
      '最近打开 ›',
      '保存',
      '另存为…',
      '打印…',
      'separator',
      '查找',
      '替换',
      '跳转到行…',
      '红笔 ›',
      'separator',
      '阅读模式',
      '显示 ›',
      '设置 ›',
      'separator',
      '关于…',
    ])
    const itemLabels = menu.querySelectorAll('.menu-item').map((btn) => btn.querySelector('span')?.textContent)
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
      ['字体', '字号', '外观', '主题', '标签页', '自动换行', '显示行号'],
    )

    // 在“显示”面板内直接切换“自动换行”与“显示行号”，面板与主菜单保持打开并同步 aria-checked
    const wrapToggle = displayPanel.querySelectorAll('.menu-toggle-row')[0]
    const lineNumToggle = displayPanel.querySelectorAll('.menu-toggle-row')[1]
    assert.equal(wrapToggle.getAttribute('role'), 'menuitemcheckbox')
    assert.equal(wrapToggle.getAttribute('aria-checked'), String(Boolean(preferences.get('wrap'))))
    assert.equal(lineNumToggle.getAttribute('aria-checked'), String(Boolean(preferences.get('lineNumbers'))))
    const prevWrap = preferences.get('wrap')
    const prevLineNum = preferences.get('lineNumbers')
    wrapToggle.click()
    lineNumToggle.click()
    assert.equal(preferences.get('wrap'), !prevWrap)
    assert.equal(preferences.get('lineNumbers'), !prevLineNum)
    assert.equal(wrapToggle.getAttribute('aria-checked'), String(!prevWrap))
    assert.equal(lineNumToggle.getAttribute('aria-checked'), String(!prevLineNum))
    assert.equal(displayPanel.hidden, false, '切换自动换行和行号后显示面板应保持打开')
    assert.ok(env.doc.querySelector('.menu'), '切换自动换行和行号后主菜单应保持打开')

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

test('主菜单“最近打开”二级面板（含恢复关闭标签页）及右键坐标上下文菜单边界自适应', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const openedRecent = []
    let cleared = 0
    let canReopen = false
    let reopenedCount = 0
    const { menuButton, preferences } = await setupMainMenu(env, {
      onOpenRecent: (p) => openedRecent.push(p),
      onClearRecent: () => { cleared++ },
      files: {
        canReopenClosed: () => canReopen,
        reopenClosed: () => { reopenedCount++ },
      },
    })

    // 1. 空列表且无可恢复标签时：“最近打开”父项仍可展开，顶部“恢复关闭的标签页”禁用，显示空状态且清空按钮禁用
    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const { trigger: recentTrigger, panel: recentPanel } = findSubmenu(menu, '最近打开')
    assert.equal(recentTrigger.disabled, false, '最近打开父项绝不可禁用')
    recentTrigger.click()
    assert.equal(recentPanel.hidden, false)
    const emptyItems = recentPanel.querySelectorAll('.menu-item')
    assert.equal(emptyItems.length, 2, '恢复关闭的标签页 + 清空最近打开记录')
    assert.equal(emptyItems[0].querySelector('span')?.textContent, '恢复关闭的标签页')
    assert.equal(emptyItems[0].querySelector('kbd')?.textContent, 'Ctrl+Shift+T')
    assert.equal(emptyItems[0].disabled, true)
    emptyItems[0].click()
    assert.equal(reopenedCount, 0)
    assert.equal(recentPanel.querySelector('.menu-empty')?.textContent, '暂无最近打开的文件')
    assert.equal(emptyItems.at(-1).disabled, true)
    closeMenu()

    // 1b. 最近列表为空但有可恢复标签页时：仍可通过“最近打开 ›”点击“恢复关闭的标签页”
    canReopen = true
    menuButton.click()
    const { trigger: rtEmpty, panel: rpEmpty } = findSubmenu(env.doc.querySelector('.menu'), '最近打开')
    assert.equal(rtEmpty.disabled, false)
    rtEmpty.click()
    const reopenBtn = rpEmpty.querySelectorAll('.menu-item')[0]
    assert.equal(reopenBtn.disabled, false)
    reopenBtn.click()
    assert.equal(reopenedCount, 1)
    assert.equal(env.doc.querySelector('.menu'), null)

    // 2. 有最近记录时：顶部为“恢复关闭的标签页”，其下展示文件名与目录，点击条目关菜单并触发打开，清空按钮可用
    preferences.set('recentFiles', ['D:\\docs\\notes.md', 'C:\\tmp\\app.lua'])
    menuButton.click()
    const { trigger: rt2, panel: rp2 } = findSubmenu(env.doc.querySelector('.menu'), '最近打开')
    rt2.click()
    const items = rp2.querySelectorAll('.menu-item')
    assert.equal(items.length, 4, '恢复关闭的标签页 + 2 条最近文件 + 1 个清空按钮')
    assert.equal(items[0].querySelector('span')?.textContent, '恢复关闭的标签页')
    assert.equal(items[1].querySelector('.recent-name')?.textContent, 'notes.md')
    assert.equal(items[1].querySelector('.recent-dir')?.textContent, 'D:\\docs')
    items[1].click()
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

test('主菜单“红笔 ›”“设置 ›”二级浮层、兄弟子菜单互斥关闭与动态快捷键提示', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const redPenCalls = []
    const { menuButton, preferences } = await setupMainMenu(env, {
      redPen: {
        mark: () => redPenCalls.push('mark'),
        note: () => redPenCalls.push('note'),
        list: () => redPenCalls.push('list'),
      },
      onOpenAbout: () => {},
    })
    // 为红笔列表、自动换行与快捷键入口绑定自定义快捷键，验证二级菜单动态显示 <kbd>
    preferences.set('keybindings', { redPenList: 'alt+l', wrap: 'alt+z', shortcuts: 'ctrl+,' })

    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const recentSub = findSubmenu(menu, '最近打开')
    const redPenSub = findSubmenu(menu, '红笔')
    const displaySub = findSubmenu(menu, '显示')
    const settingsSub = findSubmenu(menu, '设置')

    // 1. 兄弟二级子菜单互斥：展开一个时自动收起先前已展开的兄弟子菜单
    recentSub.trigger.click()
    assert.equal(recentSub.panel.hidden, false)
    redPenSub.trigger.click()
    assert.equal(recentSub.panel.hidden, true, '打开“红笔 ›”应关闭兄弟“最近打开 ›”')
    assert.equal(recentSub.trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(redPenSub.panel.hidden, false)

    // 2. “红笔 ›”三项与动态快捷键提示
    const redPenItems = redPenSub.panel.querySelectorAll('.menu-item')
    assert.deepEqual(
      redPenItems.map((b) => b.querySelector('span')?.textContent),
      ['红笔划线', '红笔更改 / 备注…', '红笔标注列表…'],
    )
    assert.equal(redPenItems[0].querySelector('kbd')?.textContent, 'Ctrl+R')
    assert.equal(redPenItems[1].querySelector('kbd')?.textContent, 'Ctrl+Shift+R')
    assert.equal(redPenItems[2].querySelector('kbd')?.textContent, 'Alt+L')

    // 切换到“显示 ›”应关闭“红笔 ›”，且“自动换行”显示自定义快捷键提示
    displaySub.trigger.click()
    assert.equal(redPenSub.panel.hidden, true)
    assert.equal(displaySub.panel.hidden, false)
    assert.equal(displaySub.panel.querySelectorAll('.menu-toggle-row')[0].querySelector('kbd')?.textContent, 'Alt+Z')

    // 切换到“设置 ›”应关闭“显示 ›”
    settingsSub.trigger.click()
    assert.equal(displaySub.panel.hidden, true)
    assert.equal(settingsSub.panel.hidden, false)

    // 3. “设置 ›”包含自动补全括号、恢复上次会话与快捷键…，支持键盘导航与切换
    const settingItems = settingsSub.panel.querySelectorAll('.menu-item')
    assert.deepEqual(
      settingItems.map((b) => b.querySelector('span')?.textContent),
      ['自动补全括号', '恢复上次会话', '快捷键…'],
    )
    assert.equal(settingItems[0].getAttribute('role'), 'menuitemcheckbox')
    assert.equal(settingItems[0].getAttribute('aria-checked'), 'true')
    assert.equal(settingItems[1].getAttribute('role'), 'menuitemcheckbox')
    assert.equal(settingItems[1].getAttribute('aria-checked'), 'true')
    assert.equal(settingItems[2].querySelector('kbd')?.textContent, 'Ctrl+,', '快捷键… 已绑定自定义快捷键时应显示 <kbd>')

    // 键盘 Home / End / ArrowLeft 归还焦点
    settingItems[0].focus()
    settingItems[0].dispatchEvent({ type: 'keydown', key: 'End' })
    assert.equal(env.doc.activeElement, settingItems[2])
    settingItems[2].dispatchEvent({ type: 'keydown', key: 'Home' })
    assert.equal(env.doc.activeElement, settingItems[0])
    settingItems[0].dispatchEvent({ type: 'keydown', key: 'ArrowLeft' })
    assert.equal(settingsSub.panel.hidden, true)
    assert.equal(env.doc.activeElement, settingsSub.trigger)

    // 点击“自动补全括号”与“恢复上次会话”更新偏好
    settingsSub.trigger.click()
    settingItems[0].click()
    assert.equal(preferences.get('autoPair'), false)
    assert.equal(env.doc.querySelector('.menu'), null)

    menuButton.click()
    const settings2 = findSubmenu(env.doc.querySelector('.menu'), '设置')
    settings2.trigger.click()
    const settingItems2 = settings2.panel.querySelectorAll('.menu-item')
    assert.equal(settingItems2[0].getAttribute('aria-checked'), 'false')
    settingItems2[1].click()
    assert.equal(preferences.get('restoreSession'), false)

    // 点击“快捷键…”打开快捷键设置弹窗
    menuButton.click()
    const settings3 = findSubmenu(env.doc.querySelector('.menu'), '设置')
    settings3.trigger.click()
    settings3.panel.querySelectorAll('.menu-item')[2].click()
    assert.equal(env.doc.querySelector('.menu'), null)
    const shortcutsDialog = env.doc.querySelector('dialog.shortcuts-dialog')
    assert.ok(shortcutsDialog, '应打开快捷键设置对话框')
    shortcutsDialog.close('cancel')

    // 点击“红笔 ›”三项触发对应命令回调
    for (let i = 0; i < 3; i++) {
      menuButton.click()
      const rp = findSubmenu(env.doc.querySelector('.menu'), '红笔')
      rp.trigger.click()
      rp.panel.querySelectorAll('.menu-item')[i].click()
    }
    assert.deepEqual(redPenCalls, ['mark', 'note', 'list'])

    // 4. 悬停防误触：短暂划过 (<120ms) 不展开，停留 >=120ms 展开并关闭兄弟子菜单
    menuButton.click()
    const menuHover = env.doc.querySelector('.menu')
    const rpHover = findSubmenu(menuHover, '红笔')
    const setHover = findSubmenu(menuHover, '设置')
    rpHover.trigger.onpointerenter({ pointerType: 'mouse' })
    rpHover.trigger.onpointerleave()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(rpHover.panel.hidden, true, '短暂划过子菜单入口不应意外展开')

    rpHover.trigger.onpointerenter({ pointerType: 'mouse' })
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(rpHover.panel.hidden, false, '悬停停留应平滑展开子菜单')

    setHover.trigger.onpointerenter({ pointerType: 'mouse' })
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(rpHover.panel.hidden, true, '悬停切换兄弟子菜单应收起原面板')
    assert.equal(setHover.panel.hidden, false)
    closeMenu()
  })
})

test('二级子菜单悬停普通项平滑收起、对角移入面板防闪关、悬停后防误关与矮窗口 maxHeight 裁切', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const { menuButton, preferences } = await setupMainMenu(env, { onOpenAbout: () => {} })
    // 解除 shortcuts 绑定后，“设置 › 快捷键…” 不应渲染空 <kbd>
    preferences.set('keybindings', { shortcuts: '' })

    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const rp = findSubmenu(menu, '红笔')
    const settings = findSubmenu(menu, '设置')
    const saveItem = [...menu.querySelectorAll('.menu-item')].find(
      (b) => !b.closest('.menu-submenu') && b.querySelector('span')?.textContent === '保存',
    )
    assert.ok(saveItem)

    // 1. 悬停普通菜单项经宽限期 (~140ms) 收起已展开的二级子菜单
    rp.trigger.click()
    assert.equal(rp.panel.hidden, false)
    saveItem.dispatchEvent({ type: 'pointerover', pointerType: 'mouse' })
    assert.equal(rp.panel.hidden, false, '进入普通项瞬间仍在宽限期内，不应立即闪关')
    await new Promise((r) => setTimeout(r, 170))
    assert.equal(rp.panel.hidden, true, '停留在普通菜单项超过宽限期后应收起已展开子菜单')
    assert.equal(rp.trigger.getAttribute('aria-expanded'), 'false')

    // 2. 对角移动经过普通项后在宽限期内进入二级面板，取消收起计时器、不闪烁关闭
    rp.trigger.click()
    assert.equal(rp.panel.hidden, false)
    saveItem.dispatchEvent({ type: 'pointerover', pointerType: 'mouse' })
    await new Promise((r) => setTimeout(r, 50))
    rp.panel.onpointerenter({ pointerType: 'mouse' })
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(rp.panel.hidden, false, '斜向移入二级面板应立即取消收起计时器')

    // 3. 离开普通项回到当前已展开子菜单的触发项，同样取消收起计时器
    saveItem.dispatchEvent({ type: 'pointerover', pointerType: 'mouse' })
    await new Promise((r) => setTimeout(r, 50))
    rp.trigger.onpointerenter({ pointerType: 'mouse' })
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(rp.panel.hidden, false, '回到已展开子菜单触发项应保持展开')

    // 4. 触屏 pointerover 不触发悬停收起
    saveItem.dispatchEvent({ type: 'pointerover', pointerType: 'touch' })
    await new Promise((r) => setTimeout(r, 170))
    assert.equal(rp.panel.hidden, false)

    // 5. 悬停防误关守卫：刚由悬停展开 (<250ms) 立即点击触发项保持展开，再次点击或超过 250ms 后点击才收起
    closeMenu()
    menuButton.click()
    const menu2 = env.doc.querySelector('.menu')
    const settings2 = findSubmenu(menu2, '设置')
    assert.equal(settings2.panel.querySelectorAll('.menu-item')[2].querySelector('kbd'), null)

    settings2.trigger.onpointerenter({ pointerType: 'mouse' })
    await new Promise((r) => setTimeout(r, 145))
    assert.equal(settings2.panel.hidden, false, '悬停展开设置子菜单')
    settings2.trigger.click()
    assert.equal(settings2.panel.hidden, false, '悬停展开后 250ms 内点击触发项应保持展开，避免误关')
    settings2.trigger.click()
    assert.equal(settings2.panel.hidden, true, '确认展开后再次点击触发项应正常收起')

    settings2.trigger.onpointerenter({ pointerType: 'mouse' })
    await new Promise((r) => setTimeout(r, 145))
    assert.equal(settings2.panel.hidden, false)
    await new Promise((r) => setTimeout(r, 270))
    settings2.trigger.click()
    assert.equal(settings2.panel.hidden, true, '悬停展开超过 250ms 后点击触发项应正常收起')

    // 手动点击展开（非悬停）不受防误关延迟影响，立即再点即收起
    settings2.trigger.click()
    assert.equal(settings2.panel.hidden, false)
    settings2.trigger.click()
    assert.equal(settings2.panel.hidden, true)

    // 6. 关闭主菜单立即清理尚未触发的悬停展开/收起计时器，不会在菜单销毁后误展开
    settings2.trigger.onpointerenter({ pointerType: 'mouse' })
    closeMenu()
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(settings2.panel.hidden, true)
  })

  // 7. 矮窗口下二级面板设置 maxHeight 并贴合视口边距，配合 CSS overflow-y: auto 滚动不裁切底部
  await withDom({ width: 800, height: 360 }, async (env) => {
    const { menuButton } = await setupMainMenu(env, { onOpenAbout: () => {} })
    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const display = findSubmenu(menu, '显示')
    display.trigger._rect = { left: 10, top: 240, right: 230, bottom: 270, width: 220, height: 30 }
    display.panel.offsetHeight = 460
    display.trigger.click()
    assert.equal(display.panel.hidden, false)
    assert.equal(display.panel.style.maxHeight, '348px', '矮窗口应按视口高度减去上下边距设置 maxHeight')
    assert.equal(Number.parseInt(display.panel.style.top, 10), 6, '超高面板应贴合顶部边距避免溢出底部')
    closeMenu()
  })
})
