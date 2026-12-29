import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CURRENT_VERSION } from '../src/core/changelog.js'
import { openAboutDialog } from '../src/views/about.js'

/** 构造轻量内存 DOM，支持关于对话框、SVG、开关状态与事件交互测试。 */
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
      this.autofocus = false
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
    }

    click() {
      this.dispatchEvent({ type: 'click', target: this })
    }

    getBoundingClientRect() {
      return { left: 100, top: 80, right: 560, bottom: 560, width: 460, height: 480 }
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
    createElementNS: (ns, tag) => new MockElement(tag, ns),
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

function makeMockPreferences(initial = true) {
  let autoCheckUpdates = initial
  return {
    get: (key) => (key === 'autoCheckUpdates' ? autoCheckUpdates : undefined),
    toggle: (key) => {
      if (key === 'autoCheckUpdates') autoCheckUpdates = !autoCheckUpdates
    },
  }
}

test('openAboutDialog 渲染完整品牌顶栏、信息行、外链按钮与自动更新开关', async () => {
  await withMockDom(async (doc) => {
    const preferences = makeMockPreferences(true)
    const openedLinks = []

    const promise = openAboutDialog({
      version: 'v0.3.0',
      preferences,
      canUpdate: true,
      openLink: (url) => openedLinks.push(url),
      onShowReleaseNotes: () => {},
      onCheckUpdate: () => {},
    })

    const dialog = doc.querySelector('dialog.about-dialog')
    assert.ok(dialog, '应挂载 dialog.about-dialog')
    assert.equal(dialog.open, true)
    assert.equal(dialog.getAttribute('closedby'), 'any')
    assert.equal(dialog.getAttribute('aria-labelledby'), 'about-dialog-title')
    assert.equal(dialog.getAttribute('role'), null)
    assert.equal(dialog.getAttribute('aria-modal'), null)

    // 品牌顶栏：图标、中英文标题、版本徽章与简介
    assert.ok(dialog.querySelector('svg.about-emblem-svg'))
    assert.equal(dialog.querySelector('h2').textContent, '稿纸')
    assert.equal(dialog.querySelector('span.about-brand-en').textContent, 'Foolscap')
    assert.equal(dialog.querySelector('span.about-version').textContent, 'v0.3.0')
    assert.equal(dialog.querySelector('p.about-desc').textContent, '面向 Windows 的简洁文本编辑器')

    // 信息行、作者署名、数据目录代码块与底栏版权
    const rows = dialog.querySelectorAll('div.about-info-row')
    assert.equal(rows.length, 4)
    assert.equal(rows[0].textContent, '作者git-yafaya')
    assert.equal(rows[3].textContent, '开源许可GPL-3.0 License')
    assert.equal(dialog.querySelector('code').textContent, '%AppData%\\Foolscap')
    assert.equal(dialog.querySelector('span.about-copyright').textContent, 'Copyright © 2026 git-yafaya')

    // 外部链接按钮
    const links = dialog.querySelectorAll('button.about-link')
    assert.equal(links.length, 2)
    assert.equal(links[0].textContent, 'GitHub 仓库')
    assert.equal(links[1].textContent, '问题反馈')
    links[0].click()
    links[1].click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(openedLinks, [
      'https://github.com/git-yafaya/foolscap',
      'https://github.com/git-yafaya/foolscap/issues',
    ])

    // 自动检查更新开关即时同步 preferences 与 aria-checked
    const toggle = dialog.querySelector('button.about-switch')
    assert.ok(toggle)
    assert.equal(toggle.getAttribute('role'), 'switch')
    assert.equal(toggle.getAttribute('aria-checked'), 'true')
    assert.equal(toggle.getAttribute('aria-labelledby'), 'about-auto-update-label')

    toggle.click()
    assert.equal(preferences.get('autoCheckUpdates'), false)
    assert.equal(toggle.getAttribute('aria-checked'), 'false')

    toggle.click()
    assert.equal(preferences.get('autoCheckUpdates'), true)
    assert.equal(toggle.getAttribute('aria-checked'), 'true')

    // 更新操作按钮齐全
    const updateButtons = dialog.querySelectorAll('button.about-action-btn').map((btn) => btn.textContent)
    assert.deepEqual(updateButtons, ['更新内容…', '检查更新'])

    // 重复调用不会挂载第二个实例
    assert.equal(await openAboutDialog({ version: '0.3.0' }), 'close')
    assert.equal(doc.querySelectorAll('dialog.about-dialog').length, 1)

    // 点击关闭按钮关闭并清理
    const closeBtn = dialog.querySelector('button.primary')
    assert.equal(closeBtn.textContent, '关闭')
    assert.equal(closeBtn.autofocus, true)
    closeBtn.click()

    assert.equal(await promise, 'close')
    assert.equal(dialog.returnValue, '')
    assert.equal(doc.querySelector('dialog.about-dialog'), null)
  })
})

test('openAboutDialog 点击“更新内容…”与“检查更新”时先关闭自身再触发回调，避免叠加遮罩', async () => {
  await withMockDom(async (doc) => {
    // 1. 更新内容…
    let releaseNotesSawOpenAbout = null
    const p1 = openAboutDialog({
      version: CURRENT_VERSION,
      preferences: makeMockPreferences(true),
      canUpdate: true,
      onShowReleaseNotes: () => {
        releaseNotesSawOpenAbout = Boolean(doc.querySelector('dialog.about-dialog'))
      },
    })
    const releaseBtn = doc.querySelectorAll('button.about-action-btn').find((b) => b.textContent === '更新内容…')
    assert.ok(releaseBtn)
    releaseBtn.click()
    assert.equal(await p1, 'release-notes')
    assert.equal(releaseNotesSawOpenAbout, false, '打开更新内容前关于框应已卸载')

    // 2. 检查更新
    let checkUpdateSawOpenAbout = null
    const p2 = openAboutDialog({
      version: CURRENT_VERSION,
      preferences: makeMockPreferences(false),
      canUpdate: true,
      onCheckUpdate: () => {
        checkUpdateSawOpenAbout = Boolean(doc.querySelector('dialog.about-dialog'))
      },
    })
    const checkBtn = doc.querySelectorAll('button.about-action-btn').find((b) => b.textContent === '检查更新')
    assert.ok(checkBtn)
    checkBtn.click()
    assert.equal(await p2, 'check-update')
    assert.equal(checkUpdateSawOpenAbout, false, '触发检查更新前关于框应已卸载')
  })
})

test('openAboutDialog 在浏览器预览（canUpdate=false）下隐藏桌面更新开关与检查按钮，并支持背景点击回退关闭', async () => {
  await withMockDom(async (doc) => {
    const p1 = openAboutDialog({
      preferences: makeMockPreferences(true),
      canUpdate: false,
      onShowReleaseNotes: () => {},
      onCheckUpdate: () => assert.fail('不可更新环境下不应渲染检查更新按钮'),
    })
    const d1 = doc.querySelector('dialog.about-dialog')
    assert.equal(d1.querySelector('span.about-version').textContent, `v${CURRENT_VERSION}`)
    assert.equal(d1.querySelector('button.about-switch'), null)
    assert.equal(d1.querySelector('div.about-links'), null)
    const btns = d1.querySelectorAll('button.about-action-btn').map((b) => b.textContent)
    assert.deepEqual(btns, ['更新内容…'])

    // 框内按下拖到框外抬起不关闭；框外按下且框外抬起才关闭
    d1.dispatchEvent({ type: 'pointerdown', clientX: 200, clientY: 200 })
    d1.dispatchEvent({ type: 'pointerup', clientX: 10, clientY: 10 })
    assert.equal(d1.open, true)
    d1.dispatchEvent({ type: 'pointerdown', clientX: 10, clientY: 10 })
    d1.dispatchEvent({ type: 'pointerup', clientX: 10, clientY: 10 })
    assert.equal(await p1, 'close')
    assert.equal(doc.querySelector('dialog.about-dialog'), null)

    // 无任何更新回调且 canUpdate=false 时隐藏整个更新卡片，且支持 Esc 空 returnValue 关闭
    const p2 = openAboutDialog({ canUpdate: false })
    const d2 = doc.querySelector('dialog.about-dialog')
    assert.equal(d2.querySelector('section.about-updates'), null)
    d2.close('')
    assert.equal(await p2, 'close')
    assert.equal(doc.querySelector('dialog.about-dialog'), null)
  })
})
