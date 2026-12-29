// 测试自绘主题下拉框与主菜单的交互、键盘无障碍、视口翻转和自定义调色盘入口。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCommands } from '../src/app/commands.js'
import { loadPreferences } from '../src/app/preferences.js'
import { createWorkspace } from '../src/core/workspace.js'
import { closeMenu } from '../src/ui/menu.js'
import { select } from '../src/ui/select.js'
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
      this.offsetWidth = 160
      this.offsetHeight = 180
      this._rect = { left: 1080, top: 320, right: 1240, bottom: 348, width: 160, height: 28 }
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
  const body = new FakeElement('body')
  root.append(body)

  const doc = {
    documentElement: root,
    body,
    get activeElement() { return activeElement },
    createElement: (tag) => new FakeElement(tag),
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

async function setupMainMenu(env, { onCheckUpdate, onShowReleaseNotes } = {}) {
  const menuButton = env.doc.createElement('button')
  menuButton.id = 'menu'
  menuButton._rect = { left: 1180, top: 6, right: 1210, bottom: 36, width: 30, height: 30 }
  env.doc.body.append(menuButton)

  const workspace = createWorkspace()
  workspace.addBlank()
  const preferences = await loadPreferences({
    platform: { load: async () => null, store: async () => {} },
    onError: assert.fail,
  })
  const commands = createCommands({ workspace, files: {}, preferences, openSearch: () => {} })
  createMainMenu({ commands, preferences, onCheckUpdate, onShowReleaseNotes })
  return { menuButton, preferences }
}

test('主菜单自绘主题下拉框：不渲染原生 select，点击触发器与选项不关闭父菜单并实时切换主题', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const releaseCalls = []
    const { menuButton, preferences } = await setupMainMenu(env, {
      onShowReleaseNotes: () => releaseCalls.push('notes'),
    })

    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    assert.ok(menu, '主菜单应打开')
    assert.equal(menu.querySelectorAll('select').length, 0, '绝不使用原生 <select>')

    // 更新内容入口始终存在，即使浏览器预览不提供自动更新
    const menuItems = menu.querySelectorAll('.menu-item')
    const notesButton = menuItems.find((btn) => btn.querySelector('span')?.textContent === '更新内容…')
    assert.ok(notesButton, '应包含更新内容入口')

    const trigger = menu.querySelector('.select-trigger')
    const popup = menu.querySelector('.select-popup')
    assert.ok(trigger && popup)
    assert.equal(trigger.getAttribute('aria-haspopup'), 'listbox')
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(trigger.querySelector('.select-value').textContent, '稿纸')
    assert.equal(popup.hidden, true)

    // 点击触发器前先派发 document pointerdown（模拟真实点击），父菜单不得关闭
    env.doc.firePointerDown(trigger)
    trigger.click()
    assert.ok(env.doc.querySelector('.menu'), '点击下拉触发器不得关闭父菜单')
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')
    assert.equal(popup.hidden, false)
    assert.equal(popup.dataset.placement, 'bottom')

    const options = popup.querySelectorAll('.select-option')
    assert.equal(options.length, 6, '应包含 5 个内置主题与 1 个自定义入口')
    assert.equal(options[0].getAttribute('aria-selected'), 'true')
    assert.ok(options[0].querySelector('.select-check').innerHTML.includes('<svg'))

    // 点击内置主题“象牙白”：父菜单保持打开、下拉收起、焦点回到触发器、偏好更新
    const ivory = options.find((opt) => opt.dataset.value === 'ivory')
    env.doc.firePointerDown(ivory)
    ivory.click()
    assert.equal(preferences.get('palette'), 'ivory')
    assert.ok(env.doc.querySelector('.menu'), '切换内置主题后主菜单应保持打开')
    assert.equal(popup.hidden, true)
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(trigger.querySelector('.select-value').textContent, '象牙白')
    assert.equal(trigger.getAttribute('aria-label'), '主题：象牙白')
    assert.equal(ivory.getAttribute('aria-selected'), 'true')
    assert.equal(options[0].getAttribute('aria-selected'), 'false')
    assert.equal(env.doc.activeElement, trigger)

    // 点击“更新内容…”关闭菜单并触发回调
    notesButton.click()
    assert.equal(releaseCalls.length, 1)
    assert.equal(env.doc.querySelector('.menu'), null)
  })
})

test('点击“自定义…”关闭下拉与主菜单并打开自定义调色盘，已处于自定义时仍可再次打开', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const { menuButton, preferences } = await setupMainMenu(env)
    preferences.set('palette', 'custom')

    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const trigger = menu.querySelector('.select-trigger')
    assert.equal(trigger.querySelector('.select-value').textContent, '自定义')

    trigger.click()
    const customOption = menu.querySelector('.select-popup').querySelectorAll('.select-option').at(-1)
    assert.equal(customOption.dataset.value, 'custom')
    assert.equal(customOption.getAttribute('aria-selected'), 'true')

    env.doc.firePointerDown(customOption)
    customOption.click()

    assert.equal(env.doc.querySelector('.menu'), null, '点击自定义后应关闭主菜单')
    const dialog = env.doc.querySelector('dialog.palette-dialog')
    assert.ok(dialog, '应打开自定义三色调色盘对话框')
    dialog.close('cancel')
  })
})

test('键盘无障碍：ArrowDown/ArrowUp/Home/End/Enter 导航，Escape 仅收起下拉框不关父菜单', async () => {
  await withDom({ width: 1280, height: 800 }, async (env) => {
    const { menuButton, preferences } = await setupMainMenu(env)
    menuButton.click()

    const menu = env.doc.querySelector('.menu')
    const trigger = menu.querySelector('.select-trigger')
    const popup = menu.querySelector('.select-popup')
    const options = popup.querySelectorAll('.select-option')

    // 收起状态下，主菜单的 ArrowDown 应跳过隐藏的下拉选项
    trigger.focus()
    const nextKey = trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    assert.equal(nextKey.defaultPrevented, true)
    assert.equal(popup.contains(env.doc.activeElement), false, '收起时主菜单方向键不应进入隐藏选项')

    // 在触发器上按 Enter 打开下拉框并聚焦当前选中项
    trigger.focus()
    trigger.dispatchEvent({ type: 'keydown', key: 'Enter' })
    assert.equal(popup.hidden, false)
    assert.equal(env.doc.activeElement, options[0])

    // ArrowDown -> 象牙白，End -> 自定义…，Home -> 稿纸，ArrowUp -> 循环回自定义…
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    assert.equal(env.doc.activeElement, options[1])
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'End' })
    assert.equal(env.doc.activeElement, options[5])
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Home' })
    assert.equal(env.doc.activeElement, options[0])
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowUp' })
    assert.equal(env.doc.activeElement, options[5])

    // Escape 只关闭下拉框并恢复焦点到触发器，父主菜单保持打开
    const escEvent = env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Escape' })
    assert.equal(escEvent.propagationStopped, true)
    assert.equal(popup.hidden, true)
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(env.doc.activeElement, trigger)
    assert.ok(env.doc.querySelector('.menu'), '第一次 Escape 不应关闭父菜单')

    // 再次按 Space 打开，ArrowDown 到宣纸并按 Enter 确认
    trigger.dispatchEvent({ type: 'keydown', key: ' ' })
    assert.equal(popup.hidden, false)
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    assert.equal(env.doc.activeElement, options[2])
    env.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Enter' })
    assert.equal(preferences.get('palette'), 'rice')
    assert.equal(popup.hidden, true)
    assert.equal(env.doc.activeElement, trigger)
    assert.ok(env.doc.querySelector('.menu'))

    // 下拉框收起后再次按 Escape，才关闭父主菜单
    trigger.dispatchEvent({ type: 'keydown', key: 'Escape' })
    assert.equal(env.doc.querySelector('.menu'), null)
  })
})

test('点击主菜单其他区域收起下拉框，且下方空间不足时自动向上翻转定位', async () => {
  await withDom({ width: 1280, height: 480 }, async (env) => {
    const { menuButton } = await setupMainMenu(env)
    menuButton.click()
    const menu = env.doc.querySelector('.menu')
    const trigger = menu.querySelector('.select-trigger')
    const popup = menu.querySelector('.select-popup')

    // 触发器贴近视口底部：下方仅剩 32px，上方有 410px -> 自动向上翻转
    trigger._rect = { left: 1080, top: 420, right: 1240, bottom: 448, width: 160, height: 28 }
    popup.offsetHeight = 200
    trigger.click()
    assert.equal(popup.hidden, false)
    assert.equal(popup.dataset.placement, 'top')
    assert.equal(popup.style.top, '')
    assert.equal(popup.style.bottom, '64px')

    // 点击主菜单内其它元素：只收起下拉框，主菜单不关
    const firstItem = menu.querySelector('.menu-item')
    env.doc.firePointerDown(firstItem)
    assert.equal(popup.hidden, true)
    assert.ok(env.doc.querySelector('.menu'))

    // 打开下拉框后直接关闭父菜单，应同步解绑全部全局监听
    trigger.click()
    assert.equal(popup.hidden, false)
    closeMenu()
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
  })
})
