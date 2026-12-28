import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { findFences } from '../src/editor/fences.js'
import { findLanguage } from '../src/core/languages.js'

const support = await findLanguage('Markdown').load()

function codesIn(doc) {
  const state = EditorState.create({ doc, extensions: support })
  return findFences(state, 0, doc.length, ensureSyntaxTree(state, doc.length, 5000)).map((fence) => fence.code)
}

test('只取代码本身，保留空行和缩进', () => {
  assert.deepEqual(codesIn('文\n\n```js\na\n\n  b\n```\n\n~~~\nc\n~~~\n'), ['a\n\n  b', 'c'])
})

test('引用里的代码块不带 > 符号', () => {
  assert.deepEqual(codesIn('> ```\n> a\n> b\n> ```\n'), ['a\nb'])
})

test('四个反引号的代码块里可以再写三个反引号', () => {
  assert.deepEqual(codesIn('````md\n```\na\n```\n````\n'), ['```\na\n```'])
})

test('没写结尾的代码块不处理，避免把后文当成代码', () => {
  assert.deepEqual(codesIn('```js\na\n\n后面的正文\n'), [])
})

test('空代码块没有可复制的内容', () => {
  assert.deepEqual(codesIn('```\n```\n').map((code) => code.trim()), [''])
  assert.deepEqual(codesIn('```\n\n```\n').map((code) => code.trim()), [''])
})
