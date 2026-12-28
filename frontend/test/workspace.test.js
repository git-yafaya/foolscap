import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkspace } from '../src/core/workspace.js'

const namesOf = (workspace) => workspace.docs.map((doc) => doc.name)

test('新建时名称不重复，关掉最后一个会补空白文档', () => {
  const workspace = createWorkspace()
  workspace.addBlank()
  workspace.addBlank()
  assert.deepEqual(namesOf(workspace), ['未命名', '未命名 2'])
  for (const doc of workspace.docs) workspace.remove(doc)
  assert.deepEqual(namesOf(workspace), ['未命名'])
  assert.equal(workspace.active, workspace.docs[0])
})

test('关闭当前文档后切到相邻的，切换可以首尾循环', () => {
  const workspace = createWorkspace()
  for (let i = 0; i < 3; i++) workspace.addBlank()
  const [first, second, third] = workspace.docs
  workspace.activate(second)
  workspace.remove(second)
  assert.equal(workspace.active, third)
  workspace.cycle(1)
  assert.equal(workspace.active, first)
  workspace.cycle(-1)
  assert.equal(workspace.active, third)
})

test('只在真正变化时发事件', () => {
  const workspace = createWorkspace()
  workspace.addBlank()
  const events = []
  workspace.on('change', (doc, changed) => events.push(changed))
  workspace.on('activate', () => events.push('activate'))
  workspace.update(workspace.active, { eol: '\r\n' })
  workspace.activate(workspace.active)
  workspace.update(workspace.active, { eol: '\n' })
  assert.deepEqual(events, [{ eol: '\n' }])
})
