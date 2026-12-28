import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Text } from '@codemirror/state'
import { createCommands } from '../src/app/commands.js'
import { createDrafts } from '../src/app/drafts.js'
import { createFiles } from '../src/app/files.js'
import { loadPreferences } from '../src/app/preferences.js'
import { isDirty } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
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
  assert.deepEqual(JSON.parse(storage.preferences), { theme: 'system', fontSize: 15, wrap: false, lineNumbers: true })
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
