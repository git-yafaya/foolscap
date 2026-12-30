import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Text } from '@codemirror/state'
import { createCommands } from '../src/app/commands.js'
import { loadPreferences } from '../src/app/preferences.js'
import { openDocument } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { LATIN_UNICODE_RANGE } from '../src/core/fonts.js'
import { createWorkspace } from '../src/core/workspace.js'
import { MAX_HIGHLIGHT_LENGTH, shouldHighlight } from '../src/editor/editor.js'
import * as platform from '../src/platform.js'
import { bindShortcuts } from '../src/views/shortcuts.js'
import { applyFontPreference, bindFileDrop, bindWindowControls, bindWindowFocus, protectOnExit } from '../src/views/window.js'

function withWindow(mockWin, mockDoc, fn) {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  globalThis.window = mockWin
  if (mockDoc) globalThis.document = mockDoc
  const restore = () => {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (mockDoc) {
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
    }
  }
  try {
    const result = fn()
    return result?.finally ? result.finally(restore) : (restore(), result)
  } catch (error) {
    restore()
    throw error
  }
}

test('分块 Base64 与字节数组互转：覆盖空字节与跨 32 KB 分块边界', () => {
  for (const size of [0, 1, 2, 3, 32765, 32766, 32767, 32768, 100_000]) {
    const source = new Uint8Array(size)
    for (let i = 0; i < size; i++) source[i] = (i * 131 + 17) & 0xff
    const encoded = platform.bytesToBase64(source)
    const decoded = platform.base64ToBytes(encoded)
    assert.deepEqual(decoded, source, `长度 ${size}`)
  }
})

test('platform 在 Wails 桌面环境与浏览器回退下的桥接行为与协议校验', async () => {
  // 无 window 时回退为浏览器安全默认值
  assert.equal(platform.canReadPaths(), false)
  assert.equal(platform.canControlWindow(), false)
  assert.equal(platform.canUpdate(), false)
  assert.equal(await platform.getAppVersion(), '0.8.9')
  assert.equal(await platform.getPreviousVersion(), '')
  assert.equal(await platform.setAlwaysOnTop(true), false)
  assert.equal(await platform.snapNearestHalf(), null)
  assert.equal(await platform.checkForUpdate(), null)
  assert.equal(await platform.downloadUpdate({}), false)
  assert.equal(await platform.applyDownloadedUpdate(), false)
  assert.equal(await platform.downloadAndApplyUpdate({}), false)
  assert.equal(await platform.readFileByPath('C:\\a.txt'), null)
  assert.deepEqual(await platform.readFilesByPaths(['C:\\a.txt']), [])
  assert.equal(await platform.readLocalImage('C:\\a.md', './a.png'), null)
  assert.equal(await platform.resolveLocalLink('C:\\a.md', './b.md'), null)
  assert.equal(await platform.openLocalLink('C:\\a.md', './b.pdf'), null)
  assert.equal(platform.canRevealInExplorer(), false)
  assert.equal(await platform.revealInExplorer('C:\\a.txt'), false)
  assert.deepEqual(await platform.statFiles(['C:\\a.txt']), [])
  assert.equal(platform.canSpawnWindow(), false)
  assert.deepEqual(await platform.getWindowSession(), { isSecondary: false, sessionId: '', handoffDraft: '', handoffToken: '' })
  assert.deepEqual(await platform.readOrphanDrafts(), [])
  assert.deepEqual(await platform.consumeOrphanDrafts(), [])
  assert.deepEqual(await platform.loadAnnotationsStore(), { status: 'missing', backupPath: '', files: {} })
  assert.equal(await platform.spawnNewWindow(['C:\\a.txt']), false)
  assert.equal(await platform.spawnWindowWithDraft({ draftJson: '{}' }), false)
  assert.deepEqual(await platform.listSystemFonts(), [])
  assert.deepEqual(await platform.getFontsState(), { downloadedIds: [], imported: [] })
  assert.equal(await platform.loadCachedFont('managed', 'jetbrains-mono'), null)
  await assert.rejects(platform.downloadManagedFont('jetbrains-mono'), /浏览器预览版暂不支持在线下载字体/)
  assert.deepEqual(await platform.consumeStartupFiles(), [])
  assert.equal(platform.onNativeFileDrop(() => {}), false)
  assert.equal(platform.onBeforeClose(() => {}), false)
  await assert.rejects(platform.openLink('javascript:alert(1)'), /只支持打开网页和邮件链接/)
  await assert.rejects(platform.openLink('file:///C:/Windows/win.ini'), /只支持打开网页和邮件链接/)

  // 模拟 Wails window.go.desktop.App 与 window.runtime
  const events = new Map()
  let dropCallback = null
  let dropUseTarget = undefined
  let closeConfirmed = 0
  let pinnedState = false
  let rememberedSides = 0
  let maximisedCalls = 0
  let runtimeAlwaysOnTop = null
  const openedLinks = []
  const windowOps = []
  const stored = new Map()
  const sampleBytes = Uint8Array.of(0xe7, 0xa8, 0xbf, 0xe7, 0xba, 0xb8)
  const sampleB64 = platform.bytesToBase64(sampleBytes)
  const sampleUpdate = {
    hasUpdate: true,
    currentVersion: '0.2.1',
    latestVersion: '0.2.2',
    assetUrl: 'https://github.com/git-yafaya/foolscap/releases/download/v0.2.2/foolscap-0.2.2-amd64-installer.exe',
  }

  const appBindings = {
    OpenFiles: async () => [{ name: 'a.txt', path: 'C:\\a.txt', bytes: sampleB64, modTime: 123 }],
    ReadFile: async (path) => (path === 'C:\\a.txt' ? { name: 'a.txt', path, bytes: sampleB64, modTime: 456 } : null),
    ReadFiles: async (paths) => paths.map((path) => ({ name: 'b.txt', path, bytes: sampleB64, modTime: 789 })),
    SaveFile: async (req) => ({ name: req.name, path: req.path || `C:\\${req.name}`, modTime: 999, conflict: false, echoed: req }),
    Load: async (key) => stored.get(key) ?? '',
    Store: async (key, raw) => { stored.set(key, raw) },
    RemoveStore: async (key) => { stored.delete(key) },
    GetWindowSession: async () => ({ isSecondary: true, sessionId: 'win-1', handoffDraft: '{"name":"x.md"}', handoffToken: '0123456789abcdef0123456789abcdef' }),
    AckHandoff: async (token) => { windowOps.push(`ackHandoff:${token}`) },
    ReadOrphanDrafts: async () => [{ kind: 'draft', key: 'drafts_old1', raw: '{"docs":[]}' }],
    AckOrphanDraft: async (kind, key) => { windowOps.push(`ackOrphan:${kind}:${key}`) },
    ConsumeOrphanDrafts: async () => ['{"docs":[]}'],
    PatchPreferences: async (patchJson) => {
      const patch = JSON.parse(patchJson)
      const prev = stored.has('preferences') ? JSON.parse(stored.get('preferences')) : {}
      const merged = { ...prev, ...patch }
      const raw = JSON.stringify(merged)
      stored.set('preferences', raw)
      return raw
    },
    LoadAnnotationsStore: async () => ({ status: 'ok', backupPath: '', files: { 'c:\\a.txt': [] } }),
    PatchAnnotationsStore: async (patchJson) => { stored.set('annotations_patch', patchJson) },
    SpawnNewWindow: async (paths) => { windowOps.push(`spawn:${paths.join(',')}`) },
    SpawnWindowWithDraft: async (req) => { windowOps.push(`handoff:${req.hasPos}:${req.screenX}:${req.screenY}`) },
    BringWindowToFront: async () => { windowOps.push('front') },
    OpenLink: async (url) => { openedLinks.push(`go:${url}`) },
    ReadLocalImage: async (_doc, src) => (src.endsWith('.png') ? 'data:image/png;base64,AAAA' : 'javascript:bad'),
    ResolveLocalLink: async (_doc, href) => `C:\\resolved\\${href}`,
    OpenLocalLink: async (docPath, rawHref, preferEditor) => {
      if (rawHref.endsWith('.exe')) throw new Error('出于安全考虑，不允许从文档链接打开可执行程序或系统快捷方式。')
      if (rawHref.includes('.html') && !preferEditor) return { action: 'external' }
      if (rawHref.includes('.pdf')) return { action: 'external', path: `C:\\resolved\\${rawHref.split('#')[0]}` }
      return { action: 'editor', path: `${docPath ? 'C:\\resolved\\' : ''}${rawHref.split('#')[0]}` }
    },
    RevealInExplorer: async (filePath) => { openedLinks.push(`reveal:${filePath}`) },
    StatFiles: async (paths) => paths.map((p) => ({ path: p, exists: true, modTime: 888, size: 42 })),
    ConsumeStartupFiles: async () => [{ name: 'cli.md', path: 'C:\\cli.md', bytes: sampleB64, modTime: 321 }],
    ConfirmClose: async () => { closeConfirmed++ },
    SetAlwaysOnTop: async (pinned) => {
      pinnedState = Boolean(pinned)
      return pinnedState
    },
    RememberWindowSide: async () => { rememberedSides++ },
    SnapNearestHalf: async () => 'right',
    GetAppVersion: async () => 'v0.8.9',
    GetPreviousVersion: async () => 'v0.2.0',
    ListSystemFonts: async () => ['Cascadia Mono', 'Microsoft YaHei UI'],
    GetFontsState: async () => ({ downloadedIds: ['jetbrains-mono'], imported: [{ id: 'imp-1', label: '楷体', family: 'KaiTi', format: 'truetype' }] }),
    DownloadManagedFont: async (id) => ({ id, label: 'JetBrains Mono', family: 'JetBrains Mono', format: 'woff2', base64Data: sampleB64 }),
    LoadCachedFont: async (source, id) => ({ id, family: `${source}:${id}`, format: 'woff2', base64Data: sampleB64 }),
    ImportLocalFont: async () => ({ id: 'imp-2', label: '新字体', family: 'NewFont', format: 'truetype', base64Data: sampleB64 }),
    RemoveImportedFont: async () => {},
    CheckForUpdate: async () => sampleUpdate,
    DownloadUpdate: async (info) => {
      if (info.latestVersion !== '0.2.2') throw new Error('无效更新版本')
      windowOps.push(`downloadUpdate:${info.latestVersion}`)
    },
    ApplyDownloadedUpdate: async () => true,
    DownloadAndApplyUpdate: async (info) => info.latestVersion === '0.2.2',
  }

  const mockWin = {
    open: (url) => openedLinks.push(`browser:${url}`),
    print: () => { openedLinks.push('print') },
    runtime: {
      EventsOn: (name, cb) => events.set(name, cb),
      OnFileDrop: (cb, useDropTarget) => {
        dropCallback = cb
        dropUseTarget = useDropTarget
      },
      WindowMinimise: () => {},
      WindowToggleMaximise: () => { maximisedCalls++ },
      WindowSetAlwaysOnTop: (pinned) => { runtimeAlwaysOnTop = pinned },
      Quit: () => {},
    },
    go: {
      desktop: {
        App: appBindings,
      },
    },
  }

  await withWindow(mockWin, null, async () => {
    assert.equal(platform.canReadPaths(), true)
    assert.equal(platform.canControlWindow(), true)
    assert.equal(platform.canUpdate(), true)
    assert.equal(platform.windowControls.visible, true)

    assert.equal(await platform.setAlwaysOnTop(true), true)
    assert.equal(pinnedState, true)
    assert.equal(await platform.setAlwaysOnTop(false), false)
    assert.equal(pinnedState, false)

    platform.toggleMaximise()
    assert.equal(maximisedCalls, 1)
    await platform.rememberWindowSide()
    assert.equal(rememberedSides, 1)
    assert.equal(await platform.snapNearestHalf(), 'right')
    assert.equal(await platform.getAppVersion(), '0.8.9')
    assert.equal(await platform.getPreviousVersion(), '0.2.0')

    assert.deepEqual(await platform.checkForUpdate(), sampleUpdate)
    assert.equal(await platform.downloadUpdate(sampleUpdate), true)
    assert.equal(await platform.applyDownloadedUpdate(), true)
    await assert.rejects(platform.downloadUpdate({ latestVersion: '0.1.0' }), /无效更新版本/)
    assert.equal(await platform.downloadAndApplyUpdate(sampleUpdate), true)
    assert.equal(await platform.downloadAndApplyUpdate({ latestVersion: '0.1.0' }), false)

    const [opened] = await platform.openFiles()
    assert.deepEqual(opened.bytes, sampleBytes)
    assert.equal(opened.modTime, 123)

    assert.equal((await platform.readFileByPath('C:\\a.txt')).modTime, 456)
    assert.equal(await platform.readFileByPath('C:\\missing.txt'), null)
    assert.equal((await platform.readFilesByPaths(['C:\\b.txt']))[0].modTime, 789)

    const saved = await platform.saveFile({
      name: 'a.txt',
      path: null,
      bytes: sampleBytes,
      saveAs: true,
      expectedModTime: 123,
      force: true,
      renameTo: 'a.lua',
      overwriteDest: true,
    })
    assert.equal(saved.echoed.path, '')
    assert.equal(saved.echoed.bytes, sampleB64)
    assert.equal(saved.echoed.saveAs, true)
    assert.equal(saved.echoed.expectedModTime, 123)
    assert.equal(saved.echoed.force, true)
    assert.equal(saved.echoed.renameTo, 'a.lua')
    assert.equal(saved.echoed.overwriteDest, true)

    assert.equal(await platform.load('prefs'), null)
    await platform.store('prefs', { fontSize: 16 })
    assert.deepEqual(await platform.load('prefs'), { fontSize: 16 })
    await platform.removeStore('prefs')
    assert.equal(await platform.load('prefs'), null)

    assert.equal(platform.canSpawnWindow(), true)
    assert.deepEqual(await platform.getWindowSession(), {
      isSecondary: true,
      sessionId: 'win-1',
      handoffDraft: '{"name":"x.md"}',
      handoffToken: '0123456789abcdef0123456789abcdef',
    })
    await platform.ackHandoff('0123456789abcdef0123456789abcdef')
    assert.deepEqual(await platform.readOrphanDrafts(), [{ kind: 'draft', key: 'drafts_old1', raw: '{"docs":[]}' }])
    await platform.ackOrphanDraft('draft', 'drafts_old1')
    assert.deepEqual(await platform.consumeOrphanDrafts(), ['{"docs":[]}'])
    assert.deepEqual(await platform.patchPreferences({ fontSize: 19 }), { fontSize: 19 })
    assert.deepEqual(await platform.patchPreferences({ theme: 'dark' }), { fontSize: 19, theme: 'dark' })
    assert.deepEqual(await platform.loadAnnotationsStore(), { status: 'ok', backupPath: '', files: { 'c:\\a.txt': [] } })
    await platform.patchAnnotationsStore({ updates: { 'c:\\a.txt': [{ id: '1' }] }, deletes: ['c:\\b.txt'] })
    assert.deepEqual(JSON.parse(stored.get('annotations_patch')), { updates: { 'c:\\a.txt': [{ id: '1' }] }, deletes: ['c:\\b.txt'] })
    assert.equal(await platform.spawnNewWindow(['C:\\1.md', '  ']), true)
    assert.equal(await platform.spawnWindowWithDraft({ draftJson: '{}', screenX: 120.4, screenY: 88.6, hasPos: true }), true)
    await platform.bringWindowToFront()
    assert.deepEqual(windowOps, [
      'downloadUpdate:0.2.2',
      'ackHandoff:0123456789abcdef0123456789abcdef',
      'ackOrphan:draft:drafts_old1',
      'spawn:C:\\1.md',
      'handoff:true:120:89',
      'front',
    ])

    await platform.openLink('https://example.com')
    await platform.openLink('mailto:test@example.com')
    await assert.rejects(platform.openLink('javascript:void(0)'), /只支持打开网页和邮件链接/)
    assert.deepEqual(openedLinks, ['go:https://example.com', 'go:mailto:test@example.com'])

    assert.equal(await platform.readLocalImage('C:\\a.md', './ok.png'), 'data:image/png;base64,AAAA')
    assert.equal(await platform.readLocalImage('C:\\a.md', './bad.html'), null)
    assert.equal(await platform.resolveLocalLink('C:\\a.md', 'README_en.md'), 'C:\\resolved\\README_en.md')
    assert.deepEqual(await platform.openLocalLink('C:\\a.md', '../00_离线阅读.html#N01'), { action: 'external', path: '' })
    assert.deepEqual(await platform.openLocalLink('C:\\a.md', '../00_离线阅读.html#N01', true), {
      action: 'editor',
      path: 'C:\\resolved\\../00_离线阅读.html',
    })
    assert.deepEqual(await platform.openLocalLink('C:\\a.md', 'foo.pdf#page=22', false), {
      action: 'external',
      path: 'C:\\resolved\\foo.pdf',
    })
    await assert.rejects(
      platform.openLocalLink('C:\\a.md', './setup.exe'),
      /不允许从文档链接打开可执行程序或系统快捷方式/,
    )
    assert.equal(platform.canRevealInExplorer(), true)
    assert.equal(await platform.revealInExplorer('C:\\a.md'), true)
    assert.deepEqual(await platform.statFiles(['C:\\a.md']), [{ path: 'C:\\a.md', exists: true, modTime: 888, size: 42 }])
    platform.printPage()
    assert.ok(openedLinks.includes('reveal:C:\\a.md'))
    assert.ok(openedLinks.includes('print'))
    assert.deepEqual(await platform.listSystemFonts(), ['Cascadia Mono', 'Microsoft YaHei UI'])
    assert.deepEqual((await platform.getFontsState()).downloadedIds, ['jetbrains-mono'])
    assert.equal((await platform.downloadManagedFont('jetbrains-mono')).family, 'JetBrains Mono')
    assert.equal((await platform.loadCachedFont('managed', 'jetbrains-mono')).family, 'managed:jetbrains-mono')
    assert.equal((await platform.importLocalFont()).id, 'imp-2')
    await platform.removeImportedFont('imp-2')

    const startup = await platform.consumeStartupFiles()
    assert.equal(startup[0].path, 'C:\\cli.md')
    assert.deepEqual(startup[0].bytes, sampleBytes)

    const receivedPaths = []
    assert.equal(platform.onOpenPaths((paths) => receivedPaths.push(paths)), true)
    events.get('foolscap:open-paths')(['C:\\1.txt', 'C:\\2.txt'])
    assert.deepEqual(receivedPaths, [['C:\\1.txt', 'C:\\2.txt']])

    const droppedPaths = []
    assert.equal(platform.onNativeFileDrop((paths) => droppedPaths.push(paths)), true)
    assert.equal(dropUseTarget, false)
    dropCallback(10, 20, ['C:\\drop.txt'])
    assert.deepEqual(droppedPaths, [['C:\\drop.txt']])

    let beforeCloseTriggered = 0
    assert.equal(platform.onBeforeClose(() => beforeCloseTriggered++), true)
    events.get('foolscap:before-close')()
    assert.equal(beforeCloseTriggered, 1)

    await platform.confirmClose()
    assert.equal(closeConfirmed, 1)
  })

  // 当 Go 未绑定 SetAlwaysOnTop 时，回退调用 Wails runtime.WindowSetAlwaysOnTop
  await withWindow(
    { runtime: { WindowSetAlwaysOnTop: (pinned) => { runtimeAlwaysOnTop = pinned } } },
    null,
    async () => {
      assert.equal(await platform.setAlwaysOnTop(true), true)
      assert.equal(runtimeAlwaysOnTop, true)
    },
  )

  // 兼容旧版 window.go.main.App 命名空间，且优先使用 window.go.desktop.App
  await withWindow({ go: { main: { App: appBindings } } }, null, async () => {
    assert.equal(platform.canReadPaths(), true)
    assert.equal((await platform.readFileByPath('C:\\a.txt')).modTime, 456)
  })

  await withWindow(
    {
      go: {
        desktop: { App: { ReadFile: async (path) => ({ name: 'd.txt', path, bytes: sampleB64, modTime: 111 }) } },
        main: { App: { ReadFile: async (path) => ({ name: 'm.txt', path, bytes: sampleB64, modTime: 222 }) } },
      },
    },
    null,
    async () => {
      assert.equal((await platform.readFileByPath('C:\\a.txt')).modTime, 111)
    },
  )
})

test('关闭窗口保护与原生文件拖放：桌面版先写草稿、风险时确认，且拖放不阻断冒泡', async () => {
  const listeners = new Map()
  const mockWin = {
    addEventListener: (type, fn) => listeners.set(type, fn),
  }

  await withWindow(mockWin, null, async () => {
    let beforeClose = null
    let confirmed = 0
    let flushed = 0
    let risk = false
    let dialogChoice = 'cancel'

    protectOnExit({
      drafts: {
        flush: async () => { flushed++ },
        get atRisk() { return risk },
      },
      platform: {
        onBeforeClose: (cb) => {
          beforeClose = cb
          return true
        },
        confirmClose: async () => { confirmed++ },
      },
      confirm: async () => dialogChoice,
    })

    // 草稿正常落盘时直接放行退出，且不重复注册浏览器 beforeunload
    assert.equal(listeners.has('beforeunload'), false)
    await beforeClose()
    assert.equal(flushed, 1)
    assert.equal(confirmed, 1)

    // 草稿存不下时：点取消不退出，点“不保存并退出”才退出
    risk = true
    dialogChoice = 'cancel'
    await beforeClose()
    assert.equal(confirmed, 1)

    dialogChoice = 'quit'
    await beforeClose()
    assert.equal(confirmed, 2)

    // 原生拖放模式：preventDefault 生效以阻止编辑器插入正文，但保留冒泡供 Wails 解析路径
    let fallbackCalled = 0
    bindFileDrop({
      platform: { onNativeFileDrop: () => true },
      onDropFiles: () => { fallbackCalled++ },
      onDropPaths: () => {},
    })
    let prevented = false
    let stopped = false
    listeners.get('drop')({
      dataTransfer: { files: [{}], types: ['Files'] },
      preventDefault: () => { prevented = true },
      stopPropagation: () => { stopped = true },
    })
    assert.equal(prevented, true)
    assert.equal(stopped, false)
    assert.equal(fallbackCalled, 0)
  })
})

test('超大文件（> 2 MB）跳过重型语法高亮解析，普通文件正常开启高亮', () => {
  assert.equal(MAX_HIGHLIGHT_LENGTH, 2_000_000)
  const small = openDocument({ name: 'a.py', path: 'C:\\a.py', bytes: encode('print(1)\n', 'utf-8', '\n') }).doc
  assert.equal(shouldHighlight(small), true)

  const plain = openDocument({ name: 'a.txt', path: 'C:\\a.txt', bytes: encode('plain\n', 'utf-8', '\n') }).doc
  assert.equal(shouldHighlight(plain), false)

  const huge = { language: 'Python', content: Text.of(['a'.repeat(MAX_HIGHLIGHT_LENGTH + 1)]) }
  assert.equal(shouldHighlight(huge), false)
})

test('WebView2 重点快捷键全部拦截默认行为，且忽略输入法组字与 AltGr 组合键', async () => {
  const listeners = new Map()
  const mockWin = { addEventListener: (type, fn) => listeners.set(type, fn) }
  const mockDoc = {
    querySelector: () => null,
    getElementById: () => null,
  }

  const workspace = createWorkspace()
  workspace.addBlank()
  const ran = []
  const preferences = await loadPreferences({
    platform: { load: async () => null, store: async () => {} },
    onError: assert.fail,
  })
  const files = {
    openFromDialog: () => ran.push('open'),
    save: (_doc, opts) => ran.push(opts?.saveAs ? 'saveAs' : 'save'),
    close: () => ran.push('close'),
  }
  const commands = createCommands({ workspace, files, preferences, openSearch: (r) => ran.push(r ? 'replace' : 'find') })

  await withWindow(mockWin, mockDoc, async () => {
    bindShortcuts(commands)
    const onKeyDown = listeners.get('keydown')

    const fire = (key, extra = {}) => {
      let prevented = false
      onKeyDown({
        key,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        isComposing: false,
        preventDefault: () => { prevented = true },
        stopPropagation: () => {},
        ...extra,
      })
      return prevented
    }

    for (const [key, shiftKey] of [
      ['n', false],
      ['t', false],
      ['w', false],
      ['f', false],
      ['h', false],
      ['=', false],
      ['+', false],
      ['+', true],
      ['-', false],
      ['0', false],
      ['e', false],
      ['s', false],
      ['S', true],
      ['o', false],
    ]) {
      assert.equal(fire(key, { shiftKey }), true, `Ctrl+${shiftKey ? 'Shift+' : ''}${key}`)
    }

    // 输入法组字中或带 Alt 时绝不拦截
    assert.equal(fire('s', { isComposing: true }), false)
    assert.equal(fire('n', { altKey: true }), false)
  })
})

test('置顶按钮、alwaysOnTop 命令与标题栏双击全屏/三击半屏手势联动', async () => {
  const makeMockDom = () => {
    const attrs = new Map()
    const pin = {
      hidden: true,
      title: '窗口置顶',
      onclick: null,
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k),
    }
    const bar = { hidden: true, onclick: null }
    const titlebarListeners = new Map()
    const titlebar = {
      addEventListener: (type, fn) => titlebarListeners.set(type, fn),
    }
    const mockDoc = {
      getElementById: (id) => ({ pin, 'window-controls': bar }[id] ?? null),
      querySelector: (selector) => (selector === '.titlebar' ? titlebar : null),
    }
    return { pin, bar, titlebarListeners, mockDoc }
  }

  // 1. 不可控窗口（浏览器预览无 ?frame）：隐藏按钮，不注册标题栏手势
  {
    const { pin, bar, titlebarListeners, mockDoc } = makeMockDom()
    await withWindow({}, mockDoc, async () => {
      const actions = bindWindowControls({ visible: false })
      assert.equal(bar.hidden, true)
      assert.equal(pin.hidden, true)
      assert.equal(actions.enabled, false)
      assert.equal(titlebarListeners.size, 0)
    })
  }

  // 2. 桌面窗口模式：置顶状态切换与标题栏双击/三击手势（忽略交互子元素与非左键）
  {
    const { pin, bar, titlebarListeners, mockDoc } = makeMockDom()
    const events = []
    let pinned = false
    const controls = {
      visible: true,
      setAlwaysOnTop: async (next) => {
        pinned = Boolean(next)
        events.push(`pin:${pinned}`)
        return pinned
      },
      toggleMaximise: () => events.push('maximise'),
      rememberWindowSide: () => events.push('remember'),
      snapNearestHalf: async () => {
        events.push('snap')
        return 'left'
      },
    }

    await withWindow({}, mockDoc, async () => {
      const actions = bindWindowControls(controls)
      const workspace = createWorkspace()
      workspace.addBlank()
      const preferences = await loadPreferences({
        platform: { load: async () => null, store: async () => {} },
        onError: assert.fail,
      })
      const commands = createCommands({
        workspace,
        files: {},
        preferences,
        openSearch: () => {},
        alwaysOnTop: actions,
      })

      assert.equal(bar.hidden, false)
      assert.equal(pin.hidden, false)
      assert.equal(pin.getAttribute('aria-pressed'), 'false')
      assert.equal(pin.title, '窗口置顶')
      assert.equal(commands.alwaysOnTop.disabled(), false)
      assert.equal(commands.alwaysOnTop.checked(), false)

      // 通过命令开启置顶
      await commands.alwaysOnTop.run()
      assert.equal(pin.getAttribute('aria-pressed'), 'true')
      assert.equal(pin.title, '取消置顶')
      assert.equal(commands.alwaysOnTop.checked(), true)

      // 点击 #pin 取消置顶
      pin.onclick()
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(pin.getAttribute('aria-pressed'), 'false')
      assert.equal(pin.title, '窗口置顶')
      assert.equal(commands.alwaysOnTop.checked(), false)

      const onMouseDown = titlebarListeners.get('mousedown')
      const onClick = titlebarListeners.get('click')
      const emptyTarget = { closest: () => null }
      const tabTarget = { closest: (sel) => (sel.includes('.tab') ? {} : null) }
      const buttonTarget = { closest: (sel) => (sel.includes('button') ? {} : null) }
      const modeTarget = { closest: (sel) => (sel.includes('#mode') ? {} : null) }

      // 空白标题栏：第 1 次按下记边，双击最大化，三击半屏
      onMouseDown({ button: 0, detail: 1, target: emptyTarget })
      onMouseDown({ button: 0, detail: 2, target: emptyTarget })
      onClick({ button: 0, detail: 1, target: emptyTarget })
      onClick({ button: 0, detail: 2, target: emptyTarget })
      onClick({ button: 0, detail: 3, target: emptyTarget })

      // 交互子元素与右键点击全部忽略
      for (const target of [tabTarget, buttonTarget, modeTarget]) {
        onMouseDown({ button: 0, detail: 1, target })
        onClick({ button: 0, detail: 2, target })
        onClick({ button: 0, detail: 3, target })
      }
      onMouseDown({ button: 2, detail: 1, target: emptyTarget })
      onClick({ button: 2, detail: 2, target: emptyTarget })
      onClick({ button: 2, detail: 3, target: emptyTarget })

      assert.deepEqual(events, ['pin:true', 'pin:false', 'remember', 'maximise', 'snap'])
    })
  }
})

test('标题栏按钮顺序：菜单按钮紧跟打开文件后，红笔按钮紧接在模式切换前，置顶按钮位于窗口控制前', () => {
  const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8')
  const titlebarMatch = html.match(/<header class="titlebar">([\s\S]*?)<\/header>/)
  assert.ok(titlebarMatch, '应存在标题栏结构')
  const ids = [...titlebarMatch[1].matchAll(/id="([^"]+)"/g)].map(([, id]) => id)
  assert.deepEqual(ids, ['open', 'menu', 'tabs', 'new', 'doc-title', 'redpen', 'mode', 'pin', 'window-controls'])
  assert.doesNotMatch(titlebarMatch[1], /id="mode"\s+hidden/, '编辑/阅读切换按钮应始终可见')
})

test('applyFontPreference 按中英双槽正确启用 unicode-range 隔离与本机字体未命中回退', async () => {
  const props = new Map()
  let styleNode = null
  let loadResult = [{ family: '__FoolscapLatinSys', status: 'loaded' }]
  const loadedFaces = [
    { family: '"__FoolscapLatin__JetBrains Mono"', status: 'loaded' },
  ]
  const mockDoc = {
    documentElement: {
      style: {
        setProperty: (k, v) => props.set(k, v),
        getPropertyValue: (k) => props.get(k) ?? '',
      },
    },
    head: {
      append: (node) => { styleNode = node },
    },
    getElementById: (id) => (id === 'foolscap-latin-font' ? styleNode : null),
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      remove: () => { styleNode = null },
    }),
    fonts: {
      [Symbol.iterator]: () => loadedFaces[Symbol.iterator](),
      load: async () => loadResult,
    },
  }

  await withWindow({}, mockDoc, async () => {
    // 1. 托管英文字体 + 托管中文字体：使用二进制拉丁隔离别名，不插系统 <style>
    applyFontPreference({
      cjk: { source: 'managed', id: 'lxgw-wenkai-mono', family: 'LXGW WenKai Mono', label: '霞鹜文楷等宽' },
      latin: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
    })
    assert.equal(styleNode, null)
    assert.match(props.get('--font-text'), /^"__FoolscapLatin__JetBrains Mono", "LXGW WenKai Mono"/)

    // 2. 本机英文字体 + 本机中文字体：写入 unicode-range <style> 并保留 __FoolscapLatinSys
    applyFontPreference({
      cjk: { source: 'system', id: 'KaiTi', family: 'KaiTi', label: 'KaiTi' },
      latin: { source: 'system', id: 'Consolas', family: 'Consolas', label: 'Consolas' },
    })
    assert.ok(styleNode?.textContent.includes('local("Consolas")'))
    assert.ok(styleNode?.textContent.includes('unicode-range:'))
    assert.match(props.get('--font-text'), /^"__FoolscapLatinSys", "KaiTi"/)

    // 3. 若本机 local() 未命中字形，异步回退为直接拼接的拉丁字体名
    loadResult = []
    applyFontPreference({
      cjk: { source: 'system', id: 'KaiTi', family: 'KaiTi', label: 'KaiTi' },
      latin: { source: 'system', id: 'UnmatchedTTC', family: 'UnmatchedTTC', label: 'UnmatchedTTC' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.match(props.get('--font-text'), /^"UnmatchedTTC", "KaiTi"/)

    // 4. 恢复默认字体后移除托管 <style>
    applyFontPreference(null)
    assert.equal(styleNode, null)
    assert.match(props.get('--font-text'), /Cascadia Mono/)
  })
})

test('bindWindowFocus 在窗口重获焦点时触发外部同步回调', () => {
  const focusListeners = []
  let calls = 0
  withWindow({ addEventListener: (type, fn) => { if (type === 'focus') focusListeners.push(fn) } }, null, () => {
    bindWindowFocus(() => { calls++ })
    assert.equal(focusListeners.length, 1)
    focusListeners[0]()
    assert.equal(calls, 1)
  })
})

test('#18/#23/#29/#34/#38/#50 platform 新契约：Go 绑定与浏览器回退（批量打开、损坏备份、原子合并、itemPatches 与退出报错捕获）', async () => {
  const prevStorage = globalThis.localStorage
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
  }
  try {
    // 1. 浏览器回退 loadPreferencesStore 损坏备份 + patchPreferences 支持 __recentAdd / __recentRemove / __keybindingsPatch
    store.set('preferences', '{corrupt')
    const prefRes = await platform.loadPreferencesStore()
    assert.equal(prefRes.status, 'corrupt_backed_up')
    assert.equal(prefRes.backupPath, 'localStorage:preferences_corrupt_backup')
    assert.equal(store.get('preferences_corrupt_backup'), '{corrupt')

    const m1 = await platform.patchPreferences({ __recentAdd: '\\\\SERVER\\Share\\a.md' })
    assert.deepEqual(m1.recentFiles, ['\\\\SERVER\\Share\\a.md'])
    assert.equal('__recentAdd' in m1, false)
    const m2 = await platform.patchPreferences({ __recentAdd: '//server/share/A.MD' })
    assert.deepEqual(m2.recentFiles, ['//server/share/A.MD'])
    const m3 = await platform.patchPreferences({ __recentRemove: '\\\\server\\share\\a.md' })
    assert.deepEqual(m3.recentFiles, [])
    const m4 = await platform.patchPreferences({ __keybindingsPatch: { save: 'alt+s', open: 'alt+o' } })
    assert.deepEqual(m4.keybindings, { save: 'alt+s', open: 'alt+o' })
    const m5 = await platform.patchPreferences({ __keybindingsPatch: { save: null } })
    assert.deepEqual(m5.keybindings, { open: 'alt+o' })

    // 2. 浏览器回退 loadDraftsStore 损坏备份与缺失状态
    assert.deepEqual(await platform.loadDraftsStore('drafts'), { status: 'missing', backupPath: '', raw: '' })
    store.set('drafts', '{bad draft')
    const draftRes = await platform.loadDraftsStore('drafts')
    assert.equal(draftRes.status, 'corrupt_backed_up')
    assert.equal(draftRes.backupPath, 'localStorage:drafts_corrupt_backup')
    assert.equal(store.get('drafts_corrupt_backup'), '{bad draft')

    // 3. 浏览器回退 patchAnnotationsStore 支持条目级 itemPatches 合并
    store.set('annotations', JSON.stringify({
      version: 1,
      files: { 'c:\\a.md': [{ id: 'a1', from: 1, to: 3 }, { id: 'a2', from: 5, to: 7 }] },
    }))
    await platform.patchAnnotationsStore({
      itemPatches: {
        'c:\\a.md': { upserts: [{ id: 'a3', from: 2, to: 4 }], deletedIds: ['a1'] },
      },
    })
    assert.deepEqual(
      JSON.parse(store.get('annotations')).files['c:\\a.md'].map((x) => x.id),
      ['a3', 'a2'],
    )
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  }

  // 4. Go 桌面端绑定：LoadPreferencesStore / LoadDraftsStore / OpenFilesBatch / ReadFilesBatch / PatchAnnotationsStore itemPatches / onBeforeClose 异常捕获
  const sampleB64 = platform.bytesToBase64(encode('ok', 'utf-8', '\n'))
  let sentAnnPatch = null
  const events = new Map()
  const closeErrors = []
  const mockWin = {
    runtime: { EventsOn: (name, cb) => events.set(name, cb) },
    go: {
      desktop: {
        App: {
          LoadPreferencesStore: async () => ({ status: 'ok', backupPath: '', data: { theme: 'dark' } }),
          LoadDraftsStore: async () => ({ status: 'ok', backupPath: '', raw: '{"docs":[]}' }),
          OpenFilesBatch: async () => ({ files: [{ name: 'a.txt', path: 'C:\\a.txt', bytes: sampleB64, modTime: 1 }], errors: ['找不到“b.txt”。'] }),
          ReadFilesBatch: async () => ({ files: [{ name: 'c.txt', path: 'C:\\c.txt', bytes: sampleB64, modTime: 2 }], errors: ['“big.log”超过 100 MB。'] }),
          PatchAnnotationsStore: async (raw) => { sentAnnPatch = JSON.parse(raw) },
        },
      },
    },
  }
  await withWindow(mockWin, null, async () => {
    assert.deepEqual(await platform.loadPreferencesStore(), { status: 'ok', backupPath: '', data: { theme: 'dark' } })
    assert.deepEqual(await platform.loadDraftsStore('drafts'), { status: 'ok', backupPath: '', raw: '{"docs":[]}' })
    const openBatch = await platform.openFilesBatch()
    assert.equal(openBatch.files.length, 1)
    assert.deepEqual(openBatch.errors, ['找不到“b.txt”。'])
    const readBatch = await platform.readFilesByPathsBatch(['C:\\c.txt', 'C:\\big.log'])
    assert.equal(readBatch.files.length, 1)
    assert.deepEqual(readBatch.errors, ['“big.log”超过 100 MB。'])
    await platform.patchAnnotationsStore({ itemPatches: { 'c:\\a.md': { upserts: [{ id: 'x1' }], deletedIds: ['x0'] } } })
    assert.deepEqual(sentAnnPatch.itemPatches, { 'c:\\a.md': { upserts: [{ id: 'x1' }], deletedIds: ['x0'] } })

    platform.onBeforeClose(async () => { throw new Error('退出异步异常') }, { onError: (e) => closeErrors.push(e.message) })
    events.get('foolscap:before-close')()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(closeErrors, ['退出异步异常'])
  })
})

test('#34 退出前保存或落盘抛错：提示一次并保持窗口打开，绝不调用 confirmClose，且可再次尝试关闭', async () => {
  const reported = []
  let beforeClose = null
  let confirmed = 0
  const workspace = createWorkspace()
  workspace.addBlank()
  workspace.update(workspace.active, { content: Text.of(['😀']) })

  protectOnExit({
    drafts: { flush: async () => true, cleanup: async () => {}, atRisk: false },
    annotations: { flush: async () => {} },
    platform: {
      onBeforeClose: (cb) => { beforeClose = cb; return true },
      confirmClose: async () => { confirmed++ },
    },
    confirm: async () => 'save',
    workspace,
    files: {
      save: async () => { throw new Error('GBK 无法表示「😀」，请改用 UTF-8 保存。') },
    },
    isSecondary: true,
    onError: (err) => reported.push(err.message),
  })

  await beforeClose()
  assert.deepEqual(reported, ['GBK 无法表示「😀」，请改用 UTF-8 保存。'])
  assert.equal(confirmed, 0)

  // closing 标志已释放，再次点击关闭仍能响应
  await beforeClose()
  assert.equal(reported.length, 2)
  assert.equal(confirmed, 0)

  // 主窗口路径草稿/标注落盘抛错同样提示一次且不退出
  const primaryErrors = []
  let primaryClose = null
  let primaryConfirmed = 0
  protectOnExit({
    drafts: { flush: async () => { throw new Error('草稿写入权限不足') }, atRisk: false },
    annotations: { flush: async () => {} },
    platform: {
      onBeforeClose: (cb) => { primaryClose = cb; return true },
      confirmClose: async () => { primaryConfirmed++ },
    },
    confirm: async () => 'cancel',
    onError: (err) => primaryErrors.push(err.message),
  })
  await primaryClose()
  assert.deepEqual(primaryErrors, ['草稿写入权限不足'])
  assert.equal(primaryConfirmed, 0)
})

test('#39 快捷键按住重复（event.repeat）：拦截默认行为且忽略 Ctrl+S 重复触发，保留字号缩放连发', async () => {
  const listeners = new Map()
  const mockWin = { addEventListener: (type, fn) => listeners.set(type, fn) }
  const mockDoc = { querySelector: () => null, getElementById: () => null }
  const workspace = createWorkspace()
  workspace.addBlank()
  const ran = []
  const preferences = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
  const commands = createCommands({
    workspace,
    files: { save: () => ran.push('save') },
    preferences: { ...preferences, zoom: (step) => ran.push(`zoom:${step}`) },
    openSearch: () => {},
  })

  await withWindow(mockWin, mockDoc, async () => {
    bindShortcuts(commands)
    const onKeyDown = listeners.get('keydown')
    const fire = (key, repeat) => {
      let prevented = false
      onKeyDown({
        key,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        isComposing: false,
        repeat,
        preventDefault: () => { prevented = true },
        stopPropagation: () => {},
      })
      return prevented
    }

    assert.equal(fire('s', false), true)
    assert.equal(fire('s', true), true, '按住 Ctrl+S 仍须拦截浏览器默认保存对话框')
    assert.equal(fire('=', false), true)
    assert.equal(fire('=', true), true)
    assert.deepEqual(ran, ['save', 'zoom:1', 'zoom:1'])
  })
})

test('#49 applyFontPreference 对已导入英文字体按唯一 ID 使用拉丁隔离别名，区分同族不同字重', async () => {
  const props = new Map()
  const loadedFaces = [
    { family: '"__FoolscapLatin____FoolscapImported_arial-reg"', status: 'loaded' },
    { family: '"__FoolscapLatin____FoolscapImported_arial-bold"', status: 'loaded' },
  ]
  const mockDoc = {
    documentElement: { style: { setProperty: (k, v) => props.set(k, v) } },
    head: { append: () => {} },
    getElementById: () => null,
    fonts: { [Symbol.iterator]: () => loadedFaces[Symbol.iterator]() },
  }

  await withWindow({}, mockDoc, async () => {
    applyFontPreference({
      cjk: { source: 'builtin', id: 'default-cjk', family: '', label: '' },
      latin: { source: 'imported', id: 'arial-reg', family: 'Arial', label: 'Arial Regular' },
    })
    assert.match(props.get('--font-text'), /^"__FoolscapLatin____FoolscapImported_arial-reg"/)

    applyFontPreference({
      cjk: { source: 'builtin', id: 'default-cjk', family: '', label: '' },
      latin: { source: 'imported', id: 'arial-bold', family: 'Arial', label: 'Arial Bold' },
    })
    assert.match(props.get('--font-text'), /^"__FoolscapLatin____FoolscapImported_arial-bold"/)
  })
})

test('较大的缓存字体凭令牌读取原始字节，读取失败时报错', async () => {
  const previous = { window: globalThis.window, fetch: globalThis.fetch }
  const bytes = new Uint8Array([1, 2, 3])
  let status = 200
  globalThis.window = {
    go: { desktop: { App: { LoadCachedFont: async (_source, id) => ({ id, family: 'Big', blobToken: 'abc' }) } } },
  }
  globalThis.fetch = async (url) => {
    assert.equal(url, '/__foolscap_blob/abc')
    return new Response(status === 200 ? bytes : null, { status })
  }
  try {
    const payload = await platform.loadCachedFont('managed', 'big')
    assert.deepEqual(payload.buffer, bytes)
    assert.equal(payload.base64Data, undefined)
    status = 404
    await assert.rejects(platform.loadCachedFont('managed', 'big'), /读取字体文件失败（HTTP 404）/)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
})

test('registerFontFace 传入原始未加引号字体族名并与 applyFontPreference 端到端匹配（镜像 WebView2 行为）', async () => {
  const prevFontFace = globalThis.FontFace
  const props = new Map()
  const constructed = []
  const fontSet = new Set()

  // 镜像真实 Chromium/WebView2：new FontFace(family, ...) 把传入字符串按字面量保存为 face.family（若误包引号会写入字面量引号）
  class ChromiumLikeFontFace {
    constructor(family, source, descriptors) {
      this.family = family
      this.source = source
      this.descriptors = descriptors
      this.status = 'unloaded'
      constructed.push({ family, descriptors })
    }
    async load() {
      this.status = 'loaded'
      return this
    }
  }

  const mockDoc = {
    documentElement: { style: { setProperty: (k, v) => props.set(k, v) } },
    head: { append: () => {} },
    getElementById: () => null,
    fonts: {
      add: (face) => fontSet.add(face),
      [Symbol.iterator]: () => fontSet[Symbol.iterator](),
      // 镜像 Chromium：document.fonts.check 对未注册字体也会返回 true，验证 hasLoadedFontFace 不误判
      check: () => true,
    },
  }

  globalThis.FontFace = ChromiumLikeFontFace
  try {
    await withWindow({}, mockDoc, async () => {
      const dummyBytes = new Uint8Array([0, 1, 0, 0])
      assert.equal(await platform.registerFontFace('LXGW WenKai Mono', dummyBytes), true)
      assert.equal(await platform.registerFontFace('JetBrains Mono', dummyBytes), true)
      assert.equal(
        await platform.registerFontFace('__FoolscapLatin__JetBrains Mono', dummyBytes, {
          unicodeRange: LATIN_UNICODE_RANGE,
        }),
        true,
      )

      // 绝不外包双引号
      assert.deepEqual(
        constructed.map((c) => c.family),
        ['LXGW WenKai Mono', 'JetBrains Mono', '__FoolscapLatin__JetBrains Mono'],
      )
      assert.equal(constructed[2].descriptors?.unicodeRange, LATIN_UNICODE_RANGE)

      // 1. 默认中文 + JetBrains Mono：命中未加引号的 __FoolscapLatin__JetBrains Mono
      applyFontPreference({
        cjk: { source: 'builtin', id: 'default-cjk', family: '', label: '' },
        latin: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
      })
      assert.match(props.get('--font-text'), /^"__FoolscapLatin__JetBrains Mono", 'Microsoft YaHei UI'/)

      // 2. 霞鹜文楷等宽 + 跟随中文字体：直接使用已注册的 LXGW WenKai Mono
      applyFontPreference({
        cjk: { source: 'managed', id: 'lxgw-wenkai-mono', family: 'LXGW WenKai Mono', label: '霞鹜文楷等宽' },
        latin: { source: 'follow', id: 'follow-cjk', family: '', label: '' },
      })
      assert.match(props.get('--font-text'), /^"LXGW WenKai Mono",/)

      // 3. 未注册的托管英文字体：即便 document.fonts.check 返回 true，也不误用不存在的隔离别名
      applyFontPreference({
        cjk: { source: 'builtin', id: 'default-cjk', family: '', label: '' },
        latin: { source: 'managed', id: 'ibm-plex-mono', family: 'IBM Plex Mono', label: 'IBM Plex Mono' },
      })
      assert.match(props.get('--font-text'), /^"IBM Plex Mono", 'Microsoft YaHei UI'/)
    })
  } finally {
    if (prevFontFace === undefined) delete globalThis.FontFace
    else globalThis.FontFace = prevFontFace
  }
})
