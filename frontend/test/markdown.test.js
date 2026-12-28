import assert from 'node:assert/strict'
import { test } from 'node:test'
import { slugOf, toHtml } from '../src/views/markdown.js'

test('支持任务清单和表格，不显示开头的 YAML', () => {
  const html = toHtml('---\ntitle: 甲\n---\n- [x] 订票\n\n| 名 |\n| - |\n| 乙 |\n')
  assert.match(html, /checkbox/)
  assert.match(html, /<td>乙<\/td>/)
  assert.doesNotMatch(html, /title/)
})

test('代码块内容和语言名都会转义', () => {
  const html = toHtml('```js"onx=1\n<b>&\n```\n')
  assert.match(html, /data-language="js&quot;onx=1"/)
  assert.match(html, /&lt;b&gt;&amp;/)
})

test('标题锚点', () => {
  assert.equal(slugOf('快速 开始：Setup!'), '快速-开始setup')
})
