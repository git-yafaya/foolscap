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
import { DEFAULT_FONT_PREF } from '../src/core/fonts.js'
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
    wrap: false,
    lineNumbers: true,
    autoCheckUpdates: true,
    skippedVersion: '',
    lastSeenVersion: '',
  })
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

  // font 偏好校验、克隆隔离与默认回退
  prefs.set('font', { source: 'system', family: 'Microsoft YaHei', label: '微软雅黑' })
  assert.deepEqual(prefs.get('font'), { source: 'system', id: 'Microsoft YaHei', family: 'Microsoft YaHei', label: '微软雅黑' })
  const leakedFont = prefs.get('font')
  leakedFont.family = 'Tampered'
  assert.equal(prefs.get('font').family, 'Microsoft YaHei')
  prefs.set('font', 'invalid')
  assert.equal(prefs.get('font').family, 'Microsoft YaHei')
  prefs.set('font', { source: 'managed', id: 'unknown-font' })
  assert.deepEqual(prefs.get('font'), DEFAULT_FONT_PREF)
})

test('快捷键不重复，查找前会退出阅读模式', async () => {
  const context = setup()
  const searches = []
  const preferences = await loadPreferences({ platform: context.platform, onError: assert.fail })
  const commands = createCommands({ ...context, preferences, openSearch: (withReplace) => searches.push(withReplace) })
  const keys = Object.values(commands).flatMap((command) => command.keys ?? [])
  assert.equal(new Set(keys).size, keys.length)

  context.workspace.addBlank()
  commands.reading.run()
  assert.equal(commands.reading.checked(), true)
  commands.replace.run()
  assert.equal(commands.reading.checked(), false)
  assert.deepEqual(searches, [true])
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

  // 5. 立即更新且 UAC 通过：严格按 flush -> downloadAndApplyUpdate -> confirmClose 顺序执行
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
    assert.deepEqual(steps, ['flush', 'download:0.2.2', 'close'])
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

  // 7. 自定义 promptUpdate 回调优先于 confirm，且缺省当前版本回退到 0.4.0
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
    assert.deepEqual(steps, ['flush', 'download', 'close'])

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
    assert.deepEqual(fallbackCtx.notices, ['当前已是最新版本（v0.4.0）。'])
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

test('字体协调器：启动恢复缓存、未下载先弹确认、已缓存离线直切以及本地导入/移除回退', async () => {
  const ctx = setup()
  ctx.storage.preferences = JSON.stringify({
    font: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
  })
  const preferences = await loadPreferences({ platform: ctx.platform, onError: assert.fail })

  const registered = []
  const confirms = []
  let confirmChoice = 'cancel'
  let downloadCalls = 0
  let cacheLoadCalls = 0
  let removedIds = []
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
    registerFontFace: async (family, bin) => {
      registered.push({ family, bin })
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

  // 1. 启动自动加载已缓存的 jetbrains-mono，不弹窗不下载
  await fonts.init()
  assert.equal(fonts.isDownloaded('jetbrains-mono'), true)
  assert.equal(fonts.isDownloaded('lxgw-wenkai-mono'), false)
  assert.equal(cacheLoadCalls, 1)
  assert.equal(registered[0].family, 'JetBrains Mono')

  // 2. 选择未下载字体：用户点取消 -> 不下载、不修改偏好
  assert.equal(await fonts.selectManagedFont('lxgw-wenkai-mono'), false)
  assert.equal(confirms.length, 1)
  assert.match(confirms[0].title, /霞鹜文楷等宽/)
  assert.match(confirms[0].message, /SIL OFL 1\.1/)
  assert.equal(downloadCalls, 0)
  assert.equal(preferences.get('font').id, 'jetbrains-mono')

  // 3. 选择未下载字体：用户确认下载 -> 下载、注册、缓存并切换偏好
  confirmChoice = 'download'
  assert.equal(await fonts.selectManagedFont('lxgw-wenkai-mono'), true)
  assert.equal(downloadCalls, 1)
  assert.equal(fonts.isDownloaded('lxgw-wenkai-mono'), true)
  assert.equal(preferences.get('font').id, 'lxgw-wenkai-mono')
  assert.equal(registered.at(-1).family, 'LXGW WenKai Mono')

  // 4. 切回默认后再切到已下载字体：离线直接生效，不再弹窗也不重新下载
  fonts.selectDefault()
  assert.deepEqual(preferences.get('font'), DEFAULT_FONT_PREF)
  assert.equal(await fonts.selectManagedFont('lxgw-wenkai-mono'), true)
  assert.equal(confirms.length, 2)
  assert.equal(downloadCalls, 1)

  // 5. 导入本地字体并移除当前激活的导入字体 -> 自动退回默认字体
  const added = await fonts.importLocalFont()
  assert.deepEqual(added, { id: 'imp-2', label: '思源宋体', family: 'Source Han Serif', format: 'opentype' })
  assert.equal(fonts.getImportedFonts().length, 2)
  preferences.set('font', { source: 'imported', id: 'imp-2', family: 'Source Han Serif', label: '思源宋体' })
  await fonts.removeImportedFont('imp-2')
  assert.deepEqual(removedIds, ['imp-2'])
  assert.deepEqual(preferences.get('font'), DEFAULT_FONT_PREF)

  // 6. 若磁盘上原缓存已丢失，init() 自动静默退回默认字体
  preferences.set('font', { source: 'managed', id: 'ibm-plex-mono', family: 'IBM Plex Mono', label: 'IBM Plex Mono' })
  await fonts.init()
  assert.deepEqual(preferences.get('font'), DEFAULT_FONT_PREF)
})
