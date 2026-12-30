import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Text } from '@codemirror/state'
import { createAnnotations } from '../src/app/annotations.js'
import { createCommands } from '../src/app/commands.js'
import { createDrafts } from '../src/app/drafts.js'
import { createFiles } from '../src/app/files.js'
import { loadPreferences } from '../src/app/preferences.js'
import { isDirty, toDraft } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { createWorkspace } from '../src/core/workspace.js'
import * as platform from '../src/platform.js'
import { closeMenu } from '../src/ui/menu.js'
import { createMainMenu } from '../src/views/main-menu.js'
import { createTabs } from '../src/views/tabs.js'
import { protectOnExit } from '../src/views/window.js'

const makeFile = (name, text, path = `C:\\docs\\${name}`, modTime = 100) => ({
  name,
  path,
  bytes: encode(text, 'utf-8', '\n'),
  modTime,
})

function createDesktopMock({ diskFiles = [], orphanDrafts = [] } = {}) {
  const storage = new Map()
  const disk = new Map(diskFiles.map((file) => [file.path.toLowerCase(), file]))
  const spawnedPaths = []
  const spawnedDrafts = []
  const removedKeys = []
  const notices = []
  const events = []

  const platform = {
    canReadPaths: () => true,
    canSpawnWindow: () => true,
    load: async (key) => (storage.has(key) ? JSON.parse(storage.get(key)) : null),
    store: async (key, value) => {
      events.push(`store:${key}`)
      storage.set(key, JSON.stringify(value))
    },
    removeStore: async (key) => {
      removedKeys.push(key)
      storage.delete(key)
    },
    consumeOrphanDrafts: async () => orphanDrafts,
    readFiles: async (files) => files,
    readFileByPath: async (filePath) => disk.get(String(filePath).toLowerCase()) ?? null,
    readFilesByPaths: async (paths) => paths.map((p) => disk.get(String(p).toLowerCase())).filter(Boolean),
    statFiles: async (paths) => paths.map((p) => {
      const f = disk.get(String(p).toLowerCase())
      return { path: p, exists: Boolean(f), modTime: f?.modTime ?? 0, size: f?.bytes?.length ?? 0 }
    }),
    saveFile: async (req) => ({ name: req.name, path: req.path || `C:\\docs\\${req.name}`, modTime: 999, conflict: false }),
    spawnNewWindow: async (paths) => {
      events.push(`spawnNew:${paths.join(',')}`)
      spawnedPaths.push(paths)
      return true
    },
    spawnWindowWithDraft: async (req) => {
      events.push('spawnDraft')
      spawnedDrafts.push(req)
      return true
    },
  }

  return { storage, disk, spawnedPaths, spawnedDrafts, removedKeys, notices, events, platform }
}

test('createDrafts：主/独立窗口草稿键隔离、交接草稿恢复、崩溃孤儿接管与正常关闭清理', async () => {
  const fileA = makeFile('a.md', '# 原文 A')
  const fileB = makeFile('b.md', '# 崩溃遗留 B')
  const orphanPayload = JSON.stringify({
    docs: [
      { name: '未命名', path: null, encoding: 'utf-8', eol: '\r\n', language: 'Markdown', languagePinned: false, reading: false, text: '', dirty: false },
      { name: '未保存草稿', path: null, encoding: 'utf-8', eol: '\n', language: 'Lua', languagePinned: true, reading: false, text: 'print(42)', dirty: true },
      { name: 'b.md', path: fileB.path, encoding: 'utf-8', eol: '\n', language: 'Markdown', languagePinned: false, reading: true, text: '', dirty: false },
    ],
    active: 1,
  })

  // 1. 主窗口恢复 drafts + 接管崩溃孤儿草稿（跳过空草稿并提示数量）
  const primaryMock = createDesktopMock({ diskFiles: [fileA, fileB], orphanDrafts: [orphanPayload] })
  primaryMock.storage.set('drafts', JSON.stringify({
    docs: [{ name: 'a.md', path: fileA.path, encoding: 'utf-8', eol: '\n', language: 'Markdown', languagePinned: false, reading: false, text: '', dirty: false }],
    active: 0,
  }))
  const primaryWs = createWorkspace()
  const primaryDrafts = createDrafts({
    workspace: primaryWs,
    platform: primaryMock.platform,
    notify: (msg) => primaryMock.notices.push(msg),
    session: { isSecondary: false, sessionId: '', handoffDraft: '' },
  })
  await primaryDrafts.restore()
  assert.deepEqual(primaryWs.docs.map((d) => d.name), ['a.md', '未保存草稿', 'b.md'])
  assert.equal(primaryWs.active.name, 'a.md')
  assert.equal(primaryWs.docs[1].content.toString(), 'print(42)')
  assert.equal(isDirty(primaryWs.docs[1]), true)
  assert.equal(primaryWs.docs[2].reading, true)
  assert.ok(primaryMock.notices.some((msg) => msg.includes('2 份文档')))

  // 2. 独立窗口带 handoffDraft 启动：只恢复交接草稿，写入 drafts_<sessionId>，正常关闭 cleanup 删除该键
  const handoffDraft = JSON.stringify({
    name: 'dirty.md',
    path: fileA.path,
    modTime: 100,
    encoding: 'utf-8',
    eol: '\n',
    language: 'Markdown',
    languagePinned: true,
    reading: true,
    text: '# 拖出时未保存的编辑',
    dirty: true,
  })
  const secMock = createDesktopMock({ diskFiles: [fileA] })
  secMock.storage.set('drafts', JSON.stringify({ docs: [{ name: 'main-only.txt', text: '不应该被独立窗口读取', dirty: true }], active: 0 }))
  const secWs = createWorkspace()
  const secDrafts = createDrafts({
    workspace: secWs,
    platform: secMock.platform,
    notify: (msg) => secMock.notices.push(msg),
    session: { isSecondary: true, sessionId: 'abc123', handoffDraft },
  })
  assert.equal(secDrafts.storeKey, 'drafts_abc123')
  await secDrafts.restore()
  assert.deepEqual(secWs.docs.map((d) => d.name), ['dirty.md'])
  assert.equal(secWs.active.content.toString(), '# 拖出时未保存的编辑')
  assert.equal(isDirty(secWs.active), true)
  assert.equal(secWs.active.reading, true)
  await secDrafts.flush()
  assert.ok(secMock.storage.has('drafts_abc123'))
  await secDrafts.cleanup()
  assert.deepEqual(secMock.removedKeys, ['drafts_abc123'])
  assert.equal(secMock.storage.has('drafts_abc123'), false)

  // 3. 独立空白窗口（无 handoffDraft）不继承主窗口 drafts，只开 1 个空白文档
  const blankSecWs = createWorkspace()
  const blankSecDrafts = createDrafts({
    workspace: blankSecWs,
    platform: secMock.platform,
    notify: () => {},
    session: { isSecondary: true, sessionId: 'blank99', handoffDraft: '' },
  })
  await blankSecDrafts.restore()
  assert.deepEqual(blankSecWs.docs.map((d) => d.name), ['未命名'])
})

test('单标签一窗一档路由、标签拖出 detachTab 与多标签->单标签实时拆分', async () => {
  const fileA = makeFile('a.md', '# A')
  const fileB = makeFile('b.md', '# B')
  const fileC = makeFile('c.lua', 'print(1)')
  const mock = createDesktopMock({ diskFiles: [fileA, fileB, fileC] })
  const preferences = await loadPreferences({ platform: mock.platform, onError: assert.fail })
  const workspace = createWorkspace()
  const files = createFiles({
    workspace,
    platform: mock.platform,
    preferences,
    confirm: async () => 'discard',
    notify: (msg) => mock.notices.push(msg),
  })
  const commands = createCommands({ workspace, files, preferences, openSearch: () => {} })

  // 1. 多标签模式：打开 3 个文档 + 1 个空白页，拖出 c.lua 到指定坐标
  workspace.addBlank()
  files.openLoaded([fileA, fileB, fileC])
  workspace.addBlank()
  const docC = workspace.docs.find((d) => d.name === 'c.lua')
  workspace.update(docC, { content: Text.of(['print("unsaved")']) })

  assert.equal(await files.detachTab(docC, { screenX: 420, screenY: 260, hasPos: true }), true)
  assert.equal(mock.spawnedDrafts.length, 1)
  assert.equal(mock.spawnedDrafts[0].screenX, 420)
  assert.equal(mock.spawnedDrafts[0].screenY, 260)
  assert.equal(mock.spawnedDrafts[0].hasPos, true)
  const detachedDraft = JSON.parse(mock.spawnedDrafts[0].draftJson)
  assert.equal(detachedDraft.name, 'c.lua')
  assert.equal(detachedDraft.text, 'print("unsaved")')
  assert.equal(detachedDraft.dirty, true)
  assert.equal(workspace.docs.includes(docC), false, '拖出成功后从源窗口移除')
  assert.equal(files.canReopenClosed(), false, '拖出不算关闭，不压入 Ctrl+Shift+T 栈')

  // 2. 实时从多标签切为单标签：先落盘 preferences 再静默移除多余空白页、将其余非当前页拆入独立窗口
  mock.events.length = 0
  mock.spawnedDrafts.length = 0
  workspace.activate(workspace.docs.find((d) => d.name === 'a.md'))
  await files.setTabMode('single')
  assert.equal(preferences.get('tabMode'), 'single')
  assert.deepEqual(workspace.docs.map((d) => d.name), ['a.md'])
  assert.equal(mock.spawnedDrafts.length, 1, 'b.md 拆出独立窗口，未碰过的空白页静默移除')
  assert.equal(JSON.parse(mock.spawnedDrafts[0].draftJson).name, 'b.md')
  assert.equal(mock.events[0], 'store:preferences', '先持久化 tabMode=single 再拉起子窗口')

  // 3. 单标签模式下新建（Ctrl+N）与打开其他文件（openPaths / openRecent）均新开前景窗口，当前窗口保持不动
  await commands.new.run()
  assert.deepEqual(mock.spawnedPaths.at(-1), [])
  assert.deepEqual(workspace.docs.map((d) => d.name), ['a.md'])

  await files.openPaths([fileB.path, fileA.path])
  assert.deepEqual(mock.spawnedPaths.at(-1), [fileB.path], '同路径 a.md 不重开，b.md 在新窗口打开')
  assert.deepEqual(workspace.docs.map((d) => d.name), ['a.md'])

  assert.equal(await files.openRecent(fileC.path), true)
  assert.deepEqual(mock.spawnedPaths.at(-1), [fileC.path])

  // 4. 单标签模式下若当前为空白页：第 1 个文件在当前窗口打开，第 2 个起新开窗口
  mock.spawnedPaths.length = 0
  await files.close(workspace.active)
  assert.deepEqual(workspace.docs.map((d) => d.name), ['未命名'])
  await files.openPaths([fileA.path, fileB.path])
  assert.deepEqual(workspace.docs.map((d) => d.name), ['a.md'])
  assert.deepEqual(mock.spawnedPaths, [[fileB.path]])

  // 5. 仅剩 1 个标签时拒绝拖出；spawnWindowWithDraft 返回 false 时保留原标签不丢数据
  assert.equal(await files.detachTab(workspace.active), false)
})

test('独立窗口退出保护 protectOnExit：未保存文档询问取消/不保存/保存，干净或确认后清理临时草稿再关窗', async () => {
  let beforeCloseHandler = null
  let confirmedCloses = 0
  let cleanedUp = 0
  let promptChoice = 'cancel'
  let saveResult = true
  const prompts = []
  const workspace = createWorkspace()
  workspace.addBlank()
  workspace.update(workspace.active, { content: Text.of(['独立窗口未保存内容']) })

  protectOnExit({
    drafts: { flush: async () => {}, cleanup: async () => { cleanedUp++ }, atRisk: false },
    platform: {
      onBeforeClose: (cb) => { beforeCloseHandler = cb; return true },
      confirmClose: async () => { confirmedCloses++ },
    },
    confirm: async (dialog) => { prompts.push(dialog); return promptChoice },
    workspace,
    files: { save: async () => saveResult },
    isSecondary: true,
  })

  // 取消：不清理草稿也不关闭窗口
  promptChoice = 'cancel'
  await beforeCloseHandler()
  assert.equal(prompts.length, 1)
  assert.equal(cleanedUp, 0)
  assert.equal(confirmedCloses, 0)

  // 保存但用户取消保存框：中止关闭
  promptChoice = 'save'
  saveResult = false
  await beforeCloseHandler()
  assert.equal(cleanedUp, 0)
  assert.equal(confirmedCloses, 0)

  // 保存成功：清理临时草稿并关闭窗口
  saveResult = true
  await beforeCloseHandler()
  assert.equal(cleanedUp, 1)
  assert.equal(confirmedCloses, 1)

  // 选不保存：清理临时草稿并关闭窗口
  promptChoice = 'discard'
  await beforeCloseHandler()
  assert.equal(cleanedUp, 2)
  assert.equal(confirmedCloses, 2)
})

test('createTabs：拖出标题栏触发 detaching 与分离回调、右键“在新窗口中打开”及单标签完整文件名标题栏', async () => {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevEl = globalThis.Element
  const prevRaf = globalThis.requestAnimationFrame
  const prevW = globalThis.innerWidth
  const prevH = globalThis.innerHeight

  class FakeNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.id = ''
      this.className = ''
      this.textContent = ''
      this.innerHTML = ''
      this.title = ''
      this.hidden = false
      this.disabled = false
      this.children = []
      this.parentElement = null
      this.dataset = {}
      this.attrs = new Map()
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)) },
        getPropertyValue(k) { return this._props.get(k) ?? '' },
      }
      this._rect = { left: 0, top: 0, right: 120, bottom: 42, width: 120, height: 42 }
      this.offsetLeft = 0
      this.offsetWidth = 100
      this.offsetHeight = 36
      this.scrollWidth = 300
      this.clientWidth = 300
      this.scrollLeft = 0
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean))
          names.forEach((n) => set.add(n))
          this.className = [...set].join(' ')
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean))
          names.forEach((n) => set.delete(n))
          this.className = [...set].join(' ')
        },
        toggle: (name, force) => {
          const has = this.className.split(/\s+/).includes(name)
          const next = force === undefined ? !has : Boolean(force)
          if (next) this.classList.add(name)
          else this.classList.remove(name)
          return next
        },
        contains: (name) => this.className.split(/\s+/).includes(name),
      }
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    removeAttribute(k) { this.attrs.delete(k) }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') continue
        n.parentElement?.removeChild(n)
        n.parentElement = this
        this.children.push(n)
      }
    }
    insertBefore(node, ref) {
      node.parentElement?.removeChild(node)
      node.parentElement = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx < 0) this.children.push(node)
      else this.children.splice(idx, 0, node)
    }
    removeChild(node) {
      const i = this.children.indexOf(node)
      if (i >= 0) this.children.splice(i, 1)
      node.parentElement = null
    }
    remove() { this.parentElement?.removeChild(this) }
    contains(target) {
      if (target === this) return true
      return this.children.some((c) => c.contains?.(target))
    }
    matches(sel) {
      return sel.split(',').some((part) => {
        const s = part.trim()
        if (s.startsWith('.')) return this.classList.contains(s.slice(1))
        if (s.startsWith('#')) return this.id === s.slice(1)
        return this.tagName === s.toUpperCase()
      })
    }
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) if (cur.matches(sel)) return cur
      return null
    }
    querySelectorAll(sel) {
      const out = []
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
    getBoundingClientRect() { return this._rect }
    scrollIntoView() {}
    focus() {}
    addEventListener(type, fn) { (this._listeners ??= new Map()).set(type, [...(this._listeners.get(type) ?? []), fn]) }
    removeEventListener(type, fn) { if (this._listeners?.has(type)) this._listeners.set(type, this._listeners.get(type).filter((f) => f !== fn)) }
    dispatchEvent(event) { for (const fn of [...(this._listeners?.get(event.type) ?? [])]) fn(event) }
    click() { if (!this.disabled) this.onclick?.({ currentTarget: this, target: this }) }
  }

  const winListeners = new Map()
  const docListeners = new Map()
  const byIdMap = new Map()
  const body = new FakeNode('body')
  const titlebar = new FakeNode('header')
  titlebar.className = 'titlebar'
  titlebar._rect = { left: 0, top: 0, right: 1200, bottom: 42, width: 1200, height: 42 }
  const tabsBar = new FakeNode('nav')
  tabsBar.id = 'tabs'
  tabsBar.className = 'tabs'
  const indicator = new FakeNode('span')
  indicator.className = 'indicator'
  tabsBar.append(indicator)
  const newBtn = new FakeNode('button')
  newBtn.id = 'new'
  const docTitle = new FakeNode('div')
  docTitle.id = 'doc-title'
  docTitle.className = 'doc-title'
  docTitle.hidden = true
  const docTitleName = new FakeNode('span')
  docTitleName.className = 'doc-title-name'
  docTitle.append(docTitleName)
  titlebar.append(tabsBar, newBtn, docTitle)
  body.append(titlebar)
  for (const node of [tabsBar, newBtn, docTitle]) byIdMap.set(node.id, node)

  const doc = {
    body,
    title: '',
    activeElement: null,
    documentElement: { clientWidth: 1200, clientHeight: 800 },
    createElement: (tag) => new FakeNode(tag),
    getElementById: (id) => byIdMap.get(id) ?? null,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (type, fn) => { (docListeners.get(type) ?? docListeners.set(type, new Set()).get(type)).add(fn) },
    removeEventListener: (type, fn) => { docListeners.get(type)?.delete(fn) },
  }
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: (type, fn) => { (winListeners.get(type) ?? winListeners.set(type, new Set()).get(type)).add(fn) },
    removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn) },
  }
  const emitWin = (type, event) => { for (const fn of [...(winListeners.get(type) ?? [])]) fn(event) }

  globalThis.window = win
  globalThis.document = doc
  globalThis.Element = FakeNode
  globalThis.requestAnimationFrame = (cb) => cb()
  globalThis.innerWidth = 1200
  globalThis.innerHeight = 800

  try {
    const workspace = createWorkspace()
    const detached = []
    const copied = []
    const revealed = []
    let closeShortcutHint = 'Alt+W'
    const tabs = createTabs({
      workspace,
      onClose: () => {},
      onCopyPath: (p) => copied.push(p),
      onRevealInExplorer: (p) => revealed.push(p),
      canRevealInExplorer: () => true,
      onDetachTab: (d, pos) => detached.push({ name: d.name, pos }),
      canSpawnWindow: () => true,
      getShortcutHint: (id) => (id === 'close' ? closeShortcutHint : ''),
    })

    const doc1 = {
      ...toDraft({ name: '2026-超长文档名称-架构评审.md', path: 'D:\\work\\2026-超长文档名称-架构评审.md', encoding: 'utf-8', eol: '\n', language: 'Markdown', languagePinned: false, reading: false, content: Text.of(['a']), saved: { content: Text.of(['a']), encoding: 'utf-8', eol: '\n' } }),
      content: Text.of(['a']),
      saved: { content: Text.of(['a']), encoding: 'utf-8', eol: '\n' },
    }
    const doc2 = {
      ...doc1,
      name: 'second.lua',
      path: 'D:\\work\\second.lua',
    }
    workspace.add(doc1)
    workspace.add(doc2)
    workspace.activate(doc1)

    // 1. 拖拽标签垂向移出标题栏 > 36px 进入 detaching，移回标题栏取消，再次拖出松手触发 onDetachTab
    const tab2 = tabsBar.querySelectorAll('.tab')[1]
    tab2.onpointerdown({ button: 0, clientX: 150, clientY: 20, pointerId: 1, target: tab2 })
    emitWin('pointermove', { clientX: 150, clientY: 95, screenX: 500, screenY: 300 })
    assert.equal(tab2.classList.contains('detaching'), true)
    emitWin('pointermove', { clientX: 150, clientY: 25, screenX: 500, screenY: 230 })
    assert.equal(tab2.classList.contains('detaching'), false)
    emitWin('pointermove', { clientX: 150, clientY: 110, screenX: 600, screenY: 318 })
    assert.equal(tab2.classList.contains('detaching'), true)
    emitWin('pointerup', { type: 'pointerup', clientX: 150, clientY: 110, screenX: 600, screenY: 318 })
    assert.deepEqual(detached, [{ name: 'second.lua', pos: { screenX: 520, screenY: 300, hasPos: true } }])

    // 2. 标签右键菜单包含“在新窗口中打开”，且“关闭标签页”动态显示或省略自定义快捷键
    tab2.oncontextmenu({ preventDefault() {}, clientX: 140, clientY: 24 })
    const tabMenu = doc.querySelector('.menu')
    const tabMenuItems = tabMenu.querySelectorAll('.menu-item')
    const menuLabels = tabMenuItems.map((b) => b.querySelector('span')?.textContent)
    assert.ok(menuLabels.includes('在新窗口中打开'))
    assert.equal(tabMenuItems[0].querySelector('kbd')?.textContent, 'Alt+W')
    closeMenu()

    closeShortcutHint = ''
    tab2.oncontextmenu({ preventDefault() {}, clientX: 140, clientY: 24 })
    const unboundCloseItem = doc.querySelector('.menu').querySelectorAll('.menu-item')[0]
    assert.equal(unboundCloseItem.querySelector('kbd'), null, '解除关闭标签页快捷键后不应渲染 <kbd>')
    closeMenu()

    // 3. 单标签模式：隐藏 #tabs 与 #new，显示完整文件名 #doc-title 与脏圆点，右键支持复制路径与定位
    tabs.setTabMode('single')
    assert.equal(tabsBar.hidden, true)
    assert.equal(newBtn.hidden, true)
    assert.equal(docTitle.hidden, false)
    assert.equal(docTitleName.textContent, '2026-超长文档名称-架构评审.md')
    assert.equal(docTitle.title, 'D:\\work\\2026-超长文档名称-架构评审.md')
    assert.equal(docTitle.classList.contains('dirty'), false)

    workspace.update(doc1, { content: Text.of(['已修改']) })
    assert.equal(docTitle.classList.contains('dirty'), true)

    docTitle.oncontextmenu({ preventDefault() {}, clientX: 200, clientY: 20 })
    const titleMenu = doc.querySelector('.menu')
    const titleItems = titleMenu.querySelectorAll('.menu-item')
    assert.deepEqual(titleItems.map((b) => b.querySelector('span')?.textContent), ['复制文件路径', '在资源管理器中显示'])
    titleItems[0].click()
    assert.deepEqual(copied, ['D:\\work\\2026-超长文档名称-架构评审.md'])
    docTitle.oncontextmenu({ preventDefault() {}, clientX: 200, clientY: 20 })
    doc.querySelector('.menu').querySelectorAll('.menu-item')[1].click()
    assert.deepEqual(revealed, ['D:\\work\\2026-超长文档名称-架构评审.md'])

    // 4. 主菜单“显示 ›”中的“标签页”切换回调接通
    const menuBtn = new FakeNode('button')
    menuBtn.id = 'menu'
    byIdMap.set('menu', menuBtn)
    body.append(menuBtn)
    const prefs = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
    const modeCalls = []
    createMainMenu({
      commands: createCommands({ workspace, files: {}, preferences: prefs, openSearch: () => {} }),
      preferences: prefs,
      onChangeTabMode: (m) => modeCalls.push(m),
    })
    menuBtn.click()
    const displaySub = doc.querySelector('.menu').querySelectorAll('.menu-submenu').find((s) => s.querySelector('.menu-submenu-trigger')?.querySelector('span')?.textContent === '显示')
    displaySub.querySelector('.menu-submenu-trigger').click()
    const tabModeRow = displaySub.querySelector('.submenu-panel').querySelectorAll('.menu-row').find((r) => r.children[0].textContent === '标签页')
    const singleBtn = tabModeRow.querySelectorAll('button').find((b) => b.textContent === '单标签')
    singleBtn.click()
    assert.deepEqual(modeCalls, ['single'])
    closeMenu()
  } finally {
    closeMenu()
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.Element = prevEl
    globalThis.requestAnimationFrame = prevRaf
    globalThis.innerWidth = prevW
    globalThis.innerHeight = prevH
  }
})

test('恢复上次会话（restoreSession）开关：关闭时退出询问保存并清理 drafts，冷启动新建空白，更新重启一次性保活', async () => {
  const fileA = makeFile('work.md', '# 已保存正文')
  const mock = createDesktopMock({ diskFiles: [fileA] })
  const preferences = await loadPreferences({ platform: mock.platform, onError: assert.fail })
  assert.equal(preferences.get('restoreSession'), true)

  // 1. 默认开启时写入 drafts；实时切为关闭后立即清理 drafts 且不再写入
  const ws = createWorkspace()
  const drafts = createDrafts({ workspace: ws, platform: mock.platform, preferences, notify: () => {} })
  await drafts.restore()
  ws.update(ws.active, { content: Text.of(['临时内容']) })
  await drafts.flush()
  assert.ok(mock.storage.has('drafts'))

  await preferences.set('restoreSession', false)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(mock.storage.has('drafts'), false, '关闭恢复上次会话应立即清理旧 drafts')
  await drafts.flush()
  assert.equal(mock.storage.has('drafts'), false, '关闭状态下的普通 flush 不得重新写入 drafts')

  // 2. 主窗口关闭（protectOnExit）在 restoreSession=false 下与独立窗口一致：
  //    有脏文档询问 [不保存 / 取消 / 保存]，干净文档直接清理 drafts 并关闭
  let beforeCloseHandler = null
  let confirmedCloses = 0
  let promptChoice = 'cancel'
  let saveOk = true
  const prompts = []
  const exitWs = createWorkspace()
  const exitFiles = createFiles({
    workspace: exitWs,
    platform: mock.platform,
    preferences,
    confirm: async () => promptChoice,
    notify: () => {},
  })
  exitFiles.openLoaded([fileA])
  const exitDrafts = createDrafts({ workspace: exitWs, platform: mock.platform, preferences, notify: () => {} })

  protectOnExit({
    drafts: exitDrafts,
    platform: {
      onBeforeClose: (cb) => { beforeCloseHandler = cb; return true },
      confirmClose: async () => { confirmedCloses++ },
    },
    confirm: async (dialog) => { prompts.push(dialog); return promptChoice },
    workspace: exitWs,
    files: { save: async (doc) => (saveOk ? exitFiles.save(doc) : false) },
    preferences,
    isSecondary: false,
  })

  // 2a. 干净的已打开文件：不弹窗，清理 drafts 并直接关闭
  mock.storage.set('drafts', JSON.stringify({ docs: [{ name: 'stale.md', text: '旧', dirty: false }], active: 0 }))
  await beforeCloseHandler()
  assert.equal(prompts.length, 0)
  assert.equal(confirmedCloses, 1)
  assert.equal(mock.storage.has('drafts'), false)

  // 2b. 有未保存修改：点取消中止关闭；点保存但取消保存框中止；点不保存则清理 drafts 并关闭
  exitWs.update(exitWs.active, { content: Text.of(['未保存修改']) })
  promptChoice = 'cancel'
  await beforeCloseHandler()
  assert.equal(prompts.length, 1)
  assert.equal(confirmedCloses, 1)

  promptChoice = 'save'
  saveOk = false
  await beforeCloseHandler()
  assert.equal(confirmedCloses, 1)

  saveOk = true
  await beforeCloseHandler()
  assert.equal(confirmedCloses, 2)
  assert.equal(isDirty(exitWs.active), false)
  assert.equal(mock.storage.has('drafts'), false)

  exitWs.update(exitWs.active, { content: Text.of(['丢弃这次改动']) })
  promptChoice = 'discard'
  await beforeCloseHandler()
  assert.equal(confirmedCloses, 3)
  assert.equal(mock.storage.has('drafts'), false)

  // 3. 下次冷启动（restoreSession=false）：忽略并清除普通旧 drafts，始终打开干净空白页
  mock.storage.set('drafts', JSON.stringify({
    docs: [{ name: 'old.md', path: fileA.path, encoding: 'utf-8', eol: '\n', language: 'Markdown', languagePinned: false, reading: false, text: '', dirty: false }],
    active: 0,
  }))
  const coldWs = createWorkspace()
  const coldDrafts = createDrafts({ workspace: coldWs, platform: mock.platform, preferences, notify: () => {} })
  await coldDrafts.restore()
  assert.deepEqual(coldWs.docs.map((d) => d.name), ['未命名'])
  assert.equal(mock.storage.has('drafts'), false, '冷启动应顺带清除过期普通 drafts')

  // 4. 应用内更新前 flush({ forceOnce: true })：即使 restoreSession=false 也能跨重启恢复一次，并随即清除 drafts
  coldWs.update(coldWs.active, { content: Text.of(['更新重启不能丢的草稿']) })
  await coldDrafts.flush({ forceOnce: true })
  assert.equal(JSON.parse(mock.storage.get('drafts')).preserveOnce, true)

  const afterUpdateWs = createWorkspace()
  const afterUpdateDrafts = createDrafts({ workspace: afterUpdateWs, platform: mock.platform, preferences, notify: () => {} })
  await afterUpdateDrafts.restore()
  assert.equal(afterUpdateWs.active.content.toString(), '更新重启不能丢的草稿')
  assert.equal(isDirty(afterUpdateWs.active), true)
  assert.equal(mock.storage.has('drafts'), false, '一次性更新快照恢复完毕后立即清除')

  // 5. 即使 restoreSession=false，拖出标签的 handoffDraft 仍正常恢复
  const handoffWs = createWorkspace()
  const handoffDrafts = createDrafts({
    workspace: handoffWs,
    platform: mock.platform,
    preferences,
    notify: () => {},
    session: {
      isSecondary: true,
      sessionId: 'tearoff1',
      handoffDraft: JSON.stringify({ name: 'torn.md', path: null, encoding: 'utf-8', eol: '\n', language: 'Markdown', text: '拖出内容', dirty: true }),
    },
  })
  await handoffDrafts.restore()
  assert.equal(handoffWs.active.name, 'torn.md')
  assert.equal(handoffWs.active.content.toString(), '拖出内容')
})

test('#12 两阶段交接与孤儿草稿确认：落盘成功才 ack，落盘失败保留源文件不丢草稿', async () => {
  const fileA = makeFile('a.md', '# A')

  // 1. handoffDraft + handoffToken：先 flush 落盘 drafts_<sessionId>，成功后再调 ackHandoff
  {
    const steps = []
    const mock = createDesktopMock({ diskFiles: [fileA] })
    const baseStore = mock.platform.store
    mock.platform.store = async (key, value) => {
      steps.push(`store:${key}`)
      return baseStore(key, value)
    }
    mock.platform.ackHandoff = async (token) => { steps.push(`ackHandoff:${token}`) }

    const ws = createWorkspace()
    const drafts = createDrafts({
      workspace: ws,
      platform: mock.platform,
      notify: () => {},
      session: {
        isSecondary: true,
        sessionId: 'sec1',
        handoffToken: 'aabbccddeeff00112233445566778899',
        handoffDraft: JSON.stringify({ name: 'tear.md', path: null, text: '未保存拖出', dirty: true }),
      },
    })
    await drafts.restore()
    assert.deepEqual(steps, ['store:drafts_sec1', 'ackHandoff:aabbccddeeff00112233445566778899'])
  }

  // 2. handoff 落盘失败时绝不调用 ackHandoff
  {
    const acks = []
    const mock = createDesktopMock()
    mock.platform.store = async () => { throw new Error('磁盘写满') }
    mock.platform.ackHandoff = async (token) => acks.push(token)
    const ws = createWorkspace()
    const drafts = createDrafts({
      workspace: ws,
      platform: mock.platform,
      notify: () => {},
      session: {
        isSecondary: true,
        sessionId: 'sec2',
        handoffToken: 'aabbccddeeff00112233445566778899',
        handoffDraft: JSON.stringify({ name: 'tear.md', path: null, text: '重要草稿', dirty: true }),
      },
    })
    await drafts.restore()
    assert.deepEqual(acks, [], '落盘失败时必须保留 handoff 文件，不可调用 ackHandoff')
  }

  // 3. readOrphanDrafts：主窗口接管并 flush 成功后逐条 ackOrphanDraft；失败时不 ack
  {
    const steps = []
    const mock = createDesktopMock({ diskFiles: [fileA] })
    const baseStore = mock.platform.store
    mock.platform.store = async (key, value) => {
      steps.push(`store:${key}`)
      return baseStore(key, value)
    }
    mock.platform.readOrphanDrafts = async () => [
      { kind: 'draft', key: 'drafts_dead1', raw: JSON.stringify({ docs: [{ name: '孤儿.md', path: null, text: '急救内容', dirty: true }], active: 0 }) },
      { kind: 'handoff', key: '0123456789abcdef0123456789abcdef', raw: JSON.stringify({ name: '半途拖出.md', path: null, text: '半途内容', dirty: true }) },
    ]
    mock.platform.ackOrphanDraft = async (kind, key) => { steps.push(`ack:${kind}:${key}`) }

    const ws = createWorkspace()
    const drafts = createDrafts({ workspace: ws, platform: mock.platform, notify: () => {} })
    await drafts.restore()
    assert.deepEqual(ws.docs.map((d) => d.name), ['孤儿.md', '半途拖出.md'])
    assert.deepEqual(steps, [
      'store:drafts',
      'ack:draft:drafts_dead1',
      'ack:handoff:0123456789abcdef0123456789abcdef',
    ])

    // 写入失败时拒绝 ack
    const failedAcks = []
    mock.platform.store = async () => { throw new Error('权限不足') }
    mock.platform.ackOrphanDraft = async (kind, key) => failedAcks.push(`${kind}:${key}`)
    const ws2 = createWorkspace()
    await createDrafts({ workspace: ws2, platform: mock.platform, notify: () => {} }).restore()
    assert.deepEqual(failedAcks, [])
  }
})

test('#13 单标签外部打开文件前台激活策略 + #9.4 草稿光标/滚动/阅读页码持久与恢复', async () => {
  const fileA = makeFile('a.md', '# 第一章\n\n正文内容很长很长\n')
  const fileB = makeFile('b.md', '# 第二章\n')
  const mock = createDesktopMock({ diskFiles: [fileA, fileB] })
  let frontCalls = 0
  mock.platform.bringWindowToFront = async () => { frontCalls++ }

  const preferences = await loadPreferences({ platform: mock.platform, onError: assert.fail })
  await preferences.set('tabMode', 'single')
  const ws = createWorkspace()
  const files = createFiles({ workspace: ws, platform: mock.platform, preferences, confirm: async () => 'discard', notify: () => {} })

  // 1. #13 单标签模式且当前是唯一空白页：在当前窗口打开第 1 个文件并激活前台，第 2 个新开窗口
  ws.addBlank()
  await files.openPaths([fileA.path])
  assert.equal(ws.active.name, 'a.md')
  assert.equal(frontCalls, 1, '复用唯一空白页时应将当前窗口拉到前台')

  // 2. #13 单标签模式再次打开同文件：激活当前窗口前台
  await files.openPaths([fileA.path])
  assert.equal(frontCalls, 2)

  // 3. #13 单标签模式已有不同文件打开时：只拉起新窗口，不闪现当前窗口前台
  await files.openPaths([fileB.path])
  assert.equal(frontCalls, 2, '直接拉起新窗口时不得闪烁抢占原窗口前台')
  assert.deepEqual(mock.spawnedPaths.at(-1), [fileB.path])

  // 4. #9.4 光标、滚动位置与分页阅读页码在草稿保存与恢复中完整往返（含干净磁盘文件与脏草稿）
  const wsSave = createWorkspace()
  const filesSave = createFiles({ workspace: wsSave, platform: mock.platform, notify: () => {} })
  filesSave.openLoaded([fileA])
  wsSave.addBlank()
  wsSave.update(wsSave.active, { content: Text.of(['未保存长文内容']), reading: true })

  const viewStates = new Map([
    [wsSave.docs[0], { cursor: 14, scrollTop: 320, readerPage: 0 }],
    [wsSave.docs[1], { cursor: 5, scrollTop: 180, readerPage: 3 }],
  ])
  const drafts1 = createDrafts({
    workspace: wsSave,
    platform: mock.platform,
    notify: () => {},
    getViewState: (doc) => viewStates.get(doc),
  })
  await drafts1.flush()

  const restoredViews = []
  const wsRestore = createWorkspace()
  const drafts2 = createDrafts({
    workspace: wsRestore,
    platform: mock.platform,
    notify: () => {},
    applyViewState: (doc, state) => restoredViews.push({ name: doc.name, ...state }),
  })
  await drafts2.restore()

  assert.deepEqual(restoredViews, [
    { name: 'a.md', cursor: 14, scrollTop: 320, readerPage: 0 },
    { name: '未命名', cursor: 5, scrollTop: 180, readerPage: 3 },
  ])
})

test('#21 关闭“恢复上次会话”时，从独立窗口更新生成的 preserveOnce 孤儿草稿仅恢复一次且不打开普通孤儿', async () => {
  const mock = createDesktopMock()
  const acked = []
  const orphans = [
    {
      kind: 'draft',
      key: 'drafts_sec_update',
      raw: JSON.stringify({
        docs: [{ name: '独立窗口草稿.md', path: null, encoding: 'utf-8', eol: '\n', text: '更新前未保存', dirty: true }],
        active: 0,
        preserveOnce: true,
      }),
    },
    {
      kind: 'draft',
      key: 'drafts_sec_crash',
      raw: JSON.stringify({
        docs: [{ name: '普通孤儿.md', path: null, encoding: 'utf-8', eol: '\n', text: '不应打开', dirty: true }],
        active: 0,
      }),
    },
  ]
  mock.platform.readOrphanDrafts = async () => orphans.filter((item) => !acked.includes(item.key))
  mock.platform.ackOrphanDraft = async (kind, key) => { acked.push(key) }

  const preferences = await loadPreferences({ platform: mock.platform, onError: assert.fail })
  await preferences.set('restoreSession', false)

  // 1. 更新重启：只恢复带 preserveOnce 的独立窗口草稿，并清理该源文件，不写入主 drafts.json
  const ws1 = createWorkspace()
  const drafts1 = createDrafts({ workspace: ws1, platform: mock.platform, preferences, notify: () => {} })
  await drafts1.restore()
  assert.deepEqual(ws1.docs.map((d) => d.name), ['独立窗口草稿.md'])
  assert.equal(ws1.active.content.toString(), '更新前未保存')
  assert.deepEqual(acked, ['drafts_sec_update'])
  assert.equal(mock.storage.has('drafts'), false)

  // 2. 再次冷启动：一次性草稿已清理，不再重复恢复，普通孤儿仍不打开
  const ws2 = createWorkspace()
  const drafts2 = createDrafts({ workspace: ws2, platform: mock.platform, preferences, notify: () => {} })
  await drafts2.restore()
  assert.deepEqual(ws2.docs.map((d) => d.name), ['未命名'])
})

test('#23 草稿读取失败防覆盖保护、重试恢复、损坏备份提示与首次启动缺失兼容', async () => {
  // 1. 持续 I/O 读取失败：绝不覆盖或删除原 drafts.json，输入新内容后保持退出风险保护
  {
    const notices = []
    const storage = new Map([['drafts', JSON.stringify({ docs: [{ name: '旧草稿.md', path: null, text: '珍贵旧内容', dirty: true }], active: 0 })]])
    let failRead = true
    let writeCalls = 0
    let removeCalls = 0
    const platform = {
      loadDraftsStore: async (key) => {
        if (failRead) throw new Error('EACCES: locked')
        return { status: 'ok', backupPath: '', raw: storage.get(key) ?? '' }
      },
      store: async (k, v) => { writeCalls++; storage.set(k, JSON.stringify(v)) },
      removeStore: async (k) => { removeCalls++; storage.delete(k) },
    }
    const ws = createWorkspace()
    const drafts = createDrafts({ workspace: ws, platform, notify: (m) => notices.push(m), retryDelay: 0 })
    await drafts.restore()
    assert.equal(drafts.readBlocked, true)
    assert.ok(notices.some((m) => m.includes('暂停覆盖写入')))

    ws.update(ws.active, { content: Text.of(['新输入内容']) })
    assert.equal(drafts.atRisk, true)
    assert.equal(await drafts.flush(), false)
    await drafts.cleanup()
    assert.equal(writeCalls, 0)
    assert.equal(removeCalls, 0)

    // 下次启动锁解除后原草稿完整恢复
    failRead = false
    const wsNext = createWorkspace()
    const draftsNext = createDrafts({ workspace: wsNext, platform, notify: () => {}, retryDelay: 0 })
    await draftsNext.restore()
    assert.equal(wsNext.active.content.toString(), '珍贵旧内容')
  }

  // 2. 瞬时失败一次后重试成功：正常恢复原草稿
  {
    let attempts = 0
    const platform = {
      loadDraftsStore: async () => {
        attempts++
        if (attempts === 1) throw new Error('EBUSY')
        return { status: 'ok', backupPath: '', raw: JSON.stringify({ docs: [{ name: 'retry.md', path: null, text: '重试成功', dirty: true }], active: 0 }) }
      },
      store: async () => {},
    }
    const ws = createWorkspace()
    const drafts = createDrafts({ workspace: ws, platform, notify: () => {}, retryDelay: 0 })
    await drafts.restore()
    assert.equal(attempts, 2)
    assert.equal(drafts.readBlocked, false)
    assert.equal(ws.active.content.toString(), '重试成功')
  }

  // 3. 草稿损坏已备份：提示备份路径且后续新草稿正常写入；首次缺失静默无提示
  {
    const notices = []
    const stored = new Map()
    const platform = {
      loadDraftsStore: async () => ({ status: 'corrupt_backed_up', backupPath: 'C:\\AppData\\drafts.corrupt-20261230.json', raw: '' }),
      store: async (k, v) => { stored.set(k, v) },
    }
    const ws = createWorkspace()
    const drafts = createDrafts({ workspace: ws, platform, notify: (m) => notices.push(m), retryDelay: 0 })
    await drafts.restore()
    assert.equal(drafts.readBlocked, false)
    assert.ok(notices.some((m) => m.includes('drafts.corrupt-20261230.json')))
    ws.update(ws.active, { content: Text.of(['新草稿']) })
    assert.equal(await drafts.flush(), true)
    assert.ok(stored.has('drafts'))

    const missingNotices = []
    const wsMissing = createWorkspace()
    await createDrafts({
      workspace: wsMissing,
      platform: { loadDraftsStore: async () => ({ status: 'missing', backupPath: '', raw: '' }), store: async () => {} },
      notify: (m) => missingNotices.push(m),
      retryDelay: 0,
    }).restore()
    assert.deepEqual(missingNotices, [])
    assert.equal(wsMissing.active.name, '未命名')
  }
})

test('#31 移动光标/滚动仅写入轻量 view_state 不重写大文档正文，重启正常合并且兼容旧版草稿位置', async () => {
  const fileA = makeFile('big.md', '# 大文档\n正文内容')
  const mock = createDesktopMock({ diskFiles: [fileA] })
  const ws = createWorkspace()
  ws.addBlank()
  ws.update(ws.active, { content: Text.of(['初始脏正文']) })
  const doc = ws.active

  let currentView = { cursor: 2, scrollTop: 40, readerPage: 0 }
  const drafts = createDrafts({
    workspace: ws,
    platform: mock.platform,
    notify: () => {},
    getViewState: () => currentView,
    viewStateDelay: 5,
  })
  await drafts.flush()
  assert.ok(mock.storage.has('drafts'))

  // 用禁止 toString() 的代理正文验证 scheduleViewState / flushViewState 绝不序列化正文，也不重写 drafts 键
  const prevEventsLen = mock.events.length
  const origContent = doc.content
  doc.content = {
    length: origContent.length,
    eq: (other) => origContent.eq(other),
    toString: () => { throw new Error('移动光标/滚动不应序列化正文！') },
  }
  currentView = { cursor: 5, scrollTop: 260, readerPage: 2 }
  drafts.scheduleViewState()
  await new Promise((resolve) => setTimeout(resolve, 25))
  const newWrites = mock.events.slice(prevEventsLen)
  assert.deepEqual(newWrites, ['store:view_state'])
  assert.ok(mock.storage.has('view_state'))
  doc.content = origContent

  // 重启后从 view_state 合并最新光标/滚动/页码
  const restoredViews = []
  const ws2 = createWorkspace()
  const drafts2 = createDrafts({
    workspace: ws2,
    platform: mock.platform,
    notify: () => {},
    applyViewState: (d, state) => restoredViews.push({ name: d.name, ...state }),
  })
  await drafts2.restore()
  assert.deepEqual(restoredViews, [{ name: '未命名', cursor: 5, scrollTop: 260, readerPage: 2 }])

  // 旧版仅有 drafts.json 内嵌位置（无 view_state）仍正常读取
  mock.storage.delete('view_state')
  mock.storage.set('drafts', JSON.stringify({
    docs: [{ name: 'legacy.md', path: null, encoding: 'utf-8', eol: '\n', text: '旧正文', dirty: true, cursor: 3, scrollTop: 120, readerPage: 1 }],
    active: 0,
  }))
  const legacyViews = []
  const wsLegacy = createWorkspace()
  await createDrafts({
    workspace: wsLegacy,
    platform: mock.platform,
    notify: () => {},
    applyViewState: (d, state) => legacyViews.push({ name: d.name, ...state }),
  }).restore()
  assert.deepEqual(legacyViews, [{ name: 'legacy.md', cursor: 3, scrollTop: 120, readerPage: 1 }])
})

test('#32 与 #47：拖出标签、切单标签和恢复关闭标签保留实时视图位置；拖出等待期间有编辑则保留原标签', async () => {
  const fileA = makeFile('a.md', '# A\n内容A')
  const fileB = makeFile('b.md', '# B\n内容B')
  const mock = createDesktopMock({ diskFiles: [fileA, fileB] })
  const preferences = await loadPreferences({ platform: mock.platform, onError: assert.fail })
  const workspace = createWorkspace()
  const viewByDoc = new Map()
  const appliedViews = []
  const files = createFiles({
    workspace,
    platform: mock.platform,
    preferences,
    confirm: async () => 'discard',
    notify: (m) => mock.notices.push(m),
    getViewState: (doc) => viewByDoc.get(doc) ?? { cursor: 0, scrollTop: 0, readerPage: 0 },
    applyViewState: (doc, state) => appliedViews.push({ name: doc.name, ...state }),
  })

  files.openLoaded([fileA, fileB])
  const [docA, docB] = workspace.docs
  viewByDoc.set(docA, { cursor: 6, scrollTop: 140, readerPage: 1 })
  viewByDoc.set(docB, { cursor: 8, scrollTop: 280, readerPage: 2 })

  // 1. #32 拖出标签携带实时光标/滚动/阅读页码
  assert.equal(await files.detachTab(docB), true)
  const detached = JSON.parse(mock.spawnedDrafts[0].draftJson)
  assert.equal(detached.cursor, 8)
  assert.equal(detached.scrollTop, 280)
  assert.equal(detached.readerPage, 2)

  // 2. #32 关闭标签并用 Ctrl+Shift+T 恢复 -> 保留关闭前的位置
  files.openLoaded([fileB])
  const docB2 = workspace.docs.find((d) => d.name === 'b.md')
  viewByDoc.set(docB2, { cursor: 4, scrollTop: 95, readerPage: 3 })
  assert.equal(await files.close(docB2), true)
  assert.equal(await files.reopenClosed(), true)
  assert.deepEqual(appliedViews.at(-1), { name: 'b.md', cursor: 4, scrollTop: 95, readerPage: 3 })

  // 3. #47 拖出标签等待新窗口期间继续输入 -> 不移除原标签并提示，避免丢失输入
  let releaseSpawn
  mock.platform.spawnWindowWithDraft = async (req) => {
    mock.spawnedDrafts.push(req)
    await new Promise((resolve) => { releaseSpawn = resolve })
    return true
  }
  const targetDoc = workspace.docs.find((d) => d.name === 'b.md')
  const detachPromise = files.detachTab(targetDoc)
  workspace.update(targetDoc, { content: Text.of(['# B\n等待期间新输入的文字']) })
  releaseSpawn()
  assert.equal(await detachPromise, false)
  assert.ok(workspace.docs.includes(targetDoc), '等待期间修改过的原标签必须保留')
  assert.equal(targetDoc.content.toString(), '# B\n等待期间新输入的文字')
  assert.ok(mock.notices.some((m) => m.includes('b.md') && m.includes('保留原标签')))
})

test('#46 超过 1600 万字符的未保存交接文档：崩溃前保留交接文件，保存或显式关闭后确认清理避免重复打开', async () => {
  const token = 'ffeeddccbbaa99887766554433221100'
  const makeHugeHandoff = () => ({
    isSecondary: true,
    sessionId: 'huge1',
    handoffToken: token,
    handoffDraft: JSON.stringify({
      name: '超大未保存.txt',
      path: null,
      encoding: 'utf-8',
      eol: '\n',
      text: 'x',
      dirty: true,
    }),
  })

  // 1. 超过上限时 restore 后不立即 ack（保留崩溃恢复能力），显式关闭 cleanup 后立即 ackHandoff
  {
    const acked = []
    const mock = createDesktopMock()
    mock.platform.ackHandoff = async (t) => { acked.push(t) }
    const ws = createWorkspace()
    const origAdd = ws.add.bind(ws)
    ws.add = (doc, opts) => {
      // 模拟超过 16,000,000 字符的超大文本长度
      doc.content = { length: 16_500_000, eq: () => false, toString: () => { throw new Error('不应序列化超大脏文档') } }
      return origAdd(doc, opts)
    }
    const drafts = createDrafts({ workspace: ws, platform: mock.platform, notify: () => {}, session: makeHugeHandoff() })
    await drafts.restore()
    assert.deepEqual(acked, [], '未保存且超限时不可立即删交接文件，确保崩溃后仍可恢复')
    assert.equal(drafts.atRisk, true)

    await drafts.cleanup()
    assert.deepEqual(acked, [token], '显式保存或放弃关闭后必须 ackHandoff 防止下次重复打开')
  }

  // 2. 用户保存成功后 flush() 成功 -> 立即 ackHandoff
  {
    const acked = []
    const mock = createDesktopMock()
    mock.platform.ackHandoff = async (t) => { acked.push(t) }
    const ws = createWorkspace()
    const origAdd = ws.add.bind(ws)
    ws.add = (doc, opts) => {
      doc.content = { length: 16_500_000, eq: (o) => o === doc.content, toString: () => { throw new Error('不应序列化') } }
      return origAdd(doc, opts)
    }
    const drafts = createDrafts({ workspace: ws, platform: mock.platform, notify: () => {}, session: makeHugeHandoff() })
    await drafts.restore()
    assert.deepEqual(acked, [])

    // 模拟已存盘变成干净有路径文件
    const doc = ws.active
    ws.update(doc, { path: 'C:\\docs\\huge.txt', saved: { content: doc.content, encoding: doc.encoding, eol: doc.eol } })
    assert.equal(await drafts.flush(), true)
    assert.deepEqual(acked, [token], '存盘后草稿落盘成功，立即清理交接文件')
  }
})

test('platform 实时标签拖拽与跨窗口停靠契约：浏览器回退与 Wails Go 桥接及取消订阅', async () => {
  const prevWin = globalThis.window
  try {
    delete globalThis.window
    assert.equal(await platform.startTabDrag({ title: 'a.md' }), false)
    assert.deepEqual(await platform.setTabDragDetached(true), { hasTarget: false })
    assert.deepEqual(await platform.endTabDrag({ detached: true, cancel: false }), { action: 'none' })
    const noopOffHover = platform.onTabDragHover(() => {})
    const noopOffAccept = platform.onAcceptTab(() => {})
    assert.equal(typeof noopOffHover, 'function')
    assert.equal(typeof noopOffAccept, 'function')
    noopOffHover()
    noopOffAccept()

    const calls = []
    const events = new Map()
    const unsubscribed = []
    globalThis.window = {
      go: {
        desktop: {
          App: {
            StartTabDrag: async (info) => { calls.push(['start', info]) },
            SetTabDragDetached: async (detached) => {
              calls.push(['detached', detached])
              return { hasTarget: detached }
            },
            EndTabDrag: async (req) => {
              calls.push(['end', req])
              return { action: req.cancel ? 'none' : 'docked' }
            },
          },
        },
      },
      runtime: {
        EventsOn: (name, cb) => {
          events.set(name, cb)
          return () => {
            unsubscribed.push(name)
            events.delete(name)
          }
        },
      },
    }

    assert.equal(
      await platform.startTabDrag({
        title: 'notes.md',
        dirty: true,
        grabOffsetX: 32.4,
        grabOffsetY: 14.6,
        tabWidth: 160.2,
        paperHex: '#f3f6f1',
        inkHex: '#1d2b2a',
        accentHex: '#2f7a5c',
      }),
      true,
    )
    assert.deepEqual(calls[0], [
      'start',
      {
        title: 'notes.md',
        dirty: true,
        grabOffsetX: 32,
        grabOffsetY: 15,
        tabWidth: 160,
        paperHex: '#f3f6f1',
        inkHex: '#1d2b2a',
        accentHex: '#2f7a5c',
      },
    ])
    assert.deepEqual(await platform.setTabDragDetached(1), { hasTarget: true })
    assert.deepEqual(
      await platform.endTabDrag({ detached: true, cancel: false, isSingleDocSource: true, draftJson: '{"name":"notes.md"}' }),
      { action: 'docked' },
    )
    assert.deepEqual(calls[2], [
      'end',
      { detached: true, cancel: false, isSingleDocSource: true, draftJson: '{"name":"notes.md"}' },
    ])

    const hovers = []
    const accepted = []
    const offHover = platform.onTabDragHover((info) => hovers.push(info))
    const offAccept = platform.onAcceptTab((info) => accepted.push(info))

    events.get('foolscap:tab-drag-hover')({ active: true, clientX: 245 })
    events.get('foolscap:tab-drag-hover')({ active: false, clientX: 0 })
    events.get('foolscap:accept-tab')({ token: ' 0123456789abcdef0123456789abcdef ', draftJson: '{"name":"a.md"}', clientX: 180 })
    events.get('foolscap:accept-tab')({ token: 'fedcba9876543210fedcba9876543210', draftJson: '{"name":"b.md"}' })

    assert.deepEqual(hovers, [
      { active: true, clientX: 245 },
      { active: false, clientX: 0 },
    ])
    assert.deepEqual(accepted, [
      { token: '0123456789abcdef0123456789abcdef', draftJson: '{"name":"a.md"}', clientX: 180 },
      { token: 'fedcba9876543210fedcba9876543210', draftJson: '{"name":"b.md"}', clientX: null },
    ])

    offHover()
    offAccept()
    assert.deepEqual(unsubscribed, ['foolscap:tab-drag-hover', 'foolscap:accept-tab'])
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }
})

test('workspace.add({ index }) 精确按插槽插入、越界钳制与零选项向后兼容', () => {
  const ws = createWorkspace()
  const added = []
  ws.on('add', (doc, meta) => added.push([doc.name, meta.index]))

  const mk = (name) => ({ name, path: null, content: Text.empty, encoding: 'utf-8', eol: '\n', saved: null })
  const a = mk('a.md')
  const b = mk('b.md')
  const c = mk('c.md')
  const d = mk('d.md')
  const e = mk('e.md')

  ws.add(a)
  ws.add(b, null)
  ws.add(c, { index: 1 })
  ws.add(d, { index: -10 })
  ws.add(e, { index: 99 })

  assert.deepEqual(ws.docs.map((doc) => doc.name), ['d.md', 'a.md', 'c.md', 'b.md', 'e.md'])
  assert.deepEqual(added, [
    ['a.md', 0],
    ['b.md', 1],
    ['c.md', 1],
    ['d.md', 0],
    ['e.md', 4],
  ])
})

test('createTabs 实时拖拽跟手位、1 标签跨窗口拖出、Escape/pointercancel 取消与目标插入线定位', async () => {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevEl = globalThis.Element
  const prevRaf = globalThis.requestAnimationFrame
  const prevW = globalThis.innerWidth
  const prevH = globalThis.innerHeight

  class DragFakeNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.id = ''
      this.className = ''
      this.textContent = ''
      this.innerHTML = ''
      this.title = ''
      this.hidden = false
      this.disabled = false
      this.children = []
      this.parentElement = null
      this.dataset = {}
      this.attrs = new Map()
      this.style = {
        transform: '',
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)) },
        getPropertyValue(k) { return this._props.get(k) ?? '' },
      }
      this._rect = { left: 0, top: 0, right: 120, bottom: 42, width: 120, height: 42 }
      this.offsetLeft = 0
      this.offsetWidth = 120
      this.offsetHeight = 36
      this.scrollWidth = 360
      this.clientWidth = 360
      this.scrollLeft = 0
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean))
          names.forEach((n) => set.add(n))
          this.className = [...set].join(' ')
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean))
          names.forEach((n) => set.delete(n))
          this.className = [...set].join(' ')
        },
        toggle: (name, force) => {
          const has = this.className.split(/\s+/).includes(name)
          const next = force === undefined ? !has : Boolean(force)
          if (next) this.classList.add(name)
          else this.classList.remove(name)
          return next
        },
        contains: (name) => this.className.split(/\s+/).includes(name),
      }
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    removeAttribute(k) { this.attrs.delete(k) }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') continue
        n.parentElement?.removeChild(n)
        n.parentElement = this
        this.children.push(n)
      }
    }
    insertBefore(node, ref) {
      node.parentElement?.removeChild(node)
      node.parentElement = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx < 0) this.children.push(node)
      else this.children.splice(idx, 0, node)
    }
    removeChild(node) {
      const i = this.children.indexOf(node)
      if (i >= 0) this.children.splice(i, 1)
      node.parentElement = null
    }
    remove() { this.parentElement?.removeChild(this) }
    matches(sel) {
      return sel.split(',').some((part) => {
        const s = part.trim()
        if (s.startsWith('.')) return this.classList.contains(s.slice(1))
        if (s.startsWith('#')) return this.id === s.slice(1)
        return this.tagName === s.toUpperCase()
      })
    }
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) if (cur.matches(sel)) return cur
      return null
    }
    querySelectorAll(sel) {
      const out = []
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
    getBoundingClientRect() { return this._rect }
    scrollIntoView() {}
  }

  const winListeners = new Map()
  const body = new DragFakeNode('body')
  const titlebar = new DragFakeNode('header')
  titlebar.className = 'titlebar'
  titlebar._rect = { left: 0, top: 0, right: 1000, bottom: 42, width: 1000, height: 42 }
  const tabsBar = new DragFakeNode('nav')
  tabsBar.id = 'tabs'
  tabsBar.className = 'tabs'
  tabsBar._rect = { left: 70, top: 6, right: 310, bottom: 42, width: 240, height: 36 }
  const indicator = new DragFakeNode('span')
  indicator.className = 'indicator'
  tabsBar.append(indicator)
  const newBtn = new DragFakeNode('button')
  newBtn.id = 'new'
  const docTitle = new DragFakeNode('div')
  docTitle.id = 'doc-title'
  docTitle.hidden = true
  titlebar.append(tabsBar, newBtn, docTitle)
  body.append(titlebar)

  const rootStyleProps = new Map([
    ['--paper', 'light-dark(#f3f6f1, #171d1c)'],
    ['--ink', 'light-dark(#1d2b2a, #dbe4df)'],
    ['--accent', 'light-dark(#2f7a5c, #56bb8e)'],
  ])
  const docEl = {
    clientWidth: 1000,
    clientHeight: 700,
    dataset: { theme: 'dark', palette: 'foolscap' },
    style: { getPropertyValue: (k) => rootStyleProps.get(k) ?? '' },
  }
  const fakeDoc = {
    body,
    title: '',
    documentElement: docEl,
    createElement: (tag) => new DragFakeNode(tag),
    getElementById: (id) => ({ tabs: tabsBar, new: newBtn, 'doc-title': docTitle }[id] ?? null),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  }
  const fakeWin = {
    innerWidth: 1000,
    innerHeight: 700,
    getComputedStyle: () => ({ getPropertyValue: (k) => rootStyleProps.get(k) ?? '' }),
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, fn) => { (winListeners.get(type) ?? winListeners.set(type, new Set()).get(type)).add(fn) },
    removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn) },
  }
  const emitWin = (type, event) => { for (const fn of [...(winListeners.get(type) ?? [])]) fn(event) }
  const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0))

  globalThis.window = fakeWin
  globalThis.document = fakeDoc
  globalThis.Element = DragFakeNode
  globalThis.requestAnimationFrame = (cb) => cb()
  globalThis.innerWidth = 1000
  globalThis.innerHeight = 700

  try {
    const workspace = createWorkspace()
    const dragEvents = []
    const tabs = createTabs({
      workspace,
      onClose: () => {},
      canSpawnWindow: () => true,
      onDragStart: (info) => { dragEvents.push(['start', info]) },
      onDragDetached: (d) => { dragEvents.push(['detached', d]) },
      onDragCancel: (info) => { dragEvents.push(['cancel', info]) },
      onDragEndInBar: () => { dragEvents.push(['endInBar']) },
      onCompleteTabDrag: (doc) => { dragEvents.push(['complete', doc.name]) },
    })

    const syncRects = () => {
      const nodes = tabsBar.querySelectorAll('.tab')
      nodes.forEach((node, idx) => {
        const left = 70 + idx * 120
        node.offsetLeft = idx * 120
        node.offsetWidth = 120
        node._rect = { left, top: 6, right: left + 120, bottom: 42, width: 120, height: 36 }
      })
      tabsBar._rect = { left: 70, top: 6, right: 70 + nodes.length * 120, bottom: 42, width: nodes.length * 120, height: 36 }
    }
    workspace.on('reorder', syncRects)

    const doc1 = {
      name: 'one.md',
      path: 'C:\\docs\\one.md',
      encoding: 'utf-8',
      eol: '\n',
      content: Text.of(['1']),
      saved: null, // dirty
    }
    workspace.add(doc1)
    workspace.activate(doc1)
    syncRects()

    // 1. 单标签在多标签模式下也可拖拽：横向拖出 #tabs (>=26px) 触发 detached，移回栏内取消，再拖出松手触发 complete
    const tab1 = tabsBar.querySelectorAll('.tab')[0]
    tab1.onpointerdown({ button: 0, clientX: 110, clientY: 20, pointerId: 1, target: tab1 })
    emitWin('pointermove', { clientX: 114, clientY: 20 }) // <= 5px 不触发
    assert.equal(tab1.classList.contains('dragging'), false)
    emitWin('pointermove', { clientX: 125, clientY: 20 }) // +15px > 5px -> 开始拖拽并跟手平移
    assert.equal(tab1.classList.contains('dragging'), true)
    assert.equal(tab1.style.transform, 'translateX(15px)')
    // 横向拖出 1-tab #tabs 右边缘 (190 + 26 = 216) -> 脱离并清零 translateX
    emitWin('pointermove', { clientX: 225, clientY: 20 })
    assert.equal(tab1.classList.contains('detaching'), true)
    assert.equal(tab1.style.transform, '')
    // 移回 #tabs 内部 -> 退出 detaching 并恢复跟手位移
    emitWin('pointermove', { clientX: 130, clientY: 22 })
    assert.equal(tab1.classList.contains('detaching'), false)
    assert.equal(tab1.style.transform, 'translateX(20px)')
    // 垂向拖出 >= 26px (42 + 26 = 68) 并松手 -> 触发 onCompleteTabDrag
    emitWin('pointermove', { clientX: 130, clientY: 70 })
    assert.equal(tab1.classList.contains('detaching'), true)
    emitWin('pointerup', { type: 'pointerup', clientX: 130, clientY: 70 })
    await flushMicrotasks()

    assert.equal(tab1.classList.contains('dragging'), false)
    assert.equal(tab1.classList.contains('detaching'), false)
    assert.equal(tab1.style.transform, '')
    assert.deepEqual(dragEvents[0], [
      'start',
      {
        title: 'one.md',
        dirty: true,
        grabOffsetX: 40,
        grabOffsetY: 14,
        tabWidth: 120,
        paperHex: '#171d1c',
        inkHex: '#dbe4df',
        accentHex: '#56bb8e',
      },
    ])
    assert.deepEqual(dragEvents.slice(1), [
      ['detached', true],
      ['detached', false],
      ['detached', true],
      ['complete', 'one.md'],
    ])

    // 2. 双标签栏内重排：跨越邻居中心触发 workspace.move 且平滑修正 anchorX，栏内松手调用 onDragEndInBar
    dragEvents.length = 0
    const doc2 = {
      name: 'two.md',
      path: 'C:\\docs\\two.md',
      encoding: 'utf-8',
      eol: '\n',
      content: Text.of(['2']),
      saved: { content: Text.of(['2']), encoding: 'utf-8', eol: '\n' },
    }
    workspace.add(doc2)
    syncRects()

    const firstTab = tabsBar.querySelectorAll('.tab')[0]
    firstTab.onpointerdown({ button: 0, clientX: 110, clientY: 20, pointerId: 2, target: firstTab })
    // two.md 位于 [190..310]，中点 250；拖到 260 触发换位，firstTab 槽位右移 +120px，dx 应从 +150 修正为 +30（零跳动）
    emitWin('pointermove', { clientX: 260, clientY: 20 })
    assert.deepEqual(workspace.docs.map((d) => d.name), ['two.md', 'one.md'])
    assert.equal(firstTab.style.transform, 'translateX(30px)')
    emitWin('pointerup', { type: 'pointerup', clientX: 260, clientY: 20 })
    await flushMicrotasks()
    assert.equal(firstTab.style.transform, '')
    assert.deepEqual(dragEvents.map((e) => e[0]), ['start', 'endInBar'])

    // 3. Escape 与 pointercancel 立即清理样式并触发 onDragCancel({ detached })
    dragEvents.length = 0
    firstTab.onpointerdown({ button: 0, clientX: 230, clientY: 20, pointerId: 3, target: firstTab })
    emitWin('pointermove', { clientX: 230, clientY: 80 }) // detaching = true
    let escapedPrevented = false
    emitWin('keydown', { key: 'Escape', preventDefault: () => { escapedPrevented = true }, stopPropagation: () => {} })
    await flushMicrotasks()
    assert.equal(escapedPrevented, true)
    assert.equal(firstTab.classList.contains('dragging'), false)
    assert.equal(firstTab.classList.contains('detaching'), false)
    assert.deepEqual(dragEvents.at(-1), ['cancel', { detached: true }])

    dragEvents.length = 0
    firstTab.onpointerdown({ button: 0, clientX: 230, clientY: 20, pointerId: 4, target: firstTab })
    emitWin('pointermove', { clientX: 245, clientY: 20 }) // in-bar dragging
    emitWin('pointercancel', { type: 'pointercancel' })
    await flushMicrotasks()
    assert.equal(firstTab.classList.contains('dragging'), false)
    assert.equal(firstTab.style.transform, '')
    assert.deepEqual(dragEvents.at(-1), ['cancel', { detached: false }])

    // 4. 目标窗口插入线指示器 setDropHover & getDropInsertIndex（[70..190], [190..310] -> 中点 130, 250）
    syncRects()
    const dropIndicator = tabsBar.querySelector('.tab-drop-indicator')
    assert.ok(dropIndicator)
    assert.equal(dropIndicator.hidden, true)

    assert.equal(tabs.getDropInsertIndex(100), 0)
    assert.equal(tabs.getDropInsertIndex(180), 1)
    assert.equal(tabs.getDropInsertIndex(290), 2)
    assert.equal(tabs.getDropInsertIndex(null), 2)

    tabs.setDropHover({ active: true, clientX: 100 })
    assert.equal(dropIndicator.hidden, false)
    assert.equal(dropIndicator.dataset.index, '0')
    assert.equal(dropIndicator.style.transform, 'translateX(0px)')
    assert.equal(tabsBar.classList.contains('drop-target-active'), true)

    tabs.setDropHover({ active: true, clientX: 180 })
    assert.equal(dropIndicator.dataset.index, '1')
    assert.equal(dropIndicator.style.transform, 'translateX(119px)')

    tabs.setDropHover({ active: true, clientX: 290 })
    assert.equal(dropIndicator.dataset.index, '2')
    assert.equal(dropIndicator.style.transform, 'translateX(238px)')

    tabs.setDropHover({ active: false, clientX: 0 })
    assert.equal(dropIndicator.hidden, true)
    assert.equal(tabsBar.classList.contains('drop-target-active'), false)

    // 5. 单标签模式下禁用拖拽并拒绝激活 drop hover
    tabs.setTabMode('single')
    tabs.setDropHover({ active: true, clientX: 100 })
    assert.equal(dropIndicator.hidden, true)
    dragEvents.length = 0
    firstTab.onpointerdown({ button: 0, clientX: 230, clientY: 20, pointerId: 5, target: firstTab })
    emitWin('pointermove', { clientX: 230, clientY: 100 })
    emitWin('pointerup', { type: 'pointerup', clientX: 230, clientY: 100 })
    await flushMicrotasks()
    assert.deepEqual(dragEvents, [])
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.Element = prevEl
    globalThis.requestAnimationFrame = prevRaf
    globalThis.innerWidth = prevW
    globalThis.innerHeight = prevH
  }
})

test('createFiles.completeTabDrag：超大脏文档拦截、moved_self 保留、单标签停靠无提示清草稿关窗与多标签移除', async () => {
  const fileA = makeFile('a.md', '# A')
  const fileB = makeFile('b.md', '# B')
  const mock = createDesktopMock({ diskFiles: [fileA, fileB] })
  const endRequests = []
  let nextAction = 'none'
  let closeConfirmed = 0
  let dockClosed = 0
  mock.platform.endTabDrag = async (req) => {
    endRequests.push(req)
    return { action: nextAction }
  }
  mock.platform.confirmClose = async () => { closeConfirmed++ }

  const preferences = await loadPreferences({ platform: mock.platform, onError: assert.fail })

  // 1. 超过 1600 万字符的未保存文档禁止跨窗口拖拽，立即取消并 toast 提示
  {
    const ws = createWorkspace()
    const files = createFiles({
      workspace: ws,
      platform: mock.platform,
      preferences,
      notify: (m) => mock.notices.push(m),
    })
    ws.addBlank()
    const huge = ws.active
    huge.content = { length: 16_000_001, eq: () => false, toString: () => { throw new Error('不应序列化超大脏文档') } }
    huge.saved = null
    const res = await files.completeTabDrag(huge)
    assert.deepEqual(res, { action: 'none' })
    assert.equal(endRequests.at(-1).cancel, true)
    assert.equal(endRequests.at(-1).draftJson, '')
    assert.ok(mock.notices.some((m) => m.includes('超大未保存文档暂不支持跨窗口拖拽')))
    assert.equal(ws.docs.length, 1)
  }

  // 2. 1 标签窗口：moved_self 保持文档不变；docked 时调用 onLastTabDocked（清理草稿 + confirmClose），不补空白页
  {
    const ws = createWorkspace()
    const drafts = createDrafts({
      workspace: ws,
      platform: mock.platform,
      preferences,
      notify: () => {},
      session: { isSecondary: true, sessionId: 'sec_drag', handoffDraft: '' },
    })
    const files = createFiles({
      workspace: ws,
      platform: mock.platform,
      preferences,
      notify: () => {},
      onLastTabDocked: async () => {
        dockClosed++
        await drafts.cleanup()
        await mock.platform.confirmClose()
      },
    })
    files.openLoaded([fileA])
    ws.update(ws.active, { content: Text.of(['# A 拖回前未保存改动']) })
    await drafts.flush()
    assert.ok(mock.storage.has('drafts_sec_drag'))

    // 2a. moved_self
    nextAction = 'moved_self'
    const movedRes = await files.completeTabDrag(ws.active)
    assert.deepEqual(movedRes, { action: 'moved_self' })
    assert.equal(endRequests.at(-1).isSingleDocSource, true)
    assert.equal(ws.docs.length, 1)
    assert.equal(closeConfirmed, 0)

    // 2b. docked -> 清理独立草稿并绕过未保存弹窗直接关闭窗口
    nextAction = 'docked'
    const dockedRes = await files.completeTabDrag(ws.active)
    assert.deepEqual(dockedRes, { action: 'docked' })
    assert.equal(dockClosed, 1)
    assert.equal(closeConfirmed, 1)
    assert.equal(mock.storage.has('drafts_sec_drag'), false, '单标签停靠关闭前应清理当前窗口草稿')
    assert.equal(ws.docs.length, 1, '不应调用 workspace.remove 触发补空白页写脏主草稿')
    assert.equal(ws.docs[0].name, 'a.md')
  }

  // 3. 多标签窗口：torn_off 与 docked 均移除源标签；等待期间发生编辑则保留原标签
  {
    const ws = createWorkspace()
    const notices = []
    const files = createFiles({
      workspace: ws,
      platform: mock.platform,
      preferences,
      notify: (m) => notices.push(m),
    })
    files.openLoaded([fileA, fileB])
    nextAction = 'torn_off'
    const torn = await files.completeTabDrag(ws.docs[1])
    assert.deepEqual(torn, { action: 'torn_off' })
    assert.equal(endRequests.at(-1).isSingleDocSource, false)
    assert.deepEqual(ws.docs.map((d) => d.name), ['a.md'])

    files.openLoaded([fileB])
    let releaseEnd
    mock.platform.endTabDrag = async (req) => {
      endRequests.push(req)
      await new Promise((resolve) => { releaseEnd = resolve })
      return { action: 'docked' }
    }
    const targetDoc = ws.docs.find((d) => d.name === 'b.md')
    const p = files.completeTabDrag(targetDoc)
    ws.update(targetDoc, { content: Text.of(['# B 移出中途输入']) })
    releaseEnd()
    const kept = await p
    assert.deepEqual(kept, { action: 'kept_modified' })
    assert.ok(ws.docs.includes(targetDoc))
    assert.ok(notices.some((m) => m.includes('保留原标签')))
  }
})

test('createFiles.acceptDroppedTab：按插槽恢复磁盘文件/草稿红笔与视图位置，及同路径干净/脏/双脏合并策略', async () => {
  const fileA = makeFile('a.md', '# A 磁盘正文\n第二行')
  const fileB = makeFile('b.md', '# B 磁盘正文')
  const fileC = makeFile('c.md', '# C 磁盘正文')
  const mock = createDesktopMock({ diskFiles: [fileA, fileB, fileC] })
  const acked = []
  const appliedViews = []
  const notices = []
  mock.platform.ackHandoff = async (token) => { acked.push(token) }

  const preferences = await loadPreferences({ platform: mock.platform, onError: assert.fail })
  const ws = createWorkspace()
  const annotations = createAnnotations({ workspace: ws, platform: mock.platform, notify: () => {} })
  await annotations.init()
  const files = createFiles({
    workspace: ws,
    platform: mock.platform,
    preferences,
    notify: (m) => notices.push(m),
    applyViewState: (doc, state) => appliedViews.push({ name: doc.name, ...state }),
  })

  files.openLoaded([fileA, fileC])

  // 1. 干净有路径文件（omitCleanText -> text:""）按指定 index=1 重读磁盘并恢复阅读状态与视图位置
  const cleanPayload = JSON.stringify({
    name: 'b.md',
    path: fileB.path,
    modTime: fileB.modTime,
    encoding: 'utf-8',
    encodingPinned: false,
    eol: '\n',
    language: 'Markdown',
    languagePinned: false,
    reading: true,
    text: '',
    dirty: false,
    cursor: 7,
    scrollTop: 210,
    readerPage: 2,
  })
  assert.equal(await files.acceptDroppedTab({ token: 'tok-clean-1', draftJson: cleanPayload, index: 1 }), true)
  assert.deepEqual(ws.docs.map((d) => d.name), ['a.md', 'b.md', 'c.md'])
  assert.equal(ws.active.name, 'b.md')
  assert.equal(ws.active.content.toString(), '# B 磁盘正文')
  assert.equal(ws.active.reading, true)
  assert.deepEqual(appliedViews.at(-1), { name: 'b.md', cursor: 7, scrollTop: 210, readerPage: 2 })
  assert.equal(acked.at(-1), 'tok-clean-1')

  // 2. 未存盘草稿携带未保存正文与 draftAnnotations 拖入 index=0 -> 完整恢复并同步红笔标注
  const draftPayload = JSON.stringify({
    name: '未命名',
    path: null,
    encoding: 'utf-8',
    eol: '\n',
    language: 'Markdown',
    reading: false,
    text: '这是一段带有红笔批注的草稿文字',
    dirty: true,
    cursor: 4,
    scrollTop: 50,
    readerPage: 0,
    annotations: [
      { id: 'rp-1', from: 4, to: 8, quote: '带有红笔', prefix: '这是一段', suffix: '批注的草', kind: 'note', replacement: '', note: '核对措辞', createdAt: 1000 },
    ],
  })
  assert.equal(await files.acceptDroppedTab({ token: 'tok-draft-2', draftJson: draftPayload, index: 0 }), true)
  assert.equal(ws.docs[0].name, '未命名')
  assert.equal(ws.active, ws.docs[0])
  assert.equal(ws.active.content.toString(), '这是一段带有红笔批注的草稿文字')
  assert.equal(annotations.forDoc(ws.active).length, 1)
  assert.equal(annotations.forDoc(ws.active)[0].note, '核对措辞')
  assert.equal(acked.at(-1), 'tok-draft-2')

  // 3. 同路径冲突 A：目标已打开干净 a.md，拖入干净 a.md -> 移动到指定位置并激活，不重复建标签
  const dupClean = JSON.stringify({ name: 'a.md', path: fileA.path, encoding: 'utf-8', eol: '\n', text: '', dirty: false })
  const countBefore = ws.docs.length
  assert.equal(await files.acceptDroppedTab({ token: 'tok-same-clean', draftJson: dupClean, index: 4 }), true)
  assert.equal(ws.docs.length, countBefore)
  assert.equal(ws.active.name, 'a.md')
  assert.equal(ws.docs.at(-1).name, 'a.md')
  assert.equal(acked.at(-1), 'tok-same-clean')

  // 4. 同路径冲突 B：目标干净 c.md，拖入脏 c.md -> 通过 workspace.update 同步脏内容与视图位置
  const dupDirtyOntoClean = JSON.stringify({
    name: 'c.md',
    path: fileC.path,
    encoding: 'utf-8',
    eol: '\n',
    text: '# C 来自另一窗口的未保存编辑',
    dirty: true,
    cursor: 9,
    scrollTop: 120,
    readerPage: 0,
  })
  assert.equal(await files.acceptDroppedTab({ token: 'tok-dirty-onto-clean', draftJson: dupDirtyOntoClean, index: 0 }), true)
  assert.equal(ws.docs.length, countBefore)
  assert.equal(ws.docs[0].name, 'c.md')
  assert.equal(ws.active.name, 'c.md')
  assert.equal(ws.active.content.toString(), '# C 来自另一窗口的未保存编辑')
  assert.equal(isDirty(ws.active), true)
  assert.deepEqual(appliedViews.at(-1), { name: 'c.md', cursor: 9, scrollTop: 120, readerPage: 0 })
  assert.equal(acked.at(-1), 'tok-dirty-onto-clean')

  // 5. 同路径冲突 C：目标 c.md 已脏，再次拖入脏 c.md -> 保留为独立标签页且双方标记 overwrittenByOtherTab，不丢任何修改
  const dupBothDirty = JSON.stringify({
    name: 'c.md',
    path: fileC.path,
    encoding: 'utf-8',
    eol: '\n',
    text: '# C 第二份独立未保存编辑',
    dirty: true,
  })
  assert.equal(await files.acceptDroppedTab({ token: 'tok-both-dirty', draftJson: dupBothDirty, index: 1 }), true)
  assert.equal(ws.docs.length, countBefore + 1)
  const cTabs = ws.docs.filter((d) => d.name === 'c.md')
  assert.equal(cTabs.length, 2)
  assert.equal(cTabs[0].content.toString(), '# C 来自另一窗口的未保存编辑')
  assert.equal(cTabs[1].content.toString(), '# C 第二份独立未保存编辑')
  assert.equal(cTabs[0].overwrittenByOtherTab, true)
  assert.equal(cTabs[1].overwrittenByOtherTab, true)
  assert.ok(notices.some((m) => m.includes('独立标签页')))
  assert.equal(acked.at(-1), 'tok-both-dirty')
})
