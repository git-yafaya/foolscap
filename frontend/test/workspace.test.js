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

test('支持按索引插入文档与拖拽重排 move 并发出 reorder 事件', () => {
  const workspace = createWorkspace()
  for (let i = 0; i < 3; i++) workspace.addBlank()
  const [first, second, third] = workspace.docs
  const reorders = []
  workspace.on('reorder', (doc, to, from) => reorders.push({ name: doc.name, to, from }))

  assert.equal(workspace.move(first, 2), true)
  assert.deepEqual(namesOf(workspace), ['未命名 2', '未命名 3', '未命名'])
  assert.deepEqual(reorders, [{ name: '未命名', to: 2, from: 0 }])

  // 越界索引会被钳制，原地移动不触发事件
  assert.equal(workspace.move(first, 99), false)
  assert.equal(workspace.move(third, -5), true)
  assert.deepEqual(namesOf(workspace), ['未命名 3', '未命名 2', '未命名'])

  // 删除后按原索引重新插入
  workspace.remove(second)
  assert.deepEqual(namesOf(workspace), ['未命名 3', '未命名'])
  workspace.add(second, { index: 1 })
  assert.deepEqual(namesOf(workspace), ['未命名 3', '未命名 2', '未命名'])
})
