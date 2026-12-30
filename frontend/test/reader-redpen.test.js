// 验证阅读模式红笔在图片说明、脚注与重复模板中的定位和显示位置。
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createAnnotationFromText } from '../src/core/annotations.js'
import { toText } from '../src/core/document.js'
import { MARKDOWN } from '../src/core/languages.js'
import { toHtml } from '../src/views/markdown.js'
import { applyReaderAnnotations, locateQuoteInContent } from '../src/views/reader-annotations.js'

const CONTEXT = 32
const visibleText = (markdown) => toHtml(markdown).replace(/<[^>]+>/g, '')

/** 返回文字第 nth 次（从 0 起）出现的位置。 */
function nthIndex(text, word, nth) {
  let at = -1
  for (let i = 0; i <= nth; i++) at = text.indexOf(word, at + 1)
  return at
}

/** 模拟在阅读页选中第 nth 处文字，返回定位到的原文区间。 */
function selectInReader(markdown, word, nth) {
  const page = visibleText(markdown)
  const at = nthIndex(page, word, nth)
  assert.ok(at >= 0, `阅读页中应有第 ${nth + 1} 处“${word}”`)
  return locateQuoteInContent(
    toText(markdown),
    word,
    page.slice(Math.max(0, at - CONTEXT), at),
    page.slice(at + word.length, at + word.length + CONTEXT),
    null,
    { markdown: true, occurrenceIndex: nth, totalRenderedOccurrences: page.split(word).length - 1 },
  )
}

let pageNodes = []
let drawn = []
const previous = { document: globalThis.document, NodeFilter: globalThis.NodeFilter }

/** 只实现红笔高亮所需的文本节点拆分，并记录每个 <mark> 在页面文字中的起点。 */
function textNode(value, base) {
  return {
    nodeValue: value,
    parentElement: null,
    parentNode: { insertBefore: (mark) => drawn.push({ id: mark.dataset.annotationId, at: base }) },
    splitText(offset) {
      const rest = textNode(this.nodeValue.slice(offset), base + offset)
      this.nodeValue = this.nodeValue.slice(0, offset)
      return rest
    },
  }
}

before(() => {
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  globalThis.document = {
    createTreeWalker() {
      let i = 0
      return { nextNode: () => pageNodes[i++] ?? null }
    },
    createElement: () => ({ dataset: {}, append() {} }),
  }
})

after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete globalThis[key]
    else globalThis[key] = value
  }
})

/** 返回标注画在页面文字中的位置。 */
function drawInReader(markdown, annotation, pageInfo = null) {
  const content = toText(markdown)
  const shown = pageInfo ? markdown.slice(pageInfo.from, pageInfo.to) : markdown
  pageNodes = [textNode(visibleText(shown), 0)]
  drawn = []
  const reader = { querySelector: () => null, querySelectorAll: () => [] }
  applyReaderAnnotations(reader, [annotation], { content, language: MARKDOWN }, pageInfo)
  return drawn[0]?.at
}

test('图片说明与正文用词相同时，选中正文不会改到图片说明', () => {
  const cases = [
    ['# 使用说明\n\n点击左上角的菜单。\n\n![主菜单](menu.png)\n\n主菜单分为四组。\n\n## 第二步', '主菜单', 0],
    ['下面是登录页。\n\n![登录页](a.png)\n\n登录页有两个按钮。', '登录页', 1],
    ['[![架构图](a.png)](b.html)\n\n架构图如下。', '架构图', 0],
  ]
  for (const [markdown, word, nth] of cases) {
    const want = markdown.lastIndexOf(word)
    assert.deepEqual(selectInReader(markdown, word, nth), { from: want, to: want + word.length, text: word })
  }
})

test('选区中间夹着图片时提示到编辑模式处理，避免采纳更改时删掉图片', () => {
  assert.equal(selectInReader('前面![图](a.png)后面', '前面后面', 0)?.ambiguous, true)
  assert.deepEqual(selectInReader('前面![图](a.png)后面', '后面', 0), { from: 13, to: 15, text: '后面' })
})

test('脚注说明中的重复文字能准确定位，真正的引用定义仍不参与匹配', () => {
  const footnote = 'The first model is small. The second model is large[^1].\n\n[^1]: The second model was trained for 10 days.'
  const want = footnote.lastIndexOf('model')
  assert.deepEqual(selectInReader(footnote, 'model', 2), { from: want, to: want + 5, text: 'model' })

  const reference = '见 [稿纸][1]。\n\n[1]: https://example.com/稿纸 "稿纸"\n\n稿纸很轻便。'
  const last = reference.lastIndexOf('稿纸')
  assert.deepEqual(selectInReader(reference, '稿纸', 1), { from: last, to: last + 2, text: '稿纸' })
})

test('重复模板中的红笔标注画在选中的那一处', () => {
  const tasks = ['A', 'B', 'C'].map((name) => `## Task ${name}\n\n- Owner: TBD\n- Status: pending\n- Notes: none`).join('\n\n')
  const page = visibleText(tasks)
  for (let nth = 0; nth < 3; nth++) {
    const from = nthIndex(tasks, 'pending', nth)
    const annotation = createAnnotationFromText(toText(tasks), { from, to: from + 7, kind: 'mark', id: `rp_${nth}` })
    assert.equal(drawInReader(tasks, annotation), nthIndex(page, 'pending', nth), `第 ${nth + 1} 处标注位置错误`)
  }

  // 分页文档：标注偏移相对全文，页面只显示后半部分。
  const pageStart = tasks.indexOf('## Task B')
  const pageInfo = { paginated: true, page: 1, from: pageStart, to: tasks.length }
  const from = nthIndex(tasks, 'pending', 2)
  const annotation = createAnnotationFromText(toText(tasks), { from, to: from + 7, kind: 'mark', id: 'rp_page' })
  assert.equal(drawInReader(tasks, annotation, pageInfo), nthIndex(visibleText(tasks.slice(pageStart)), 'pending', 1))
})
