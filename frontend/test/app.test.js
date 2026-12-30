import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Text } from '@codemirror/state'
import { createCommands } from '../src/app/commands.js'
import { createDrafts } from '../src/app/drafts.js'
import { createFiles } from '../src/app/files.js'
import { createFonts } from '../src/app/fonts.js'
import { loadPreferences } from '../src/app/preferences.js'
import { createUpdater, resolveUpgradeFromVersion } from '../src/app/updater.js'
import { isDirty } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { DEFAULT_CJK_SLOT, DEFAULT_FONT_PREF, DEFAULT_LATIN_SLOT, FOLLOW_LATIN_SLOT, LATIN_UNICODE_RANGE, importedFontCssFamily } from '../src/core/fonts.js'
import { DEFAULT_CUSTOM_COLORS } from '../src/core/themes.js'
import { createWorkspace } from '../src/core/workspace.js'

/** 用内存代替系统，choice 是确认框里要点的按钮。 */
function setup({ choice = 'cancel', saveFile } = {}) {
  const storage = {}
  const saved = []
  const notices = []
  const platform = {
    load: async (key) => (key in storage ? JSON.parse(storage[key]) : null),
    store: async (key, value) => void (storage[key] = JSON.stringify(value)),
    readFiles: async (files) => files,
    saveFile: saveFile ?? (async (file) => {
      saved.push(file)
      return { name: file.name, path: `C:\\${file.name}` }
    }),
  }
  const notify = (message) => notices.push(message)
  const workspace = createWorkspace()
  const files = createFiles({ workspace, platform, confirm: async () => choice, notify })
  return { storage, saved, notices, platform, notify, workspace, files }
}

const file = (name, text, path = `C:\\${name}`) => ({ name, path, bytes: encode(text, 'utf-8', '\n') })
const type = (workspace, text) => workspace.update(workspace.active, { content: Text.of([text]) })

test('打开文件会替掉空白文档，重复打开只切换过去', async () => {
  const { workspace, files } = setup()
  workspace.addBlank()
  await files.openDropped([file('a.txt', '1'), file('b.txt', '2')])
  await files.openDropped([file('a.txt', '1')])
  assert.deepEqual(workspace.docs.map((doc) => doc.name), ['a.txt', 'b.txt'])
  assert.equal(workspace.active.name, 'a.txt')
})

test('关闭有改动的文档：取消则保留，不保存则丢弃，保存则写入', async () => {
  for (const [choice, remains, writes] of [['cancel', true, 0], ['discard', false, 0], ['save', false, 1]]) {
    const { workspace, files, saved } = setup({ choice })
    workspace.addBlank()
    type(workspace, '内容')
    const doc = workspace.active
    await files.close(doc)
    assert.equal(workspace.docs.includes(doc), remains, choice)
    assert.equal(saved.length, writes, choice)
  }
})

test('保存被取消或失败时，文档不关闭也不标为已保存', async () => {
  const failures = [async () => null, async () => { throw new Error('磁盘已满') }]
  for (const saveFile of failures) {
    const { workspace, files } = setup({ choice: 'save', saveFile })
    workspace.addBlank()
    type(workspace, '内容')
    const doc = workspace.active
    await files.close(doc).catch((error) => assert.equal(error.message, '磁盘已满'))
    assert.ok(workspace.docs.includes(doc))
    assert.equal(isDirty(doc), true)
  }
})

test('无法识别的文件拒绝保存', async () => {
  const { workspace, files, saved, notices } = setup()
  await files.openDropped([{ name: 'a.bin', path: null, bytes: Uint8Array.of(0x89, 0, 0xff, 0xff) }])
  await assert.rejects(files.save(workspace.active), /编码无法识别/)
  assert.equal(saved.length, 0)
  assert.equal(notices.length, 1)
})

test('草稿存下后能恢复，存不下时提示一次并在退出前拦住', async () => {
  const first = setup()
  const drafts = createDrafts(first)
  await drafts.restore()
  type(first.workspace, '草稿')
  await drafts.flush()

  const second = setup()
  second.storage.drafts = first.storage.drafts
  const restored = createDrafts(second)
  await restored.restore()
  assert.equal(second.workspace.active.content.toString(), '草稿')
  assert.equal(isDirty(second.workspace.active), true)
  assert.equal(restored.atRisk, false)

  second.platform.store = async () => { throw new Error('空间不足') }
  await restored.flush()
  await restored.flush()
  assert.equal(second.notices.length, 1)
  assert.equal(restored.atRisk, true)
})

test('偏好会存下，字号不超出范围', async () => {
  const { platform, storage } = setup()
  const preferences = await loadPreferences({ platform, onError: assert.fail })
  preferences.zoom(100)
  assert.equal(preferences.get('fontSize'), 32)
  preferences.zoom(0)
  preferences.toggle('wrap')
  assert.deepEqual(JSON.parse(storage.preferences), {
    theme: 'system',
    palette: 'foolscap',
    customColors: { ...DEFAULT_CUSTOM_COLORS },
    font: { ...DEFAULT_FONT_PREF },
    fontSize: 15,
    tabMode: 'multi',
    wrap: false,
    lineNumbers: true,
    autoPair: true,
    restoreSession: true,
    autoCheckUpdates: true,
    skippedVersion: '',
    lastSeenVersion: '',
    recentFiles: [],
    keybindings: {},
  })
})

test('#10 偏好增量合并（patchPreferences）与自定义快捷键（keybindings）校验隔离', async () => {
  const patches = []
  let diskPrefs = { theme: 'dark', fontSize: 16, wrap: true }
  const platform = {
    load: async () => ({ ...diskPrefs }),
    patchPreferences: async (delta) => {
      patches.push(delta)
      const next = { ...diskPrefs }
      for (const [k, v] of Object.entries(delta)) {
        if (k !== '__keybindingsPatch') next[k] = v
      }
      if (delta.__keybindingsPatch) {
        next.keybindings = { ...(next.keybindings ?? {}) }
        for (const [cmd, bind] of Object.entries(delta.__keybindingsPatch)) {
          if (bind === null) delete next.keybindings[cmd]
          else next.keybindings[cmd] = bind
        }
      }
      diskPrefs = next
      return { ...diskPrefs }
    },
    store: async () => assert.fail('具备 patchPreferences 时不应退回全量 store'),
  }
  const winA = await loadPreferences({ platform, onError: assert.fail })
  const winB = await loadPreferences({ platform, onError: assert.fail })

  // 窗口 A 仅改字号，窗口 B 仅改快捷键，二者互不覆盖对方修改的顶层键
  await winA.set('fontSize', 20)
  await winB.set('keybindings', { redPenMark: 'alt+r', save: 'ctrl+c', invalid: 'a', open: '' })

  assert.deepEqual(patches[0], { fontSize: 20 })
  assert.deepEqual(patches[1], { __keybindingsPatch: { redPenMark: 'alt+r', open: '' } })
  assert.equal(diskPrefs.fontSize, 20)
  assert.equal(diskPrefs.theme, 'dark')
  assert.deepEqual(diskPrefs.keybindings, { redPenMark: 'alt+r', open: '' })

  // get('keybindings') 返回独立浅拷贝，外部修改不污染内部状态
  const leaked = winB.get('keybindings')
  leaked.redPenMark = 'ctrl+z'
  assert.equal(winB.get('keybindings').redPenMark, 'alt+r')
})

test('偏好兼容旧存储与损坏字段，并校验 palette 与 customColors 写入', async () => {
  // 旧版存储缺少 palette 和 customColors，读取后自动补齐默认值
  const legacy = setup()
  legacy.storage.preferences = JSON.stringify({ theme: 'dark', fontSize: 18, wrap: false, lineNumbers: false })
  const legacyPrefs = await loadPreferences({ platform: legacy.platform, onError: assert.fail })
  assert.equal(legacyPrefs.hasSaved, true)
  assert.equal(legacyPrefs.hadLastSeenVersion, false)
  assert.equal(legacyPrefs.get('theme'), 'dark')
  assert.equal(legacyPrefs.get('palette'), 'foolscap')
  assert.deepEqual(legacyPrefs.get('customColors'), DEFAULT_CUSTOM_COLORS)
  assert.equal(legacyPrefs.get('fontSize'), 18)
  assert.equal(legacyPrefs.get('autoCheckUpdates'), true)
  assert.equal(legacyPrefs.get('skippedVersion'), '')
  assert.equal(legacyPrefs.get('lastSeenVersion'), '')

  // 损坏字段回退到安全默认值，合法部分保留并规范化
  const corrupt = setup()
  corrupt.storage.preferences = JSON.stringify({
    theme: 'neon',
    palette: 'unknown',
    customColors: { paper: ' #FFF ', ink: 'not-hex', accent: '2f7a5c' },
    fontSize: 999,
    wrap: 'yes',
    lineNumbers: null,
    autoCheckUpdates: 'yes',
    skippedVersion: 123,
    lastSeenVersion: 456,
  })
  const corruptPrefs = await loadPreferences({ platform: corrupt.platform, onError: assert.fail })
  assert.equal(corruptPrefs.get('theme'), 'system')
  assert.equal(corruptPrefs.get('palette'), 'foolscap')
  assert.deepEqual(corruptPrefs.get('customColors'), {
    paper: '#ffffff',
    ink: DEFAULT_CUSTOM_COLORS.ink,
    accent: '#2f7a5c',
  })
  assert.equal(corruptPrefs.get('fontSize'), 32)
  assert.equal(corruptPrefs.get('wrap'), true)
  assert.equal(corruptPrefs.get('lineNumbers'), true)
  assert.equal(corruptPrefs.get('autoCheckUpdates'), true)
  assert.equal(corruptPrefs.get('skippedVersion'), '')
  assert.equal(corruptPrefs.get('lastSeenVersion'), '')

  // 读取抛错时上报 onError 并回退到默认偏好
  const errors = []
  const broken = setup()
  broken.platform.load = async () => { throw new SyntaxError('Unexpected token') }
  const brokenPrefs = await loadPreferences({ platform: broken.platform, onError: (error) => errors.push(error) })
  assert.equal(errors.length, 1)
  assert.equal(brokenPrefs.get('palette'), 'foolscap')

  // set 校验 palette 和 customColors；update 原子写入只触发一次通知与落盘
  const fresh = setup()
  let storeCalls = 0
  const baseStore = fresh.platform.store
  fresh.platform.store = async (key, value) => {
    storeCalls += 1
    return baseStore(key, value)
  }
  const prefs = await loadPreferences({ platform: fresh.platform, onError: assert.fail })
  assert.equal(prefs.hasSaved, false)
  assert.equal(prefs.hadLastSeenVersion, false)
  const seen = []
  prefs.subscribe((values) => seen.push(values))
  assert.equal(seen.length, 1)

  prefs.set('palette', 'ivory')
  assert.equal(prefs.get('palette'), 'ivory')
  prefs.set('palette', 'not-a-palette')
  assert.equal(prefs.get('palette'), 'ivory')
  prefs.set('customColors', 'not-an-object')
  assert.deepEqual(prefs.get('customColors'), DEFAULT_CUSTOM_COLORS)

  const storesBefore = storeCalls
  const seenBefore = seen.length
  prefs.update({
    palette: 'custom',
    customColors: { paper: '#181818', ink: '#ECECEC', accent: '7bc6a4' },
  })
  assert.equal(storeCalls, storesBefore + 1)
  assert.equal(seen.length, seenBefore + 1)
  assert.equal(prefs.get('palette'), 'custom')
  assert.deepEqual(prefs.get('customColors'), { paper: '#181818', ink: '#ececec', accent: '#7bc6a4' })
  assert.equal(JSON.parse(fresh.storage.preferences).palette, 'custom')

  // 外部修改 get('customColors') 返回值不会污染内部状态
  const leaked = prefs.get('customColors')
  leaked.paper = '#000000'
  assert.equal(prefs.get('customColors').paper, '#181818')

  // lastSeenVersion 正常读写并自动修剪空白
  prefs.set('lastSeenVersion', ' 0.2.0 ')
  assert.equal(prefs.get('lastSeenVersion'), '0.2.0')
  prefs.set('lastSeenVersion', 999)
  assert.equal(prefs.get('lastSeenVersion'), '0.2.0')

  // font 偏好校验、双槽深拷贝隔离、旧版单槽迁移与默认回退
  prefs.set('font', { source: 'system', family: 'Microsoft YaHei', label: '微软雅黑' })
  assert.deepEqual(prefs.get('font'), {
    cjk: { source: 'system', id: 'Microsoft YaHei', family: 'Microsoft YaHei', label: '微软雅黑' },
    latin: { ...FOLLOW_LATIN_SLOT },
  })
  const leakedFont = prefs.get('font')
  leakedFont.cjk.family = 'Tampered'
  assert.equal(prefs.get('font').cjk.family, 'Microsoft YaHei')
  prefs.set('font', {
    cjk: { source: 'managed', id: 'lxgw-wenkai-mono' },
    latin: { source: 'managed', id: 'jetbrains-mono' },
  })
  assert.equal(prefs.get('font').cjk.id, 'lxgw-wenkai-mono')
  assert.equal(prefs.get('font').latin.id, 'jetbrains-mono')
  prefs.set('font', 'invalid')
  assert.equal(prefs.get('font').cjk.id, 'lxgw-wenkai-mono')
  prefs.set('font', { source: 'managed', id: 'unknown-font' })
  assert.deepEqual(prefs.get('font'), DEFAULT_FONT_PREF)
})

test('快捷键不重复，查找和跳转到行前会退出阅读模式，打印与恢复标签命令正常接通', async () => {
  const context = setup()
  const searches = []
  let goToLineCalls = 0
  let printCalls = 0
  const preferences = await loadPreferences({ platform: context.platform, onError: assert.fail })
  const commands = createCommands({
    ...context,
    preferences,
    openSearch: (withReplace) => searches.push(withReplace),
    openGoToLine: () => { goToLineCalls++ },
    printPage: () => { printCalls++ },
  })
  const keys = Object.values(commands).flatMap((command) => command.keys ?? [])
  assert.equal(new Set(keys).size, keys.length)

  context.workspace.addBlank()
  assert.equal(commands.reopenClosed.disabled(), true)
  commands.reading.run()
  assert.equal(commands.reading.checked(), true)
  commands.replace.run()
  assert.equal(commands.reading.checked(), false)
  assert.deepEqual(searches, [true])

  commands.reading.run()
  assert.equal(commands.reading.checked(), true)
  commands.goToLine.run()
  assert.equal(commands.reading.checked(), false)
  assert.equal(goToLineCalls, 1)

  commands.print.run()
  assert.equal(printCalls, 1)

  assert.equal(commands.autoPair.checked(), true)
  commands.autoPair.run()
  assert.equal(commands.autoPair.checked(), false)
  assert.equal(preferences.get('autoPair'), false)

  assert.equal(commands.restoreSession.checked(), true)
  commands.restoreSession.run()
  assert.equal(commands.restoreSession.checked(), false)
  assert.equal(preferences.get('restoreSession'), false)
})

test('外部修改冲突时先询问用户：取消则中止，仍然保存则强制覆盖并更新修改时间', async () => {
  const prompts = []
  const calls = []
  const saveFile = async (request) => {
    calls.push(request)
    if (!request.force) return { name: request.name, path: request.path, modTime: 200, conflict: true }
    return { name: request.name, path: request.path, modTime: 300, conflict: false }
  }

  // 用户点取消
  const cancelled = setup({ saveFile })
  const cancelFiles = createFiles({
    ...cancelled,
    confirm: async (dialog) => {
      prompts.push(dialog)
      return 'cancel'
    },
  })
  cancelFiles.openLoaded([{ ...file('note.txt', '初版'), modTime: 100 }])
  type(cancelled.workspace, '本地修改')
  assert.equal(await cancelFiles.save(cancelled.workspace.active), false)
  assert.equal(isDirty(cancelled.workspace.active), true)
  assert.equal(cancelled.workspace.active.modTime, 100)
  assert.equal(prompts[0].title, '“note.txt”已被其他程序修改')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].expectedModTime, 100)
  assert.equal(calls[0].force, false)

  // 用户选仍然保存
  calls.length = 0
  const forced = setup({ saveFile })
  const forceFiles = createFiles({ ...forced, confirm: async () => 'overwrite' })
  forceFiles.openLoaded([{ ...file('note.txt', '初版'), modTime: 100 }])
  type(forced.workspace, '本地修改')
  assert.equal(await forceFiles.save(forced.workspace.active), true)
  assert.equal(isDirty(forced.workspace.active), false)
  assert.equal(forced.workspace.active.modTime, 300)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].force, true)
  assert.equal(calls[1].saveAs, false)
})

test('恢复草稿时：无改动文件从磁盘重读并保留固定语言与阅读状态，已删除文件提示并跳过', async () => {
  const first = setup()
  const firstDrafts = createDrafts(first)
  await firstDrafts.restore()
  first.files.openLoaded([
    { ...file('gone.txt', '将被删'), modTime: 10 },
    { ...file('clean.txt', '# 标题'), modTime: 20 },
    { ...file('dirty.txt', '原稿'), modTime: 30 },
  ])
  const [, cleanDoc, dirtyDoc] = first.workspace.docs
  first.workspace.update(cleanDoc, { language: 'Markdown', languagePinned: true, reading: true })
  first.workspace.update(dirtyDoc, { content: Text.of(['未保存草稿']) })
  first.workspace.activate(cleanDoc)
  await firstDrafts.flush()

  const second = setup()
  second.storage.drafts = first.storage.drafts
  second.platform.readFileByPath = async (path) => {
    if (path === 'C:\\gone.txt') return null
    if (path === 'C:\\clean.txt') return { ...file('clean.txt', '# 磁盘新内容'), modTime: 99 }
    throw new Error(`不应重读有改动的草稿：${path}`)
  }
  const secondDrafts = createDrafts(second)
  await secondDrafts.restore()

  assert.deepEqual(second.notices, ['找不到“gone.txt”，文件可能已被移动或删除。'])
  assert.deepEqual(second.workspace.docs.map((doc) => doc.name), ['clean.txt', 'dirty.txt'])
  assert.equal(second.workspace.active.name, 'clean.txt')
  assert.equal(second.workspace.active.content.toString(), '# 磁盘新内容')
  assert.equal(second.workspace.active.modTime, 99)
  assert.equal(second.workspace.active.language, 'Markdown')
  assert.equal(second.workspace.active.languagePinned, true)
  assert.equal(second.workspace.active.reading, true)
  assert.equal(second.workspace.docs[1].content.toString(), '未保存草稿')
  assert.equal(isDirty(second.workspace.docs[1]), true)

  // 所有干净文件都已不存在时，自动补一个空白文档
  const third = setup()
  third.storage.drafts = JSON.stringify({
    docs: [{ name: 'only.txt', path: 'C:\\only.txt', encoding: 'utf-8', eol: '\r\n', language: null, languagePinned: false, reading: false, text: '旧', dirty: false }],
    active: 0,
  })
  third.platform.readFileByPath = async () => null
  await createDrafts(third).restore()
  assert.equal(third.workspace.docs.length, 1)
  assert.equal(third.workspace.active.name, '未命名')
})

test('命令行与第二实例按路径打开文件：替掉空白页并忽略 Windows 盘符大小写去重', async () => {
  const context = setup()
  context.platform.readFilesByPaths = async (paths) => paths.map((p) => file(p.split('\\').at(-1), `内容:${p}`, p))
  context.workspace.addBlank()

  await context.files.openPaths(['C:\\ first.txt', 'D:\\中文 空格.md'])
  assert.deepEqual(context.workspace.docs.map((doc) => doc.name), [' first.txt', '中文 空格.md'])
  assert.equal(context.workspace.active.name, '中文 空格.md')

  await context.files.openPaths(['c:\\ first.txt'])
  assert.equal(context.workspace.docs.length, 2)
  assert.equal(context.workspace.active.path, 'C:\\ first.txt')

  // Windows 正反斜杠混用时同样识别为同一路径，不重复开标签
  await context.files.openPaths(['d:/中文 空格.md'])
  assert.equal(context.workspace.docs.length, 2)
  assert.equal(context.workspace.active.path, 'D:\\中文 空格.md')
})

test('恢复草稿时遇到损坏 JSON 或单文件读取抛错，提示用户并继续完成启动', async () => {
  // 1. drafts.json 解析抛错时不阻塞启动，自动补空白文档
  const brokenJson = setup()
  brokenJson.platform.load = async () => { throw new SyntaxError('Unexpected token') }
  await createDrafts(brokenJson).restore()
  assert.equal(brokenJson.workspace.docs.length, 1)
  assert.equal(brokenJson.workspace.active.name, '未命名')
  assert.deepEqual(brokenJson.notices, ['无法恢复上次的草稿，已新建空白文档。'])

  // 2. 单个干净文件读取抛错（如超 100 MB 或无权限）只跳过该文件，其余标签照常恢复
  const partialFail = setup()
  partialFail.storage.drafts = JSON.stringify({
    docs: [
      { name: 'huge.log', path: 'C:\\huge.log', encoding: 'utf-8', eol: '\n', language: null, languagePinned: false, reading: false, text: '', dirty: false },
      { name: 'ok.txt', path: 'C:\\ok.txt', encoding: 'utf-8', eol: '\n', language: null, languagePinned: false, reading: false, text: '', dirty: false },
    ],
    active: 1,
  })
  partialFail.platform.readFileByPath = async (path) => {
    if (path === 'C:\\huge.log') throw new Error('文件超过 100 MB，暂不支持打开。')
    return { ...file('ok.txt', '正常内容'), modTime: 42 }
  }
  await createDrafts(partialFail).restore()
  assert.deepEqual(partialFail.notices, ['文件超过 100 MB，暂不支持打开。'])
  assert.deepEqual(partialFail.workspace.docs.map((doc) => doc.name), ['ok.txt'])
  assert.equal(partialFail.workspace.active.content.toString(), '正常内容')
})

test('桌面端自动保留草稿时，干净的磁盘文件不重复写入正文，脏文件与无路径文件完整保留', async () => {
  const desktop = setup()
  desktop.platform.readFileByPath = async () => null
  const drafts = createDrafts(desktop)
  await drafts.restore()
  desktop.files.openLoaded([
    { ...file('clean.log', '一大段无需重复落盘的正文'), modTime: 10 },
    { ...file('dirty.txt', '原文'), modTime: 20 },
  ])
  desktop.workspace.update(desktop.workspace.docs[1], { content: Text.of(['未保存的新正文']) })
  desktop.workspace.addBlank()
  desktop.workspace.update(desktop.workspace.active, { content: Text.of(['未命名随手记']) })
  await drafts.flush()

  const storedDesktop = JSON.parse(desktop.storage.drafts)
  assert.equal(storedDesktop.docs[0].text, '')
  assert.equal(storedDesktop.docs[0].dirty, false)
  assert.equal(storedDesktop.docs[1].text, '未保存的新正文')
  assert.equal(storedDesktop.docs[1].dirty, true)
  assert.equal(storedDesktop.docs[2].text, '未命名随手记')

  // 浏览器模式（无 readFileByPath）仍保留干净文件的完整正文
  const browser = setup()
  const browserDrafts = createDrafts(browser)
  await browserDrafts.restore()
  browser.files.openLoaded([file('clean.txt', '浏览器需要保留正文', null)])
  await browserDrafts.flush()
  const storedBrowser = JSON.parse(browser.storage.drafts)
  assert.equal(storedBrowser.docs[0].text, '浏览器需要保留正文')
})

test('自动更新流程：覆盖无更新、跳过版本、UAC 取消、更新落盘并关闭，以及静默启动错误抑制', async () => {
  const newRelease = {
    hasUpdate: true,
    currentVersion: '0.2.1',
    latestVersion: '0.2.2',
    assetUrl: 'https://github.com/git-yafaya/foolscap/releases/download/v0.2.2/foolscap-0.2.2-amd64-installer.exe',
  }

  // 1. 不支持更新的环境：手动提示，静默无声
  {
    const ctx = setup()
    const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })
    const updater = createUpdater({
      platform: { canUpdate: () => false },
      preferences,
      drafts: { flush: async () => {} },
      confirm: async () => assert.fail('不应弹窗'),
      notify: ctx.notify,
    })
    assert.equal(await updater.checkNow({ manual: false }), false)
    assert.deepEqual(ctx.notices, [])
    assert.equal(await updater.checkNow({ manual: true }), false)
    assert.deepEqual(ctx.notices, ['当前环境不支持自动更新。'])
    assert.equal(updater.scheduleStartupCheck(), null)
  }

  // 2. 已是最新版本：手动提示当前版本，静默不打扰
  {
    const ctx = setup()
    const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => ({ hasUpdate: false, currentVersion: '0.2.1', latestVersion: '0.2.1' }),
      },
      preferences,
      drafts: { flush: async () => {} },
      confirm: async () => assert.fail('已是最新不应弹窗'),
      notify: ctx.notify,
    })
    await updater.checkNow({ manual: false })
    assert.deepEqual(ctx.notices, [])
    await updater.checkNow({ manual: true })
    assert.deepEqual(ctx.notices, ['当前已是最新版本（v0.2.1）。'])
  }

  // 3. 跳过此版：写入 skippedVersion，后续静默检查不再提示，但手动检查仍可弹出
  {
    const ctx = setup()
    const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })
    const dialogs = []
    let choice = 'skip'
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadAndApplyUpdate: async () => assert.fail('跳过时不应下载'),
      },
      preferences,
      drafts: { flush: async () => assert.fail('跳过时不应落盘') },
      confirm: async (dialog) => {
        dialogs.push(dialog)
        return choice
      },
      notify: ctx.notify,
    })
    await updater.checkNow({ manual: false })
    assert.equal(dialogs.length, 1)
    assert.equal(dialogs[0].title, '发现新版本 v0.2.2')
    assert.equal(preferences.get('skippedVersion'), '0.2.2')

    // 静默再次检查被跳过
    await updater.checkNow({ manual: false })
    assert.equal(dialogs.length, 1)

    // 手动检查仍可弹窗（点稍后则保持不下载）
    choice = 'cancel'
    await updater.checkNow({ manual: true })
    assert.equal(dialogs.length, 2)
  }

  // 4. 立即更新但 UAC 取消：先刷草稿、不关闭窗口并提示已取消
  {
    const ctx = setup()
    const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })
    const steps = []
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadAndApplyUpdate: async (info) => {
          steps.push(`download:${info.latestVersion}`)
          return false
        },
        confirmClose: async () => { steps.push('close') },
      },
      preferences,
      drafts: { flush: async () => { steps.push('flush') } },
      confirm: async () => 'update',
      notify: ctx.notify,
    })
    assert.equal(await updater.checkNow({ manual: true }), false)
    assert.deepEqual(steps, ['flush', 'download:0.2.2'])
    assert.deepEqual(ctx.notices, ['正在下载更新 v0.2.2…', '已取消安装更新。'])
  }

  // 5. 立即更新且 UAC 通过：严格按 flush -> downloadAndApplyUpdate -> 再次 flush -> confirmClose 顺序执行
  {
    const ctx = setup()
    const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })
    const steps = []
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadAndApplyUpdate: async (info) => {
          steps.push(`download:${info.latestVersion}`)
          return true
        },
        confirmClose: async () => { steps.push('close') },
      },
      preferences,
      drafts: { flush: async () => { steps.push('flush') } },
      confirm: async () => 'update',
      notify: ctx.notify,
    })
    assert.equal(await updater.checkNow({ manual: true }), true)
    assert.deepEqual(steps, ['flush', 'download:0.2.2', 'flush', 'close'])
    assert.deepEqual(ctx.notices, ['正在下载更新 v0.2.2…'])
  }

  // 6. 静默启动检查遇网络错误静默吞掉；手动检查将错误抛出交由 guard 提示
  {
    const ctx = setup()
    const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => { throw new Error('无法连接更新服务器') },
      },
      preferences,
      drafts: { flush: async () => {} },
      confirm: async () => assert.fail('报错不应弹窗'),
      notify: ctx.notify,
      startupDelay: 5,
    })
    assert.equal(await updater.checkNow({ manual: false }), false)
    assert.deepEqual(ctx.notices, [])
    await assert.rejects(updater.checkNow({ manual: true }), /无法连接更新服务器/)

    // 关闭 autoCheckUpdates 时不安排启动检查
    preferences.set('autoCheckUpdates', false)
    assert.equal(updater.scheduleStartupCheck(), null)

    // 开启时安排定时器并在到期后静默执行
    preferences.set('autoCheckUpdates', true)
    const timer = updater.scheduleStartupCheck()
    assert.ok(timer)
    clearTimeout(timer)
  }

  // 7. 自定义 promptUpdate 回调优先于 confirm，且缺省当前版本回退到 0.8.2
  {
    const ctx = setup()
    const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })
    const seenInfo = []
    const steps = []
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadAndApplyUpdate: async () => {
          steps.push('download')
          return true
        },
        confirmClose: async () => { steps.push('close') },
      },
      preferences,
      drafts: { flush: async () => { steps.push('flush') } },
      confirm: async () => assert.fail('提供 promptUpdate 时不应回退到 confirm'),
      promptUpdate: async (info) => {
        seenInfo.push(info)
        return 'update'
      },
      notify: ctx.notify,
    })
    assert.equal(await updater.checkNow({ manual: true }), true)
    assert.equal(seenInfo.length, 1)
    assert.equal(seenInfo[0].latestVersion, '0.2.2')
    assert.deepEqual(steps, ['flush', 'download', 'flush', 'close'])

    const fallbackCtx = setup()
    const fallbackUpdater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => ({ hasUpdate: false }),
      },
      preferences,
      drafts: { flush: async () => {} },
      confirm: async () => 'cancel',
      notify: fallbackCtx.notify,
    })
    await fallbackUpdater.checkNow({ manual: true })
    assert.deepEqual(fallbackCtx.notices, ['当前已是最新版本（v0.8.2）。'])
  }
})

test('升级后自动弹出更新内容判定：覆盖 lastSeenVersion、安装器 PreviousVersion、旧版偏好与全新安装', async () => {
  // 1. 已有 lastSeenVersion 且低于当前版本 -> 返回旧版本
  assert.equal(
    resolveUpgradeFromVersion({ currentVersion: '0.4.0', lastSeenVersion: '0.3.0', previousVersion: '0.2.0', hasSaved: true }),
    '0.3.0',
  )
  // 同版本或降级不重复弹出（即使注册表里仍保留 PreviousVersion）
  assert.equal(
    resolveUpgradeFromVersion({ currentVersion: '0.3.0', lastSeenVersion: '0.3.0', previousVersion: '0.2.0', hasSaved: true }),
    '',
  )
  assert.equal(
    resolveUpgradeFromVersion({ currentVersion: '0.3.0', lastSeenVersion: '0.4.0', previousVersion: '0.2.0', hasSaved: true }),
    '',
  )

  // 2. 从无 lastSeenVersion 的旧版升级，安装器写入了 PreviousVersion -> 优先使用安装器记录
  assert.equal(
    resolveUpgradeFromVersion({ currentVersion: '0.3.0', lastSeenVersion: '', previousVersion: 'v0.2.0', hasSaved: false }),
    '0.2.0',
  )
  // 安装器记录版本不低于当前版本时忽略
  assert.equal(
    resolveUpgradeFromVersion({ currentVersion: '0.3.0', lastSeenVersion: '', previousVersion: '0.3.0', hasSaved: false }),
    '',
  )

  // 3. 从 <=0.2.0 升级，无 lastSeenVersion 且无安装器记录，但存在历史 preferences.json -> 回退内置上一版
  assert.equal(
    resolveUpgradeFromVersion({ currentVersion: '0.3.0', lastSeenVersion: '', previousVersion: '', hasSaved: true }),
    '0.2.0',
  )

  // 4. 全新安装：无 lastSeenVersion、无 PreviousVersion、无历史偏好 -> 静默不弹窗
  assert.equal(
    resolveUpgradeFromVersion({ currentVersion: '0.3.0', lastSeenVersion: '', previousVersion: '', hasSaved: false }),
    '',
  )

  // 校验 loadPreferences 在已保存 lastSeenVersion 时正确标记 hadLastSeenVersion
  const withSeen = setup()
  withSeen.storage.preferences = JSON.stringify({ theme: 'light', lastSeenVersion: '0.3.0' })
  const loaded = await loadPreferences({ platform: withSeen.platform, onError: assert.fail })
  assert.equal(loaded.hasSaved, true)
  assert.equal(loaded.hadLastSeenVersion, true)
})

test('字体协调器：双槽预加载、拉丁 unicode-range 双重注册、未下载确认、智能搭配与单槽回退', async () => {
  const ctx = setup()
  ctx.storage.preferences = JSON.stringify({
    font: {
      cjk: { source: 'imported', id: 'imp-1', family: 'LocalFont', label: '本地字体' },
      latin: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
    },
  })
  const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })

  const registered = []
  const confirms = []
  let confirmChoice = 'cancel'
  let downloadCalls = 0
  let cacheLoadCalls = 0
  const removedIds = []
  const state = {
    downloadedIds: ['jetbrains-mono'],
    imported: [{ id: 'imp-1', label: '本地字体', family: 'LocalFont', format: 'truetype' }],
  }

  const fontPlatform = {
    getFontsState: async () => state,
    loadCachedFont: async (source, id) => {
      cacheLoadCalls++
      if (source === 'managed' && id === 'jetbrains-mono') {
        return { id, family: 'JetBrains Mono', format: 'woff2', base64Data: 'AAAA' }
      }
      if (source === 'imported' && id === 'imp-1') {
        return { id, label: '本地字体', family: 'LocalFont', format: 'truetype', base64Data: 'BBBB' }
      }
      return null
    },
    downloadManagedFont: async (id) => {
      downloadCalls++
      return { id, label: '霞鹜文楷等宽', family: 'LXGW WenKai Mono', format: 'truetype', base64Data: 'CCCC' }
    },
    importLocalFont: async () => ({ id: 'imp-2', label: '思源宋体', family: 'Source Han Serif', format: 'opentype', base64Data: 'DDDD' }),
    removeImportedFont: async (id) => { removedIds.push(id) },
    listSystemFonts: async () => ['Cascadia Mono', 'Microsoft YaHei UI'],
    registerFontFace: async (family, bin, opts) => {
      registered.push({ family, bin, unicodeRange: opts?.unicodeRange ?? '' })
      return true
    },
  }

  const fonts = createFonts({
    platform: fontPlatform,
    preferences,
    confirm: async (dialog) => {
      confirms.push(dialog)
      return confirmChoice
    },
    notify: ctx.notify,
  })

  // 1. 启动同时预加载 cjk 与 latin 两个槽位，并分别注册完整字体与 LATIN_UNICODE_RANGE 隔离别名
  await fonts.init()
  assert.equal(fonts.isDownloaded('jetbrains-mono'), true)
  assert.equal(fonts.isDownloaded('lxgw-wenkai-mono'), false)
  assert.equal(cacheLoadCalls, 2)
  assert.ok(registered.some((r) => r.family === importedFontCssFamily('imp-1') && r.unicodeRange === ''))
  assert.ok(registered.some((r) => r.family === '__FoolscapLatin__JetBrains Mono' && r.unicodeRange === LATIN_UNICODE_RANGE))

  // 2. 选择未下载字体：用户点取消 -> 不下载、不修改偏好
  assert.equal(await fonts.selectManagedFont('lxgw-wenkai-mono'), false)
  assert.equal(confirms.length, 1)
  assert.match(confirms[0].title, /霞鹜文楷等宽/)
  assert.match(confirms[0].message, /SIL OFL 1\.1/)
  assert.equal(downloadCalls, 0)
  assert.equal(preferences.get('font').latin.id, 'jetbrains-mono')

  // 3. 确认下载霞鹜文楷等宽：写入 cjk 槽位并自动保留已有英文字体 JetBrains Mono！
  confirmChoice = 'download'
  assert.equal(await fonts.selectManagedFont('lxgw-wenkai-mono'), true)
  assert.equal(downloadCalls, 1)
  assert.equal(fonts.isDownloaded('lxgw-wenkai-mono'), true)
  assert.equal(preferences.get('font').cjk.id, 'lxgw-wenkai-mono')
  assert.equal(preferences.get('font').latin.id, 'jetbrains-mono')

  // 4. ensureManagedFont 在自定义弹窗中重复调用已缓存字体时不再弹窗下载
  const ensured = await fonts.ensureManagedFont('lxgw-wenkai-mono')
  assert.equal(ensured.family, 'LXGW WenKai Mono')
  assert.equal(confirms.length, 2)
  assert.equal(downloadCalls, 1)

  // 5. 切回默认后，单选等宽中文楷体会让英文跟随中文；再选 JetBrains Mono 则组成双槽搭配
  fonts.selectDefault()
  assert.deepEqual(preferences.get('font'), DEFAULT_FONT_PREF)
  assert.equal(await fonts.selectManagedFont('lxgw-wenkai-mono'), true)
  assert.equal(preferences.get('font').cjk.id, 'lxgw-wenkai-mono')
  assert.equal(preferences.get('font').latin.source, 'follow')
  assert.equal(await fonts.selectManagedFont('jetbrains-mono'), true)
  assert.equal(preferences.get('font').cjk.id, 'lxgw-wenkai-mono')
  assert.equal(preferences.get('font').latin.id, 'jetbrains-mono')

  // 6. 导入本地字体并移除当前激活在 cjk 槽位的导入字体 -> 仅重置 cjk 槽位，保留 latin 槽位
  const added = await fonts.importLocalFont()
  assert.deepEqual(added, { id: 'imp-2', label: '思源宋体', family: 'Source Han Serif', format: 'opentype' })
  preferences.set('font', {
    cjk: { source: 'imported', id: 'imp-2', family: 'Source Han Serif', label: '思源宋体' },
    latin: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
  })
  await fonts.removeImportedFont('imp-2')
  assert.deepEqual(removedIds, ['imp-2'])
  assert.deepEqual(preferences.get('font').cjk, DEFAULT_CJK_SLOT)
  assert.equal(preferences.get('font').latin.id, 'jetbrains-mono')

  // 7. 若仅 latin 槽位缓存丢失，init() 只回退 latin 槽位，保留有效的 cjk 槽位
  preferences.set('font', {
    cjk: { source: 'imported', id: 'imp-1', family: 'LocalFont', label: '本地字体' },
    latin: { source: 'managed', id: 'ibm-plex-mono', family: 'IBM Plex Mono', label: 'IBM Plex Mono' },
  })
  await fonts.init()
  assert.equal(preferences.get('font').cjk.id, 'imp-1')
  assert.deepEqual(preferences.get('font').latin, DEFAULT_LATIN_SLOT)
})

test('未保存新文档 Ctrl+S 与另存为按当前语言自动匹配标准后缀', async () => {
  // 1. 新建空白文档默认 Markdown -> 未命名.md
  const ctx1 = setup()
  ctx1.workspace.addBlank()
  type(ctx1.workspace, '# 标题')
  assert.equal(await ctx1.files.save(ctx1.workspace.active), true)
  assert.equal(ctx1.saved[0].name, '未命名.md')

  // 2. 切换为 Lua / Python / 纯文本 -> 未命名.lua / 未命名.py / 未命名.txt
  for (const [language, expectedName] of [['Lua', '未命名.lua'], ['Python', '未命名.py'], [null, '未命名.txt']]) {
    const ctx = setup()
    ctx.workspace.addBlank()
    ctx.workspace.update(ctx.workspace.active, { language, languagePinned: true })
    assert.equal(await ctx.files.save(ctx.workspace.active), true)
    assert.equal(ctx.saved[0].name, expectedName, String(language))
  }

  // 3. 浏览器打开的无路径 Dockerfile 未切语言时不加 .txt；切为 Lua 后改为 Dockerfile.lua
  const ctxBrowser = setup()
  ctxBrowser.files.openLoaded([{ name: 'Dockerfile', path: null, bytes: encode('FROM alpine\n', 'utf-8', '\n') }])
  assert.equal(await ctxBrowser.files.save(ctxBrowser.workspace.active), true)
  assert.equal(ctxBrowser.saved[0].name, 'Dockerfile')
  const ctxBrowserSwitch = setup()
  ctxBrowserSwitch.files.openLoaded([{ name: 'notes.txt', path: null, bytes: encode('print(1)\n', 'utf-8', '\n') }])
  ctxBrowserSwitch.workspace.update(ctxBrowserSwitch.workspace.active, { language: 'Lua', languagePinned: true })
  assert.equal(await ctxBrowserSwitch.files.save(ctxBrowserSwitch.workspace.active), true)
  assert.equal(ctxBrowserSwitch.saved[0].name, 'notes.lua')

  // 4. 已有文件“另存为”：语言不匹配时自动改建议后缀，已匹配的多后缀（如 config.yml）保持原名
  const ctxSaveAs = setup()
  ctxSaveAs.files.openLoaded([file('notes.txt', 'return 1'), file('config.yml', 'a: 1')])
  const [notesDoc, yamlDoc] = ctxSaveAs.workspace.docs
  ctxSaveAs.workspace.update(notesDoc, { language: 'Lua', languagePinned: true })
  ctxSaveAs.workspace.update(yamlDoc, { language: 'YAML', languagePinned: true })
  assert.equal(await ctxSaveAs.files.save(notesDoc, { saveAs: true }), true)
  assert.equal(ctxSaveAs.saved[0].name, 'notes.lua')
  assert.equal(ctxSaveAs.saved[0].saveAs, true)
  assert.equal(ctxSaveAs.saved[0].renameTo, undefined)
  assert.equal(await ctxSaveAs.files.save(yamlDoc, { saveAs: true }), true)
  assert.equal(ctxSaveAs.saved[1].name, 'config.yml')
})

test('已保存文件手动切换语言后 Ctrl+S：重命名、同名覆盖防护、冲突联动、保持原名不再打扰与前导点文件保护', async () => {
  // 1. 选择“重命名并保存”且目标已存在 -> 先弹出覆盖确认，点“取消”中止，点“覆盖”才写入 renameTo + overwriteDest
  const prompts = []
  const requests = []
  let answers = []
  const platform = {
    load: async () => null,
    store: async () => {},
    readFiles: async (f) => f,
    saveFile: async (req) => {
      requests.push(req)
      if (req.renameTo && !req.overwriteDest) {
        return { name: req.renameTo, path: `C:\\dir\\${req.renameTo}`, destExists: true }
      }
      const finalName = req.renameTo || req.name
      return { name: finalName, path: `C:\\dir\\${finalName}`, modTime: 500, conflict: false, destExists: false }
    },
  }
  const workspace = createWorkspace()
  const files = createFiles({
    workspace,
    platform,
    confirm: async (dialog) => {
      prompts.push(dialog)
      return answers.shift() ?? 'cancel'
    },
    notify: () => {},
  })

  files.openLoaded([{ name: 'note.txt', path: 'C:\\dir\\note.txt', bytes: encode('print(1)', 'utf-8', '\n'), modTime: 100 }])
  const doc = workspace.active
  workspace.update(doc, { language: 'Lua', languagePinned: true })

  // 1a. 重命名弹窗点取消：完全不调用 saveFile
  answers = ['cancel']
  assert.equal(await files.save(doc), false)
  assert.equal(requests.length, 0)
  assert.equal(prompts[0].title, '是否将文件后缀改为 .lua？')
  assert.match(prompts[0].message, /“Lua”.*“note\.txt”.*“note\.lua”/)

  // 1b. 点重命名 -> 命中 destExists -> 覆盖弹窗点取消：不覆写也不改文档名
  prompts.length = 0
  answers = ['rename', 'cancel']
  assert.equal(await files.save(doc), false)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].renameTo, 'note.lua')
  assert.equal(requests[0].overwriteDest, false)
  assert.equal(prompts[1].title, '“note.lua”已存在')
  assert.equal(doc.name, 'note.txt')

  // 1c. 点重命名 -> 命中 destExists -> 点覆盖：携带 overwriteDest: true 成功改名
  prompts.length = 0
  requests.length = 0
  answers = ['rename', 'overwrite']
  assert.equal(await files.save(doc), true)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].renameTo, 'note.lua')
  assert.equal(requests[1].overwriteDest, true)
  assert.equal(doc.name, 'note.lua')
  assert.equal(doc.path, 'C:\\dir\\note.lua')

  // 2. 切回“纯文本”(null) 后选“保持原名”：本次与后续 Ctrl+S 均不再打扰，直到再次切换新语言
  prompts.length = 0
  requests.length = 0
  workspace.update(doc, { language: null, languagePinned: true })
  answers = ['keep']
  assert.equal(await files.save(doc), true)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].title, '是否将文件后缀改为 .txt？')
  assert.match(prompts[0].message, /“纯文本”.*“note\.lua”.*“note\.txt”/)
  assert.equal(requests[0].renameTo, undefined)
  assert.equal(doc.renameDeclinedLanguage, null)

  // 再次 Ctrl+S 不应重复弹窗
  prompts.length = 0
  assert.equal(await files.save(doc), true)
  assert.equal(prompts.length, 0)

  // 切换为 Python 后应恢复提示，且同时经历旧文件外部冲突 + 目标文件已存在两道保护
  const comboRequests = []
  const comboPrompts = []
  let comboAnswers = ['rename', 'overwrite', 'overwrite']
  const comboFiles = createFiles({
    workspace,
    platform: {
      ...platform,
      saveFile: async (req) => {
        comboRequests.push(req)
        if (!req.force) return { name: req.name, path: req.path, modTime: 600, conflict: true }
        if (req.renameTo && !req.overwriteDest) return { name: req.renameTo, path: `C:\\dir\\${req.renameTo}`, destExists: true }
        return { name: req.renameTo, path: `C:\\dir\\${req.renameTo}`, modTime: 700, conflict: false, destExists: false }
      },
    },
    confirm: async (dialog) => {
      comboPrompts.push(dialog)
      return comboAnswers.shift()
    },
    notify: () => {},
  })
  workspace.update(doc, { language: 'Python', languagePinned: true })
  assert.equal(await comboFiles.save(doc), true)
  assert.equal(comboPrompts.length, 3)
  assert.equal(comboRequests.length, 3)
  assert.equal(comboRequests[2].force, true)
  assert.equal(comboRequests[2].overwriteDest, true)
  assert.equal(comboRequests[2].renameTo, 'note.py')
  assert.equal(doc.name, 'note.py')

  // 3. 前导点文件 .env 切换为 Lua 时建议 .env.lua，绝不截断成 .lua
  prompts.length = 0
  requests.length = 0
  files.openLoaded([{ name: '.env', path: 'C:\\dir\\.env', bytes: encode('KEY=1', 'utf-8', '\n'), modTime: 50 }])
  const envDoc = workspace.active
  workspace.update(envDoc, { language: 'Lua', languagePinned: true })
  answers = ['rename', 'overwrite']
  assert.equal(await files.save(envDoc), true)
  assert.equal(prompts[0].title, '是否将文件后缀改为 .lua？')
  assert.match(prompts[0].message, /“\.env”.*“\.env\.lua”/)
  assert.equal(envDoc.name, '.env.lua')
})

test('最近打开记录（去重/上限10/失效移除/清空）与 Ctrl+Shift+T 按原位恢复关闭的标签页', async () => {
  const disk = new Map([
    ['C:\\work\\a.md', { name: 'a.md', path: 'C:\\work\\a.md', bytes: encode('# A', 'utf-8', '\n'), modTime: 10 }],
    ['C:\\work\\b.txt', { name: 'b.txt', path: 'C:\\work\\b.txt', bytes: encode('B 内容', 'utf-8', '\n'), modTime: 20 }],
  ])
  const notices = []
  const storage = {}
  let nextChoice = 'discard'
  const platform = {
    canReadPaths: () => true,
    load: async (key) => (key in storage ? JSON.parse(storage[key]) : null),
    store: async (key, value) => void (storage[key] = JSON.stringify(value)),
    readFiles: async (list) => list,
    readFilesByPaths: async (paths) => paths.map((p) => disk.get(p)).filter(Boolean),
    saveFile: async (req) => ({ name: req.name, path: req.path || `C:\\work\\${req.name}`, modTime: 99 }),
  }
  const preferences = await loadPreferences({ platform, onError: assert.fail })
  const workspace = createWorkspace()
  const files = createFiles({
    workspace,
    platform,
    preferences,
    confirm: async () => nextChoice,
    notify: (msg) => notices.push(msg),
  })

  // 1. 打开与大小写不同的同路径自动置顶去重
  workspace.addBlank()
  files.openLoaded([disk.get('C:\\work\\a.md'), disk.get('C:\\work\\b.txt')])
  files.openLoaded([{ ...disk.get('C:\\work\\a.md'), path: 'c:/work/A.md' }])
  assert.deepEqual(preferences.get('recentFiles'), ['c:/work/A.md', 'C:\\work\\b.txt'])

  // 2. 偏好列表超 10 条自动截断且 Windows 路径去重
  preferences.set('recentFiles', Array.from({ length: 12 }, (_, i) => `C:\\dir\\f${i}.txt`))
  assert.equal(preferences.get('recentFiles').length, 10)
  preferences.set('recentFiles', ['C:\\work\\a.md', 'C:\\work\\missing.txt'])

  // 3. openRecent 打开不存在的文件自动移除并提示
  assert.equal(await files.openRecent('C:\\work\\missing.txt'), false)
  assert.deepEqual(preferences.get('recentFiles'), ['C:\\work\\a.md'])
  assert.match(notices.at(-1), /missing\.txt.*移除/)

  // 4. 关闭带未保存修改的磁盘文件并选“不保存” -> Ctrl+Shift+T 从磁盘重读干净内容并按原索引插回
  const [docA, docB] = workspace.docs
  workspace.update(docA, { content: Text.of(['丢弃的本地改动']), reading: true, language: 'Markdown', languagePinned: true })
  nextChoice = 'discard'
  assert.equal(await files.close(docA), true)
  assert.equal(files.canReopenClosed(), true)
  assert.deepEqual(workspace.docs.map((d) => d.name), ['b.txt'])

  disk.set('C:\\work\\a.md', { name: 'a.md', path: 'C:\\work\\a.md', bytes: encode('# 磁盘新版', 'utf-8', '\n'), modTime: 15 })
  assert.equal(await files.reopenClosed(), true)
  assert.deepEqual(workspace.docs.map((d) => d.name), ['a.md', 'b.txt'])
  assert.equal(workspace.active.content.toString(), '# 磁盘新版')
  assert.equal(workspace.active.reading, true)
  assert.equal(isDirty(workspace.active), false)

  // 5. 关闭未存盘的脏草稿即使点了“不保存”，Ctrl+Shift+T 仍能抢救草稿，且替换自动补出的空白页
  await files.close(workspace.docs[0])
  await files.close(workspace.docs[0])
  const draftDoc = workspace.active
  workspace.update(draftDoc, { content: Text.of(['差点误关的草稿']) })
  nextChoice = 'discard'
  assert.equal(await files.close(draftDoc), true)
  assert.equal(workspace.docs.length, 1)
  assert.equal(workspace.active.content.toString(), '')
  assert.equal(await files.reopenClosed(), true)
  assert.equal(workspace.docs.length, 1)
  assert.equal(workspace.active.content.toString(), '差点误关的草稿')
  assert.equal(isDirty(workspace.active), true)

  // 6. 清空最近打开记录
  files.clearRecent()
  assert.deepEqual(preferences.get('recentFiles'), [])
})

test('窗口重获焦点时 syncExternalChanges：干净文件静默同步，脏文件按 modTime 仅问一次且防并发重入', async () => {
  const notices = []
  const prompts = []
  let promptAnswer = 'keep'
  let statModA = 100
  let statModB = 200
  const disk = new Map([
    ['C:\\sync\\clean.md', { name: 'clean.md', path: 'C:\\sync\\clean.md', bytes: encode('# 初版', 'utf-8', '\n'), modTime: 100 }],
    ['C:\\sync\\dirty.txt', { name: 'dirty.txt', path: 'C:\\sync\\dirty.txt', bytes: encode('初版', 'utf-8', '\n'), modTime: 200 }],
  ])

  const platform = {
    canReadPaths: () => true,
    load: async () => null,
    store: async () => {},
    readFiles: async (f) => f,
    readFilesByPaths: async (paths) => paths.map((p) => disk.get(p)).filter(Boolean),
    statFiles: async (paths) => paths.map((p) => ({
      path: p,
      exists: disk.has(p),
      modTime: p.endsWith('clean.md') ? statModA : statModB,
      size: 16,
    })),
    saveFile: async (req) => ({ name: req.name, path: req.path, modTime: 999 }),
  }

  const workspace = createWorkspace()
  const files = createFiles({
    workspace,
    platform,
    confirm: async (dialog) => {
      prompts.push(dialog)
      await new Promise((r) => setTimeout(r, 5))
      return promptAnswer
    },
    notify: (msg) => notices.push(msg),
  })

  files.openLoaded([disk.get('C:\\sync\\clean.md'), disk.get('C:\\sync\\dirty.txt')])
  const [cleanDoc, dirtyDoc] = workspace.docs
  workspace.update(cleanDoc, { reading: true, language: 'Python', languagePinned: true })
  workspace.update(dirtyDoc, { content: Text.of(['本地未保存编辑']) })

  // 1. 两个文件都在外部更新：cleanDoc 静默同步并保留 reading/languagePinned，dirtyDoc 询问并保留本地内容
  statModA = 150
  statModB = 250
  disk.set('C:\\sync\\clean.md', { name: 'clean.md', path: 'C:\\sync\\clean.md', bytes: encode('# 外部新版', 'utf-8', '\n'), modTime: 150 })
  disk.set('C:\\sync\\dirty.txt', { name: 'dirty.txt', path: 'C:\\sync\\dirty.txt', bytes: encode('外部新版B', 'utf-8', '\n'), modTime: 250 })

  // 同时触发两次 focus 检查，串行锁确保不重复弹窗
  await Promise.all([files.syncExternalChanges(), files.syncExternalChanges()])
  assert.equal(cleanDoc.content.toString(), '# 外部新版')
  assert.equal(cleanDoc.modTime, 150)
  assert.equal(cleanDoc.reading, true)
  assert.equal(cleanDoc.language, 'Python')
  assert.ok(notices.some((msg) => msg.includes('clean.md') && msg.includes('同步外部修改')))

  assert.equal(prompts.length, 1)
  assert.equal(dirtyDoc.content.toString(), '本地未保存编辑')
  assert.equal(dirtyDoc.modTime, 200, '选保留当前内容后保留旧 modTime，使后续 Ctrl+S 仍能触发冲突保护')
  assert.equal(dirtyDoc.promptedExternalModTime, 250)

  // 2. 再次 Alt-Tab 回来且外部版本未变：不重复打扰
  await files.syncExternalChanges()
  assert.equal(prompts.length, 1)

  // 3. 外部再次更新到 280，用户选“重新加载”：覆盖为磁盘最新内容
  statModB = 280
  disk.set('C:\\sync\\dirty.txt', { name: 'dirty.txt', path: 'C:\\sync\\dirty.txt', bytes: encode('外部第三版', 'utf-8', '\n'), modTime: 280 })
  promptAnswer = 'reload'
  await files.syncExternalChanges()
  assert.equal(prompts.length, 2)
  assert.equal(dirtyDoc.content.toString(), '外部第三版')
  assert.equal(dirtyDoc.modTime, 280)
  assert.equal(isDirty(dirtyDoc), false)

  // 4. 若后端 StatFiles 跳过条目导致返回长度短于 tracked，绝不按下标错配其他文件的 modTime
  const prevStatFiles = platform.statFiles
  platform.statFiles = async () => [{ path: 'C:\\sync\\dirty.txt', exists: true, modTime: 999, size: 16 }]
  await files.syncExternalChanges()
  assert.equal(cleanDoc.modTime, 150)
  platform.statFiles = prevStatFiles
})

test('#20 另存为标记 lastPathChangeKind=saveAs，语言改名标记 rename，首次保存为 null', async () => {
  const events = []
  const platform = {
    load: async () => null,
    store: async () => {},
    readFiles: async (f) => f,
    saveFile: async (req) => ({
      name: req.renameTo || req.name,
      path: req.saveAs ? `C:\\copy\\${req.name}` : req.renameTo ? `C:\\dir\\${req.renameTo}` : `C:\\dir\\${req.name}`,
      modTime: 500,
    }),
  }
  const workspace = createWorkspace()
  workspace.on('change', (doc, changed) => {
    if ('path' in changed) events.push({ path: doc.path, kind: changed.lastPathChangeKind ?? doc.lastPathChangeKind })
  })
  const files = createFiles({ workspace, platform, confirm: async () => 'rename', notify: () => {} })

  // 1. 首次保存未命名文档 -> null
  workspace.addBlank()
  workspace.update(workspace.active, { content: Text.of(['初稿']) })
  assert.equal(await files.save(workspace.active), true)
  assert.deepEqual(events.at(-1), { path: 'C:\\dir\\未命名.md', kind: null })

  // 2. 另存为 -> 'saveAs'
  assert.equal(await files.save(workspace.active, { saveAs: true }), true)
  assert.deepEqual(events.at(-1), { path: 'C:\\copy\\未命名.md', kind: 'saveAs' })

  // 3. 切换语言并改名保存 -> 'rename'
  workspace.update(workspace.active, { language: 'Lua', languagePinned: true })
  assert.equal(await files.save(workspace.active), true)
  assert.deepEqual(events.at(-1), { path: 'C:\\dir\\未命名.lua', kind: 'rename' })
})

test('#28 已打开文件被外部删除：标为未保存并提示一次，关闭询问、草稿保正文、文件恢复还原干净态', async () => {
  const notices = []
  const prompts = []
  let promptChoice = 'cancel'
  let fileExists = true
  const origBytes = encode('重要正文', 'utf-8', '\n')
  const storage = {}
  const platform = {
    canReadPaths: () => true,
    load: async (key) => (key in storage ? JSON.parse(storage[key]) : null),
    store: async (key, val) => { storage[key] = JSON.stringify(val) },
    readFileByPath: async (p) => (fileExists ? { name: 'gone.txt', path: p, bytes: origBytes, modTime: 100 } : null),
    readFilesByPaths: async (paths) => (fileExists ? paths.map((p) => ({ name: 'gone.txt', path: p, bytes: origBytes, modTime: 100 })) : []),
    statFiles: async (paths) => paths.map((p) => ({ path: p, exists: fileExists, modTime: fileExists ? 100 : 0, size: 12 })),
    saveFile: async (req) => {
      fileExists = true
      return { name: req.name, path: req.path, modTime: 200 }
    },
  }
  const workspace = createWorkspace()
  const files = createFiles({
    workspace,
    platform,
    confirm: async (dialog) => { prompts.push(dialog); return promptChoice },
    notify: (m) => notices.push(m),
  })
  const drafts = createDrafts({ workspace, platform, notify: () => {} })

  files.openLoaded([{ name: 'gone.txt', path: 'C:\\docs\\gone.txt', bytes: origBytes, modTime: 100 }])
  const doc = workspace.active
  assert.equal(isDirty(doc), false)

  // 1. 外部删除后切回窗口 -> 标记未保存并提示一次
  fileExists = false
  await files.syncExternalChanges()
  assert.equal(isDirty(doc), true)
  assert.equal(doc.externalDeleted, true)
  assert.equal(doc.modTime, null)
  assert.equal(notices.length, 1)
  assert.match(notices[0], /gone\.txt.*移动或删除/)

  // 2. 再次切回窗口不重复提示
  await files.syncExternalChanges()
  assert.equal(notices.length, 1)

  // 3. 草稿保存完整正文，重启后仍可恢复
  await drafts.flush()
  const savedDraft = JSON.parse(storage.drafts)
  assert.equal(savedDraft.docs[0].text, '重要正文')
  assert.equal(savedDraft.docs[0].dirty, true)

  // 4. 关闭标签询问是否保存，点取消保留；文件若在外部恢复且内容一致则取消未保存标记
  assert.equal(await files.close(doc), false)
  assert.equal(prompts.length, 1)
  fileExists = true
  await files.syncExternalChanges()
  assert.equal(isDirty(doc), false)
  assert.equal(doc.externalDeleted, false)
  assert.equal(doc.modTime, 100)

  // 5. 再次删除并选保存 -> 重新生成文件并恢复干净
  fileExists = false
  await files.syncExternalChanges()
  assert.equal(isDirty(doc), true)
  promptChoice = 'save'
  assert.equal(await files.close(doc), true)
  assert.equal(fileExists, true)
})

test('#29 与 #50：多窗口最近打开/快捷键原子合并、清空不复活、以及偏好损坏备份提示', async () => {
  // 1. #50 偏好文件损坏备份提示
  const corruptNotices = []
  const corruptPrefs = await loadPreferences({
    platform: {
      loadPreferencesStore: async () => ({
        status: 'corrupt_backed_up',
        backupPath: 'C:\\AppData\\preferences.corrupt-20261230.json',
        data: {},
      }),
      patchPreferences: async (d) => d,
    },
    onError: assert.fail,
    notify: (msg) => corruptNotices.push(msg),
  })
  assert.equal(corruptPrefs.get('palette'), 'foolscap')
  assert.equal(corruptNotices.length, 1)
  assert.match(corruptNotices[0], /preferences\.corrupt-20261230\.json/)

  // 2. #29 模拟跨进程共享磁盘偏好，两个窗口并发操作最近打开与不同快捷键互不覆盖
  let disk = { recentFiles: ['C:\\old.md'], keybindings: {} }
  const makeSharedPlatform = () => ({
    loadPreferencesStore: async () => ({ status: 'ok', backupPath: '', data: JSON.parse(JSON.stringify(disk)) }),
    patchPreferences: async (patch) => {
      const next = JSON.parse(JSON.stringify(disk))
      for (const [k, v] of Object.entries(patch)) {
        if (k === '__recentAdd' || k === '__recentRemove' || k === '__keybindingsPatch') continue
        next[k] = v
      }
      if (patch.__recentAdd) {
        const key = patch.__recentAdd.replaceAll('/', '\\').toLowerCase()
        next.recentFiles = [patch.__recentAdd, ...(next.recentFiles ?? []).filter((p) => p.replaceAll('/', '\\').toLowerCase() !== key)].slice(0, 10)
      }
      if (patch.__recentRemove) {
        const key = patch.__recentRemove.replaceAll('/', '\\').toLowerCase()
        next.recentFiles = (next.recentFiles ?? []).filter((p) => p.replaceAll('/', '\\').toLowerCase() !== key)
      }
      if (patch.__keybindingsPatch) {
        next.keybindings = { ...(next.keybindings ?? {}) }
        for (const [cmd, bind] of Object.entries(patch.__keybindingsPatch)) {
          if (bind === null) delete next.keybindings[cmd]
          else next.keybindings[cmd] = bind
        }
      }
      disk = next
      return JSON.parse(JSON.stringify(disk))
    },
  })

  const winA = await loadPreferences({ platform: makeSharedPlatform(), onError: assert.fail })
  const winB = await loadPreferences({ platform: makeSharedPlatform(), onError: assert.fail })

  await winA.addRecentFile('C:\\a.md')
  await winB.addRecentFile('C:\\b.md')
  assert.deepEqual(disk.recentFiles, ['C:\\b.md', 'C:\\a.md', 'C:\\old.md'])
  assert.deepEqual(winB.get('recentFiles'), ['C:\\b.md', 'C:\\a.md', 'C:\\old.md'])

  // 窗口 A 清空最近打开后，窗口 B 打开新文件不会复活旧记录
  await winA.set('recentFiles', [])
  await winB.addRecentFile('C:\\c.md')
  assert.deepEqual(disk.recentFiles, ['C:\\c.md'])
  assert.deepEqual(winB.get('recentFiles'), ['C:\\c.md'])

  // 两个窗口分别修改不同命令快捷键 -> 两条均保留；单条重置仅删除自身命令
  await winA.set('keybindings', { save: 'alt+s' })
  await winB.set('keybindings', { open: 'alt+o' })
  assert.deepEqual(disk.keybindings, { save: 'alt+s', open: 'alt+o' })
  assert.deepEqual(winB.get('keybindings'), { save: 'alt+s', open: 'alt+o' })

  await winA.patchKeybindings({ save: null, find: 'alt+f', bad: 'ctrl+c' })
  assert.deepEqual(disk.keybindings, { open: 'alt+o', find: 'alt+f' })
})

test('#33 与 #52：更新下载期间新编辑退出前再次落盘，落盘失败拒绝退出；手动失败提供前往下载页面入口', async () => {
  const newRelease = { hasUpdate: true, currentVersion: '0.8.0', latestVersion: '0.9.0' }

  // 1. #33 下载期间修改正文（restoreSession=false），退出前第二次 flush 保存最新正文与红笔标注
  {
    const storage = {}
    let annFlushes = 0
    let confirmed = 0
    const workspace = createWorkspace()
    workspace.addBlank()
    workspace.update(workspace.active, { content: Text.of(['下载前']) })
    const platform = {
      load: async (k) => (k in storage ? JSON.parse(storage[k]) : null),
      store: async (k, v) => { storage[k] = JSON.stringify(v) },
      removeStore: async (k) => { delete storage[k] },
      canUpdate: () => true,
      checkForUpdate: async () => newRelease,
      downloadAndApplyUpdate: async () => {
        workspace.update(workspace.active, { content: Text.of(['下载前+下载中写的']) })
        return true
      },
      confirmClose: async () => { confirmed++ },
    }
    const preferences = await loadPreferences({ platform, onError: assert.fail })
    await preferences.set('restoreSession', false)
    const drafts = createDrafts({ workspace, platform, preferences, notify: () => {} })
    const updater = createUpdater({
      platform,
      preferences,
      drafts,
      annotations: { flush: async () => { annFlushes++ } },
      confirm: async () => 'update',
      notify: () => {},
    })
    assert.equal(await updater.checkNow({ manual: true }), true)
    assert.equal(confirmed, 1)
    assert.equal(annFlushes, 2)
    assert.equal(JSON.parse(storage.drafts).docs[0].text, '下载前+下载中写的')
    assert.equal(JSON.parse(storage.drafts).preserveOnce, true)
  }

  // 2. #33 下载完成后草稿落盘失败 -> 不调用 confirmClose 并提示用户
  {
    const notices = []
    let confirmed = 0
    let flushCount = 0
    const preferences = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadAndApplyUpdate: async () => true,
        confirmClose: async () => { confirmed++ },
      },
      preferences,
      drafts: {
        flush: async () => {
          flushCount++
          return flushCount === 1
        },
        get atRisk() { return flushCount > 1 },
      },
      confirm: async () => 'update',
      notify: (m) => notices.push(m),
    })
    assert.equal(await updater.checkNow({ manual: true }), false)
    assert.equal(confirmed, 0)
    assert.ok(notices.some((m) => m.includes('草稿保存失败')))
  }

  // 3. #52 手动检查或下载失败时弹窗提供“前往下载页面”入口并打开 releases/latest
  {
    const opened = []
    const dialogs = []
    const preferences = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => { throw new Error('代理连接失败') },
        openLink: async (url) => { opened.push(url) },
      },
      preferences,
      drafts: { flush: async () => true },
      confirm: async (dialog) => {
        dialogs.push(dialog)
        return 'download-page'
      },
      notify: () => {},
    })
    // 后台静默检查失败仍不弹窗
    assert.equal(await updater.checkNow({ manual: false }), false)
    assert.equal(dialogs.length, 0)

    // 手动检查失败弹窗并提供前往下载页面按钮
    assert.equal(await updater.checkNow({ manual: true }), false)
    assert.equal(dialogs.length, 1)
    assert.ok(dialogs[0].actions.some((a) => a.label === '前往下载页面'))
    assert.deepEqual(opened, ['https://github.com/git-yafaya/foolscap/releases/latest'])
  }
})

test('#36 手动选择 Shift_JIS / Big5 编码后，外部修改同步与重启恢复均保持该编码，遇 BOM 仍按 BOM 解析', async () => {
  for (const [enc, sampleText, updatedText] of [
    ['shift_jis', 'これは日本語', 'これは日本語の更新版'],
    ['big5', '這是繁體中文', '這是繁體中文更新版'],
  ]) {
    let diskBytes = encode(sampleText, enc, '\n')
    let diskMod = 100
    const storage = {}
    const platform = {
      canReadPaths: () => true,
      load: async (k) => (k in storage ? JSON.parse(storage[k]) : null),
      store: async (k, v) => { storage[k] = JSON.stringify(v) },
      readFileByPath: async (p) => ({ name: `${enc}.txt`, path: p, bytes: diskBytes, modTime: diskMod }),
      readFilesByPaths: async (paths) => paths.map((p) => ({ name: `${enc}.txt`, path: p, bytes: diskBytes, modTime: diskMod })),
      statFiles: async (paths) => paths.map((p) => ({ path: p, exists: true, modTime: diskMod, size: diskBytes.length })),
    }
    const workspace = createWorkspace()
    const files = createFiles({ workspace, platform, confirm: async () => 'keep', notify: () => {} })
    files.openLoaded([{ name: `${enc}.txt`, path: `C:\\enc\\${enc}.txt`, bytes: diskBytes, modTime: diskMod }])
    const doc = workspace.active

    // 手动切换到目标编码
    files.reopen(doc, enc)
    assert.equal(doc.encoding, enc)
    assert.equal(doc.encodingPinned, true)
    assert.equal(doc.content.toString(), sampleText)

    // 1. 外部修改后同步仍沿用手动选择的编码
    diskBytes = encode(updatedText, enc, '\n')
    diskMod = 200
    await files.syncExternalChanges()
    assert.equal(doc.encoding, enc)
    assert.equal(doc.encodingPinned, true)
    assert.equal(doc.content.toString(), updatedText)

    // 2. 重启从草稿恢复干净文件时也沿用手动选择的编码
    const drafts1 = createDrafts({ workspace, platform, notify: () => {} })
    await drafts1.flush()
    const ws2 = createWorkspace()
    const drafts2 = createDrafts({ workspace: ws2, platform, notify: () => {} })
    await drafts2.restore()
    assert.equal(ws2.active.encoding, enc)
    assert.equal(ws2.active.encodingPinned, true)
    assert.equal(ws2.active.content.toString(), updatedText)

    // 3. 文件被其他程序改为 UTF-8 BOM 时以 BOM 为准正确识别
    diskBytes = encode('转为UTF8带BOM', 'utf-8-bom', '\n')
    diskMod = 300
    await files.syncExternalChanges()
    assert.equal(doc.encoding, 'utf-8-bom')
    assert.equal(doc.content.toString(), '转为UTF8带BOM')
  }
})

test('#38 批量打开多个文件部分失败时，其余正常文件照常打开并写明每个失败文件名与原因', async () => {
  const notices = []
  const platform = {
    canReadPaths: () => true,
    openFilesBatch: async () => ({
      files: [file('good.txt', '正常内容')],
      errors: ['“huge.log”超过 100 MB，暂不支持打开。', '找不到“missing.txt”，文件可能已被移动或删除。'],
    }),
    readFilesByPathsBatch: async () => ({
      files: [file('ok.md', '# OK')],
      errors: ['找不到“deleted.md”，文件可能已被移动或删除。'],
    }),
  }
  const workspace = createWorkspace()
  workspace.addBlank()
  const files = createFiles({ workspace, platform, notify: (m) => notices.push(m) })

  await files.openFromDialog()
  assert.deepEqual(workspace.docs.map((d) => d.name), ['good.txt'])
  assert.match(notices[0], /huge\.log.*100 MB/)
  assert.match(notices[0], /missing\.txt/)

  await files.openPaths(['C:\\ok.md', 'C:\\deleted.md'])
  assert.deepEqual(workspace.docs.map((d) => d.name), ['good.txt', 'ok.md'])
  assert.match(notices[1], /deleted\.md/)
})

test('#39 并发连按 Ctrl+S 串行执行：无编辑不重发冲突，保存期间有新编辑自动顺延用新 modTime 保存', async () => {
  const prompts = []
  const requests = []
  let diskMod = 100
  let releaseFirstSave
  let saveCalls = 0
  const platform = {
    load: async () => null,
    store: async () => {},
    saveFile: async (req) => {
      const idx = ++saveCalls
      requests.push(req)
      if (req.expectedModTime !== diskMod && !req.force) {
        return { name: req.name, path: req.path, modTime: diskMod, conflict: true }
      }
      if (idx === 1) await new Promise((resolve) => { releaseFirstSave = resolve })
      diskMod += 10
      return { name: req.name, path: req.path, modTime: diskMod, conflict: false }
    },
  }
  const workspace = createWorkspace()
  const files = createFiles({
    workspace,
    platform,
    confirm: async (d) => { prompts.push(d); return 'cancel' },
    notify: () => {},
  })

  files.openLoaded([{ ...file('doc.txt', '初版'), modTime: 100 }])
  const doc = workspace.active
  workspace.update(doc, { content: Text.of(['第一版修改']) })

  // 1. 无中间编辑时并发两次 save -> 仅保存一次，零冲突提示
  const p1 = files.save(doc)
  const p2 = files.save(doc)
  releaseFirstSave()
  assert.deepEqual(await Promise.all([p1, p2]), [true, true])
  assert.equal(requests.length, 1)
  assert.equal(prompts.length, 0)
  assert.equal(doc.modTime, 110)

  // 2. 第一次保存进行中用户继续输入并再次触发 Ctrl+S -> 第一次结束后自动用新 modTime 发起第二次保存，无冲突
  saveCalls = 0
  requests.length = 0
  workspace.update(doc, { content: Text.of(['第二版']) })
  const p3 = files.save(doc)
  workspace.update(doc, { content: Text.of(['第二版+保存期间新输入']) })
  const p4 = files.save(doc)
  releaseFirstSave()
  assert.deepEqual(await Promise.all([p3, p4]), [true, true])
  assert.equal(requests.length, 2)
  assert.equal(requests[0].expectedModTime, 110)
  assert.equal(requests[1].expectedModTime, 120)
  assert.equal(prompts.length, 0)
  assert.equal(isDirty(doc), false)
})

test('#40 UNC 网络共享路径外部修改同步、去重，以及 StatFiles 缺失状态时不从最近打开误删', async () => {
  const uncPath = '\\\\SERVER\\Share\\notes.txt'
  let diskBytes = encode('初始共享内容', 'utf-8', '\n')
  let diskMod = 100
  let statReturnsEmpty = false
  const spawned = []
  const notices = []
  const storage = {}
  const platform = {
    canReadPaths: () => true,
    canSpawnWindow: () => true,
    load: async (k) => (k in storage ? JSON.parse(storage[k]) : null),
    store: async (k, v) => { storage[k] = JSON.stringify(v) },
    readFileByPath: async () => ({ name: 'notes.txt', path: uncPath, bytes: diskBytes, modTime: diskMod }),
    readFilesByPaths: async () => [{ name: 'notes.txt', path: uncPath, bytes: diskBytes, modTime: diskMod }],
    statFiles: async () => (statReturnsEmpty ? [] : [{ path: '\\\\server\\share\\NOTES.TXT', exists: true, modTime: diskMod, size: diskBytes.length }]),
    spawnNewWindow: async (paths) => { spawned.push(paths); return true },
    spawnWindowWithDraft: async () => true,
  }
  const preferences = await loadPreferences({ platform, onError: assert.fail })
  const workspace = createWorkspace()
  const files = createFiles({ workspace, platform, preferences, confirm: async () => 'keep', notify: (m) => notices.push(m) })

  // 1. 打开 UNC 文件后，不同大小写/斜杠同路径不重复开标签且外部修改正常同步
  files.openLoaded([{ name: 'notes.txt', path: uncPath, bytes: diskBytes, modTime: 100 }])
  files.openLoaded([{ name: 'notes.txt', path: '//server/share/notes.txt', bytes: diskBytes, modTime: 100 }])
  assert.equal(workspace.docs.length, 1)

  diskBytes = encode('他人修改的共享内容', 'utf-8', '\n')
  diskMod = 250
  await files.syncExternalChanges()
  assert.equal(workspace.active.content.toString(), '他人修改的共享内容')
  assert.equal(workspace.active.modTime, 250)

  // 2. 单标签模式下 StatFiles 返回空状态时，绝不从 recentFiles 误删，且回退读取后成功新开窗口
  await preferences.set('tabMode', 'single')
  workspace.add(file('other.txt', '本地') && { ...workspace.active, name: 'other.txt', path: 'C:\\other.txt' })
  workspace.remove(workspace.docs[0])
  statReturnsEmpty = true
  assert.equal(await files.openRecent(uncPath), true)
  assert.equal(preferences.get('recentFiles').length, 1)
  assert.deepEqual(spawned, [[uncPath]])
})

test('#41 另存为覆盖已打开文件：原标签干净直接关闭，原标签有未保存改动保留并标记未保存同时提示', async () => {
  // 1. 原标签干净 -> 直接关闭，只剩一个 b.txt
  {
    const notices = []
    const platform = {
      load: async () => null,
      store: async () => {},
      saveFile: async () => ({ name: 'b.txt', path: 'C:\\dir\\b.txt', modTime: 300 }),
    }
    const workspace = createWorkspace()
    const files = createFiles({ workspace, platform, confirm: async () => 'cancel', notify: (m) => notices.push(m) })
    files.openLoaded([
      { name: 'a.txt', path: 'C:\\dir\\a.txt', bytes: encode('甲', 'utf-8', '\n'), modTime: 100 },
      { name: 'b.txt', path: 'C:\\dir\\b.txt', bytes: encode('乙', 'utf-8', '\n'), modTime: 100 },
    ])
    const [docA] = workspace.docs
    assert.equal(await files.save(docA, { saveAs: true }), true)
    assert.equal(workspace.docs.length, 1)
    assert.equal(workspace.docs[0].name, 'b.txt')
    assert.equal(workspace.docs[0].content.toString(), '甲')
    assert.equal(isDirty(workspace.docs[0]), false)
  }

  // 2. 原标签有未保存改动 -> 不丢弃，标为未保存并提示
  {
    const notices = []
    const platform = {
      load: async () => null,
      store: async () => {},
      saveFile: async () => ({ name: 'b.txt', path: 'C:\\dir\\b.txt', modTime: 300 }),
    }
    const workspace = createWorkspace()
    const files = createFiles({ workspace, platform, confirm: async () => 'cancel', notify: (m) => notices.push(m) })
    files.openLoaded([
      { name: 'a.txt', path: 'C:\\dir\\a.txt', bytes: encode('甲', 'utf-8', '\n'), modTime: 100 },
      { name: 'b.txt', path: 'C:\\dir\\b.txt', bytes: encode('乙', 'utf-8', '\n'), modTime: 100 },
    ])
    const [docA, docB] = workspace.docs
    workspace.update(docB, { content: Text.of(['乙的未保存改动']) })
    assert.equal(await files.save(docA, { saveAs: true }), true)
    assert.equal(workspace.docs.length, 2)
    assert.equal(isDirty(docA), false)
    assert.equal(isDirty(docB), true)
    assert.equal(docB.modTime, 100)
    assert.equal(docB.overwrittenByOtherTab, true)
    assert.equal(docB.content.toString(), '乙的未保存改动')
    assert.ok(notices.some((m) => m.includes('b.txt') && m.includes('未保存')))
  }
})

test('#55 另存为覆盖已打开脏标签后，旧标签再次 Ctrl+S 必先询问（含同 modTime 与空 modTime），普通/首次保存无多余询问', async () => {
  // 1. 常规场景（modTime 100 -> 300）：取消则磁盘与两标签均不变；确认“仍然保存”才覆盖并关闭干净的 docA
  {
    let diskContent = '乙原内容'
    let diskMod = 100
    const prompts = []
    const requests = []
    let nextChoice = 'cancel'
    const platform = {
      load: async () => null,
      store: async () => {},
      saveFile: async (req) => {
        requests.push(req)
        diskContent = new TextDecoder().decode(req.bytes)
        diskMod = req.saveAs ? 300 : 400
        return { name: 'b.md', path: 'C:\\dir\\b.md', modTime: diskMod, conflict: false }
      },
    }
    const workspace = createWorkspace()
    const files = createFiles({
      workspace,
      platform,
      confirm: async (dialog) => { prompts.push(dialog); return nextChoice },
      notify: () => {},
    })
    files.openLoaded([
      { name: 'a.md', path: 'C:\\dir\\a.md', bytes: encode('甲新内容', 'utf-8', '\n'), modTime: 100 },
      { name: 'b.md', path: 'C:\\dir\\b.md', bytes: encode('乙原内容', 'utf-8', '\n'), modTime: 100 },
    ])
    const [docA, docB] = workspace.docs
    workspace.update(docB, { content: Text.of(['乙未保存修改']) })

    // a.md 另存为 b.md
    assert.equal(await files.save(docA, { saveAs: true }), true)
    assert.equal(diskContent, '甲新内容')
    assert.equal(docB.modTime, 100)
    assert.equal(docB.overwrittenByOtherTab, true)
    assert.equal(requests.length, 1)

    // 切到旧 b.md 标签按 Ctrl+S -> 弹出询问，选取消后磁盘与两标签均不变
    nextChoice = 'cancel'
    assert.equal(await files.save(docB), false)
    assert.equal(prompts.length, 1)
    assert.match(prompts[0].title, /b\.md.*覆盖/)
    assert.equal(requests.length, 1, '取消时不得发起任何写入请求')
    assert.equal(diskContent, '甲新内容')
    assert.equal(workspace.docs.length, 2)
    assert.equal(docB.overwrittenByOtherTab, true)

    // 再次按 Ctrl+S 并选“仍然保存” -> 强制覆盖并清除冲突标记，关闭干净的 docA
    nextChoice = 'overwrite'
    assert.equal(await files.save(docB), true)
    assert.equal(prompts.length, 2)
    assert.equal(requests.length, 2)
    assert.equal(requests[1].expectedModTime, 100)
    assert.equal(requests[1].force, true)
    assert.equal(diskContent, '乙未保存修改')
    assert.equal(docB.overwrittenByOtherTab, false)
    assert.equal(workspace.docs.length, 1)
    assert.equal(workspace.docs[0], docB)
  }

  // 1b. 覆盖后尚未保存就重启恢复草稿，重启后按 Ctrl+S 仍弹出询问
  {
    const storage = {}
    const prompts = []
    const platform = {
      load: async (k) => (k in storage ? JSON.parse(storage[k]) : null),
      store: async (k, v) => { storage[k] = JSON.stringify(v) },
      saveFile: async () => ({ name: 'b.md', path: 'C:\\dir\\b.md', modTime: 300, conflict: false }),
    }
    const ws1 = createWorkspace()
    const files1 = createFiles({ workspace: ws1, platform, confirm: async () => 'cancel', notify: () => {} })
    const drafts1 = createDrafts({ workspace: ws1, platform, notify: () => {} })
    ws1.addBlank()
    files1.openLoaded([
      { name: 'a.md', path: 'C:\\dir\\a.md', bytes: encode('甲', 'utf-8', '\n'), modTime: 100 },
      { name: 'b.md', path: 'C:\\dir\\b.md', bytes: encode('乙', 'utf-8', '\n'), modTime: 100 },
    ])
    const [docA, docB] = ws1.docs
    ws1.update(docB, { content: Text.of(['乙草稿']) })
    assert.equal(await files1.save(docA, { saveAs: true }), true)
    await drafts1.flush()

    const ws2 = createWorkspace()
    const drafts2 = createDrafts({ workspace: ws2, platform, notify: () => {} })
    await drafts2.restore()
    const restoredB = ws2.docs.find((d) => isDirty(d))
    assert.equal(restoredB.overwrittenByOtherTab, true)
    const files2 = createFiles({
      workspace: ws2,
      platform,
      confirm: async (dialog) => { prompts.push(dialog); return 'cancel' },
      notify: () => {},
    })
    assert.equal(await files2.save(restoredB), false)
    assert.equal(prompts.length, 1)
  }

  // 2. 边界场景：原标签 modTime 与新文件恰好相同（100 vs 100）或原本为 null，均必须询问
  for (const [origMod, savedMod] of [[100, 100], [null, 300], [null, null]]) {
    const prompts = []
    let saveCalls = 0
    const platform = {
      load: async () => null,
      store: async () => {},
      saveFile: async () => {
        saveCalls++
        return { name: 'b.md', path: 'C:\\dir\\b.md', modTime: savedMod, conflict: false }
      },
    }
    const workspace = createWorkspace()
    const files = createFiles({
      workspace,
      platform,
      confirm: async (dialog) => { prompts.push(dialog); return 'cancel' },
      notify: () => {},
    })
    files.openLoaded([
      { name: 'a.md', path: 'C:\\dir\\a.md', bytes: encode('甲', 'utf-8', '\n'), modTime: 100 },
      { name: 'b.md', path: 'C:\\dir\\b.md', bytes: encode('乙', 'utf-8', '\n'), modTime: origMod },
    ])
    const [docA, docB] = workspace.docs
    workspace.update(docB, { content: Text.of(['乙改动']) })
    assert.equal(await files.save(docA, { saveAs: true }), true)
    assert.equal(await files.save(docB), false)
    assert.equal(prompts.length, 1, `origMod=${origMod}, savedMod=${savedMod} 时必须弹窗询问`)
    assert.equal(saveCalls, 1)
  }

  // 3. 普通保存和未命名首次保存不出现任何多余询问
  {
    const prompts = []
    const platform = {
      load: async () => null,
      store: async () => {},
      saveFile: async (req) => ({ name: req.name, path: req.path || `C:\\dir\\${req.name}`, modTime: 200 }),
    }
    const workspace = createWorkspace()
    const files = createFiles({
      workspace,
      platform,
      confirm: async (dialog) => { prompts.push(dialog); return 'cancel' },
      notify: () => {},
    })
    workspace.addBlank()
    workspace.update(workspace.active, { content: Text.of(['首次保存']) })
    assert.equal(await files.save(workspace.active), true)
    workspace.update(workspace.active, { content: Text.of(['普通二次保存']) })
    assert.equal(await files.save(workspace.active), true)
    assert.equal(prompts.length, 0)
  }
})

test('#51 保存并更改后缀时旧文件删除失败：新文件保存成功并明确提示旧文件未能删除', async () => {
  const notices = []
  const platform = {
    load: async () => null,
    store: async () => {},
    saveFile: async (req) => ({
      name: req.renameTo || req.name,
      path: `C:\\dir\\${req.renameTo || req.name}`,
      modTime: 500,
      oldFileRemoveFailed: true,
      oldFileName: 'a.txt',
    }),
  }
  const workspace = createWorkspace()
  const files = createFiles({ workspace, platform, confirm: async () => 'rename', notify: (m) => notices.push(m) })
  files.openLoaded([{ name: 'a.txt', path: 'C:\\dir\\a.txt', bytes: encode('# 标题', 'utf-8', '\n'), modTime: 100 }])
  workspace.update(workspace.active, { language: 'Markdown', languagePinned: true })

  assert.equal(await files.save(workspace.active), true)
  assert.equal(workspace.active.name, 'a.md')
  assert.equal(isDirty(workspace.active), false)
  assert.deepEqual(notices, ['已保存为“a.md”，但旧文件“a.txt”未能删除，请手动清理。'])
})

test('两步自动更新（downloadUpdate + applyDownloadedUpdate）：下完先落盘再弹 UAC、已启动后无条件退出、取消提示免重下', async () => {
  const newRelease = { hasUpdate: true, currentVersion: '0.8.1', latestVersion: '0.8.2' }

  // 1. 正常两步流程：pre-flush -> downloadUpdate（期间继续编辑）-> post-flush -> 提示 UAC -> applyDownloadedUpdate -> 限时补刷 -> confirmClose
  {
    const storage = {}
    const steps = []
    const notices = []
    const workspace = createWorkspace()
    workspace.addBlank()
    workspace.update(workspace.active, { content: Text.of(['下载前内容']) })
    const platform = {
      load: async (k) => (k in storage ? JSON.parse(storage[k]) : null),
      store: async (k, v) => { storage[k] = JSON.stringify(v) },
      removeStore: async (k) => { delete storage[k] },
      canUpdate: () => true,
      checkForUpdate: async () => newRelease,
      downloadUpdate: async (info) => {
        steps.push(`download:${info.latestVersion}`)
        workspace.update(workspace.active, { content: Text.of(['下载前+下载中修改']) })
        return true
      },
      applyDownloadedUpdate: async () => {
        steps.push(`apply:${JSON.parse(storage.drafts).docs[0].text}`)
        return true
      },
      confirmClose: async () => { steps.push('close') },
    }
    const preferences = await loadPreferences({ platform, onError: assert.fail })
    await preferences.set('restoreSession', false)
    const drafts = createDrafts({ workspace, platform, preferences, notify: () => {} })
    const updater = createUpdater({
      platform,
      preferences,
      drafts,
      annotations: { flush: async () => { steps.push('ann-flush') } },
      confirm: async () => 'update',
      notify: (m) => notices.push(m),
      finalFlushTimeoutMs: 25,
    })

    assert.equal(await updater.checkNow({ manual: true }), true)
    assert.deepEqual(steps, [
      'ann-flush',
      'download:0.8.2',
      'ann-flush',
      'apply:下载前+下载中修改',
      'ann-flush',
      'close',
    ])
    assert.ok(notices.includes('正在下载更新 v0.8.2…'))
    assert.ok(notices.includes('请在系统弹窗中允许安装更新…'))
    assert.equal(JSON.parse(storage.drafts).preserveOnce, true)
  }

  // 2. 下载完成后、拉起 UAC 前草稿落盘失败（返回 false 或抛错）：直接中止，绝不调用 applyDownloadedUpdate / confirmClose
  for (const mode of ['false', 'throw']) {
    const notices = []
    let applyCalls = 0
    let closeCalls = 0
    let flushCalls = 0
    const preferences = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadUpdate: async () => true,
        applyDownloadedUpdate: async () => { applyCalls++; return true },
        confirmClose: async () => { closeCalls++ },
      },
      preferences,
      drafts: {
        flush: async () => {
          flushCalls++
          if (flushCalls === 1) return true
          if (mode === 'throw') throw new Error('磁盘写入失败')
          return false
        },
        get atRisk() { return flushCalls > 1 },
      },
      confirm: async () => 'update',
      notify: (m) => notices.push(m),
    })

    assert.equal(await updater.checkNow({ manual: true }), false, mode)
    assert.equal(applyCalls, 0, `${mode}: 草稿保存失败时不得拉起安装程序`)
    assert.equal(closeCalls, 0, mode)
    assert.ok(notices.some((m) => m.includes('草稿保存失败') || m.includes('磁盘写入失败')), mode)
  }

  // 3. applyDownloadedUpdate 返回 true 后，即使最终补刷抛错或永久卡住，也必须按超时无条件调用 confirmClose
  for (const finalMode of ['reject', 'stall', 'atRisk']) {
    let closeCalls = 0
    let flushCalls = 0
    const preferences = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadUpdate: async () => true,
        applyDownloadedUpdate: async () => true,
        confirmClose: async () => { closeCalls++ },
      },
      preferences,
      drafts: {
        flush: async () => {
          flushCalls++
          if (flushCalls <= 2) return true
          if (finalMode === 'reject') throw new Error('最终补刷异常')
          if (finalMode === 'stall') return new Promise(() => {})
          return false
        },
        get atRisk() { return finalMode === 'atRisk' && flushCalls >= 3 },
      },
      annotations: {
        flush: async () => {
          if (finalMode === 'reject' && flushCalls >= 2) throw new Error('标注补刷异常')
        },
      },
      confirm: async () => 'update',
      notify: () => {},
      finalFlushTimeoutMs: 20,
    })

    const startedAt = Date.now()
    assert.equal(await updater.checkNow({ manual: true }), true, finalMode)
    assert.equal(closeCalls, 1, `${finalMode}: 安装程序已拉起必须无条件调用 confirmClose`)
    assert.ok(Date.now() - startedAt < 1000, `${finalMode}: 限时补刷不可长期阻塞退出`)
  }

  // 4. UAC 取消（applyDownloadedUpdate 返回 false）：不关窗，清晰提示无需重下，并在 restoreSession=false 主窗口清理一次性草稿
  {
    const notices = []
    let closeCalls = 0
    let cleanupCalls = 0
    const preferences = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
    await preferences.set('restoreSession', false)
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadUpdate: async () => true,
        applyDownloadedUpdate: async () => false,
        confirmClose: async () => { closeCalls++ },
      },
      preferences,
      drafts: {
        isSecondary: false,
        flush: async () => true,
        cleanup: async () => { cleanupCalls++ },
        atRisk: false,
      },
      confirm: async () => 'update',
      notify: (m) => notices.push(m),
    })

    assert.equal(await updater.checkNow({ manual: true }), false)
    assert.equal(closeCalls, 0)
    assert.equal(cleanupCalls, 1)
    assert.ok(notices.includes('未完成管理员授权，更新未安装；再次点击即可直接安装（无需重新下载）。'))
  }

  // 5. downloadUpdate 抛错时绝不调用 applyDownloadedUpdate，并向用户提供“前往下载页面”入口
  {
    let applyCalls = 0
    const opened = []
    const dialogs = []
    const preferences = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
    const updater = createUpdater({
      platform: {
        canUpdate: () => true,
        checkForUpdate: async () => newRelease,
        downloadUpdate: async () => { throw new Error('下载校验失败') },
        applyDownloadedUpdate: async () => { applyCalls++; return true },
        openLink: async (url) => { opened.push(url) },
      },
      preferences,
      drafts: { flush: async () => true, cleanup: async () => {}, atRisk: false },
      promptUpdate: async () => 'update',
      confirm: async (dialog) => { dialogs.push(dialog); return 'download-page' },
      notify: () => {},
    })

    assert.equal(await updater.checkNow({ manual: true }), false)
    assert.equal(applyCalls, 0)
    assert.equal(dialogs.length, 1)
    assert.equal(dialogs[0].title, '下载更新失败')
    assert.deepEqual(opened, ['https://github.com/git-yafaya/foolscap/releases/latest'])
  }
})
