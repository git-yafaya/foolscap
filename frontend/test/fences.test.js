import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { fencedCodeAt } from '../src/fences.js'
import { findLanguage } from '../src/languages.js'

const support = await findLanguage('Markdown').load()

function codeAt(doc, marker) {
  const state = EditorState.create({ doc, extensions: support })
  return fencedCodeAt(state, doc.indexOf(marker), ensureSyntaxTree(state, doc.length, 5000))
}

test('只取代码本身，保留空行和缩进', () => {
  assert.equal(codeAt('文\n\n```js\na\n\n  b\n```\n', '```js'), 'a\n\n  b')
})

test('引用里的代码块不带 > 符号', () => {
  assert.equal(codeAt('> ```\n> a\n> b\n> ```\n', '```'), 'a\nb')
})

test('空代码块得到空文本，普通段落没有代码块', () => {
  assert.equal(codeAt('```\n```\n', '```'), '')
  assert.equal(codeAt('普通文字', '通'), null)
})
