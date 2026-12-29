// 测试 Markdown 与代码语法高亮标签映射、六级标题区分、视口装饰插件、阅读页层级及主题对比度。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ensureSyntaxTree, syntaxHighlighting } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { highlightTree } from '@lezer/highlight'
import { highlightStyle } from '../src/core/highlight.js'
import { findLanguage } from '../src/core/languages.js'
import { MIN_CONTRAST, PALETTES, contrastRatio } from '../src/core/themes.js'
import { buildMarkdownDecorations, markdownDecorations } from '../src/editor/markdown-decorations.js'

const markdownSupport = await findLanguage('Markdown').load()
const javascriptSupport = await findLanguage('JavaScript').load()
const pythonSupport = await findLanguage('Python').load()
const jsonSupport = await findLanguage('JSON').load()
const rustSupport = await findLanguage('Rust').load()

const SAMPLE_MARKDOWN = [
  '# 一级标题',
  '## 二级标题',
  '### 三级标题',
  '#### 四级标题',
  '##### 五级标题',
  '###### 六级标题',
  '',
  'Setext 一级',
  '===',
  '',
  'Setext 二级',
  '---',
  '',
  '普通正文 **中文粗体** 与 *中文斜体* 和 ***重点粗斜体*** 及 ~~删除线~~ 以及 `行内代码`。',
  '行内细节：\\*转义\\*、&mdash;、H~2~O、x^2^ 与 <kbd class="k">Ctrl+E</kbd>。',
  '',
  '<details>',
  '<summary>展开</summary>',
  '</details>',
  '',
  '> 引用文字，包含 **引用内粗体** 和 `引用内代码`。',
  '> 第二行引用。',
  '',
  '- 无序列表项',
  '1. 有序列表项',
  '- [ ] 未完成任务',
  '- [x] 已完成任务',
  '- [X] 大写完成任务',
  '',
  '链接 [相机说明书](https://example.com "说明") 与参考 [文档][ref-1]、裸链 https://example.com/a 和 <https://example.org>',
  '图片 ![架构图](docs/arch.png)',
  '',
  '[ref-1]: https://example.com/ref "参考标题"',
  '',
  '| 表头一 | 表头二 |',
  '| --- | :---: |',
  '| 单元格 | `表内代码` |',
  '',
  '***',
  '',
  '```js',
  'const answer = 42',
  '```',
  '',
  '```',
  'plain code',
  '```',
].join('\n')

/** 解析 highlightStyle 生成的样式表，按类名查实际 CSS 声明。 */
function parseStyleRules() {
  const rules = new Map()
  const raw = highlightStyle.module?.getRules() ?? ''
  for (const match of raw.matchAll(/\.([^\s{]+)\s*\{([^}]+)\}/g)) {
    rules.set(match[1], match[2])
  }
  return rules
}

/** 收集整篇文档经过 highlightStyle 高亮后的片段列表。 */
function collectHighlightSpans(doc, support = markdownSupport) {
  const state = EditorState.create({ doc, extensions: support })
  const tree = ensureSyntaxTree(state, doc.length, 5000)
  const spans = []
  highlightTree(tree, highlightStyle, (from, to, classes) => {
    spans.push({ from, to, text: doc.slice(from, to), classes: classes.split(/\s+/).filter(Boolean) })
  })
  return { state, tree, spans }
}

/** 返回匹配指定文本的高亮片段（含类名与合并后的 CSS 声明）。 */
function spanForText(spans, rules, text) {
  const hit = spans.find((span) => span.text === text)
  assert.ok(hit, `未找到高亮片段：${JSON.stringify(text)}`)
  return {
    ...hit,
    css: hit.classes.map((cls) => rules.get(cls) ?? '').join(';'),
  }
}

/** 返回指定装饰集合里的所有行装饰和行内标记装饰。 */
function collectDecorations(doc, decoSet) {
  const marks = []
  const lines = []
  const iter = decoSet.iter()
  while (iter.value) {
    const className = iter.value.spec?.attributes?.class ?? iter.value.spec?.class ?? ''
    if (iter.from === iter.to) {
      lines.push({ line: doc.lineAt(iter.from).number, from: iter.from, className })
    } else {
      marks.push({ from: iter.from, to: iter.to, text: doc.sliceString(iter.from, iter.to), className })
    }
    iter.next()
  }
  return { marks, lines }
}

// --- 最小 OKLab / color-mix 求值器，用于直接校验 tokens.css 的实际色值对比度 ---
const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const fromLinear = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.max(0, c) ** (1 / 2.4) - 0.055)
const hexToRgb = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
const rgbToHex = (rgb) => `#${rgb.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}`

function rgbToOklab([sr, sg, sb]) {
  const r = toLinear(sr)
  const g = toLinear(sg)
  const b = toLinear(sb)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

function oklabToRgb([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ]
}

function mixOklab(hexA, weightA, hexB) {
  const a = rgbToOklab(hexToRgb(hexA))
  const b = rgbToOklab(hexToRgb(hexB))
  return rgbToHex(oklabToRgb([
    a[0] * weightA + b[0] * (1 - weightA),
    a[1] * weightA + b[1] * (1 - weightA),
    a[2] * weightA + b[2] * (1 - weightA),
  ]))
}

function compositeOver(fgHex, alpha, bgHex) {
  const fg = hexToRgb(fgHex)
  const bg = hexToRgb(bgHex)
  return rgbToHex([
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ])
}

/** 按顶层逗号切分函数参数，跳过嵌套括号内的逗号。 */
function splitArgs(expr) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') depth++
    else if (expr[i] === ')') depth--
    else if (expr[i] === ',' && depth === 0) {
      parts.push(expr.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(expr.slice(start).trim())
  return parts
}

/** 解析 tokens.css 中的 OKLab color-mix 表达式并返回 { hex, alpha }。 */
function resolveToken(name, rawVars, seeds, cache) {
  if (cache.has(name)) return cache.get(name)
  if (name in seeds) return { hex: seeds[name], alpha: 1 }
  const expr = rawVars.get(name)
  assert.ok(expr, `tokens.css 缺少变量：${name}`)
  const result = evalColorExpr(expr, rawVars, seeds, cache)
  cache.set(name, result)
  return result
}

function evalColorExpr(expr, rawVars, seeds, cache) {
  const trimmed = expr.trim()
  if (trimmed === 'transparent') return { hex: null, alpha: 0 }
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return { hex: trimmed.toLowerCase(), alpha: 1 }
  const varMatch = /^var\((--[a-z0-9-]+)\)$/.exec(trimmed)
  if (varMatch) return resolveToken(varMatch[1], rawVars, seeds, cache)

  const mixMatch = /^color-mix\(in oklab,\s*([\s\S]+)\)$/.exec(trimmed)
  assert.ok(mixMatch, `无法求值颜色表达式：${trimmed}`)
  const [rawA, rawB] = splitArgs(mixMatch[1])
  const parsePart = (part) => {
    const pct = /\s+(\d+(?:\.\d+)?)%$/.exec(part)
    const colorExpr = pct ? part.slice(0, pct.index).trim() : part
    return { color: evalColorExpr(colorExpr, rawVars, seeds, cache), weight: pct ? Number(pct[1]) / 100 : null }
  }
  const a = parsePart(rawA)
  const b = parsePart(rawB)
  const wA = a.weight ?? (b.weight != null ? 1 - b.weight : 0.5)
  const wB = b.weight ?? 1 - wA
  if (a.color.alpha === 0) return { hex: b.color.hex, alpha: wB * b.color.alpha }
  if (b.color.alpha === 0) return { hex: a.color.hex, alpha: wA * a.color.alpha }
  return { hex: mixOklab(a.color.hex, wA / (wA + wB), b.color.hex), alpha: 1 }
}

test('highlightStyle 为 H1-H6 六级标题及全部 Markdown 语法结构分配区分明确的高亮规则', () => {
  const rules = parseStyleRules()
  const { spans } = collectHighlightSpans(SAMPLE_MARKDOWN)

  // H1-H6 六级标题各自拥有独立高亮类名、专属色变量与清晰字号/字重梯级
  const headings = [
    { text: ' 一级标题', token: '--md-heading-1', weight: '800', size: '1.65em' },
    { text: ' 二级标题', token: '--md-heading-2', weight: '750', size: '1.40em' },
    { text: ' 三级标题', token: '--md-heading-3', weight: '700', size: '1.22em' },
    { text: ' 四级标题', token: '--md-heading-4', weight: '700', size: '1.10em' },
    { text: ' 五级标题', token: '--md-heading-5', weight: '700', size: '1.02em' },
    { text: ' 六级标题', token: '--md-heading-6', weight: '600', size: '0.94em' },
  ]
  const headingClassKeys = new Set()
  for (const item of headings) {
    const span = spanForText(spans, rules, item.text)
    headingClassKeys.add(span.classes.join(' '))
    assert.ok(span.css.includes(`var(${item.token})`), `${item.text} 应使用 ${item.token}`)
    assert.match(span.css, new RegExp(`font-weight:\\s*${item.weight}`))
    assert.match(span.css, new RegExp(`font-size:\\s*${item.size.replace('.', '\\.')}`))
  }
  assert.equal(headingClassKeys.size, 6, 'H1-H6 必须映射为 6 个互不相同的高亮类')

  // Setext 一级/二级标题同样遵循 H1/H2 配色与字号
  assert.ok(spanForText(spans, rules, 'Setext 一级\n').css.includes('var(--md-heading-1)'))
  assert.ok(spanForText(spans, rules, 'Setext 二级\n').css.includes('var(--md-heading-2)'))

  // 粗体、斜体、粗斜体组合、删除线、转义、HTML 实体与上下标均有独立规则
  assert.match(spanForText(spans, rules, '中文粗体').css, /var\(--md-strong\)/)
  assert.match(spanForText(spans, rules, '中文粗体').css, /font-weight:\s*800/)
  assert.match(spanForText(spans, rules, '中文斜体').css, /var\(--md-emphasis\)/)
  assert.match(spanForText(spans, rules, '中文斜体').css, /font-style:\s*oblique 14deg/)
  const boldItalic = spanForText(spans, rules, '重点粗斜体').css
  assert.match(boldItalic, /font-weight:\s*800/)
  assert.match(boldItalic, /font-style:\s*oblique 14deg/)
  assert.match(spanForText(spans, rules, '删除线').css, /var\(--md-strike\)/)
  assert.match(spanForText(spans, rules, '删除线').css, /line-through/)
  assert.match(spanForText(spans, rules, '**').css, /var\(--md-mark\)/)
  assert.match(spanForText(spans, rules, '**').css, /font-weight:\s*400/)
  assert.match(spanForText(spans, rules, '~~').css, /text-decoration:\s*none/)
  assert.match(spanForText(spans, rules, '\\*').css, /var\(--syntax-escape\)/)
  assert.match(spanForText(spans, rules, '&mdash;').css, /var\(--syntax-escape\)/)
  assert.match(spanForText(spans, rules, '2').css, /var\(--md-special\)/)

  // Markdown 嵌入式 HTML 标签与属性得到完整 HTML 语法高亮（非纯黑正文）
  assert.match(spanForText(spans, rules, 'kbd').css, /var\(--syntax-type\)/)
  assert.match(spanForText(spans, rules, 'class').css, /var\(--syntax-property\)/)
  assert.match(spanForText(spans, rules, '=').css, /var\(--syntax-operator\)/)
  assert.match(spanForText(spans, rules, '"k"').css, /var\(--syntax-string\)/)
  assert.match(spanForText(spans, rules, 'details').css, /var\(--syntax-type\)/)

  // 行内代码、引用、链接文字 / URL / 参考标签 / 标题、分隔线与表头各自区分
  assert.match(spanForText(spans, rules, '行内代码').css, /var\(--md-code\)/)
  assert.match(spanForText(spans, rules, ' 引用文字，包含 ').css, /var\(--md-quote\)/)
  assert.match(spanForText(spans, rules, '引用内粗体').css, /var\(--md-strong\)/)
  assert.match(spanForText(spans, rules, '引用内代码').css, /var\(--md-code\)/)

  const linkLabel = spanForText(spans, rules, '相机说明书').css
  assert.match(linkLabel, /var\(--md-link\)/)
  assert.doesNotMatch(linkLabel, /underline/)
  assert.match(spanForText(spans, rules, 'https://example.com').css, /var\(--md-url\)/)
  assert.match(spanForText(spans, rules, 'https://example.com').css, /underline/)
  assert.match(spanForText(spans, rules, 'https://example.com/a').css, /var\(--md-url\)/)
  assert.match(spanForText(spans, rules, '[ref-1]').css, /var\(--md-label\)/)
  assert.match(spanForText(spans, rules, '"参考标题"').css, /var\(--syntax-string\)/)

  assert.match(spanForText(spans, rules, '***').css, /var\(--md-hr\)/)
  assert.match(spanForText(spans, rules, ' 表头一 ').css, /var\(--md-table-header\)/)
  assert.match(spanForText(spans, rules, 'const').css, /var\(--syntax-keyword\)/)
  assert.match(spanForText(spans, rules, '42').css, /var\(--syntax-number\)/)
})

test('代码语法高亮细致区分函数与属性、控制流与声明关键字、正则与字符串转义、运算符、自引用与宏装饰器', () => {
  const rules = parseStyleRules()

  // JavaScript：函数 vs 属性、控制流 vs 声明、正则 vs 字符串 vs 转义、this、运算符与括号
  const jsCode = 'import { a } from "x"\nexport async function greet(obj) {\n  if (this.ok) return obj.foo(/a\\d+/g, "hi\\n", 42, true)\n}\n'
  const { spans: jsSpans } = collectHighlightSpans(jsCode, javascriptSupport)

  assert.match(spanForText(jsSpans, rules, 'import').css, /var\(--syntax-control\)/)
  assert.match(spanForText(jsSpans, rules, 'if').css, /var\(--syntax-control\)/)
  assert.match(spanForText(jsSpans, rules, 'return').css, /var\(--syntax-control\)/)
  assert.match(spanForText(jsSpans, rules, 'function').css, /var\(--syntax-keyword\)/)
  assert.match(spanForText(jsSpans, rules, 'async').css, /var\(--syntax-keyword\)/)

  assert.match(spanForText(jsSpans, rules, 'greet').css, /var\(--syntax-function\)/)
  assert.match(spanForText(jsSpans, rules, 'foo').css, /var\(--syntax-function\)/)
  assert.match(spanForText(jsSpans, rules, 'ok').css, /var\(--syntax-property\)/)

  assert.match(spanForText(jsSpans, rules, '/a\\d+/g').css, /var\(--syntax-regexp\)/)
  assert.match(spanForText(jsSpans, rules, '"hi').css, /var\(--syntax-string\)/)
  assert.match(spanForText(jsSpans, rules, '\\n').css, /var\(--syntax-escape\)/)
  assert.match(spanForText(jsSpans, rules, 'this').css, /var\(--syntax-self\)/)
  assert.match(spanForText(jsSpans, rules, '.').css, /var\(--syntax-operator\)/)
  assert.match(spanForText(jsSpans, rules, '{').css, /var\(--syntax-punctuation\)/)

  // JSON：键名（propertyName）与字符串值颜色明确区分
  const { spans: jsonSpans } = collectHighlightSpans('{"name": "foolscap", "count": 3}', jsonSupport)
  assert.match(spanForText(jsonSpans, rules, '"name"').css, /var\(--syntax-property\)/)
  assert.match(spanForText(jsonSpans, rules, '"foolscap"').css, /var\(--syntax-string\)/)

  // Python：装饰器 @、控制流与定义关键字
  const { spans: pySpans } = collectHighlightSpans('@dataclass\ndef parse(x):\n    if x is None:\n        return "a\\n"\n', pythonSupport)
  assert.match(spanForText(pySpans, rules, '@').css, /var\(--syntax-meta\)/)
  assert.match(spanForText(pySpans, rules, 'def').css, /var\(--syntax-keyword\)/)
  assert.match(spanForText(pySpans, rules, 'if').css, /var\(--syntax-control\)/)
  assert.match(spanForText(pySpans, rules, 'parse').css, /var\(--syntax-function\)/)
  assert.match(spanForText(pySpans, rules, '\\n').css, /var\(--syntax-escape\)/)

  // Rust：宏调用与属性元信息
  const { spans: rsSpans } = collectHighlightSpans('#[derive(Debug)]\nfn main() { println!("hi"); let x = 1 + 2; }\n', rustSupport)
  assert.match(spanForText(rsSpans, rules, 'println').css, /var\(--syntax-macro\)/)
  assert.match(spanForText(rsSpans, rules, '#').css, /var\(--syntax-meta\)/)
  assert.match(spanForText(rsSpans, rules, '+').css, /var\(--syntax-operator\)/)
})

test('buildMarkdownDecorations 为六级标题前缀、行内 HTML、参考链接、上下标及全部语法生成准确装饰', () => {
  const state = EditorState.create({
    doc: SAMPLE_MARKDOWN,
    extensions: [markdownSupport, syntaxHighlighting(highlightStyle), markdownDecorations()],
  })
  const tree = ensureSyntaxTree(state, SAMPLE_MARKDOWN.length, 5000)
  const decoSet = buildMarkdownDecorations(state, [{ from: 0, to: SAMPLE_MARKDOWN.length }], tree)
  const { marks, lines } = collectDecorations(state.doc, decoSet)

  const hasMark = (className, text) =>
    marks.some((item) => item.className.split(/\s+/).includes(className) && item.text === text)
  const lineClasses = (lineNumber) => lines.filter((item) => item.line === lineNumber).map((item) => item.className)
  const lineOf = (prefix) => SAMPLE_MARKDOWN.split('\n').findIndex((line) => line.startsWith(prefix)) + 1

  // H1-H6 六级 ATX 标题符号与行类各自获得 cm-md-heading-mark-1..6 与 cm-md-h1..6-line 专属装饰
  const headingPrefixes = ['# 一级标题', '## 二级标题', '### 三级标题', '#### 四级标题', '##### 五级标题', '###### 六级标题']
  for (let level = 1; level <= 6; level++) {
    const hashes = '#'.repeat(level)
    assert.ok(hasMark('cm-md-heading-mark', hashes), `应为 ${hashes} 添加基础标题前缀类`)
    assert.ok(hasMark(`cm-md-heading-mark-${level}`, hashes), `应为 ${hashes} 添加 cm-md-heading-mark-${level}`)
    assert.ok(lineClasses(lineOf(headingPrefixes[level - 1])).includes(`cm-md-h${level}-line`), `H${level} 应添加 cm-md-h${level}-line`)
  }

  // Setext 一级/二级下划线标记同样归属到对应级别，且 H1/H2 行装饰挂载准确
  assert.ok(hasMark('cm-md-heading-mark-1', '==='))
  assert.ok(hasMark('cm-md-heading-mark-2', '---'))
  assert.ok(lineClasses(lineOf('===')).includes('cm-md-h1-line'))
  assert.equal(lineClasses(lineOf('Setext 一级')).includes('cm-md-h1-line'), false)
  assert.ok(lineClasses(lineOf('---')).includes('cm-md-h2-line'))
  assert.equal(lineClasses(lineOf('### 三级标题')).includes('cm-md-h1-line'), false)

  // 粗体、斜体、嵌套粗斜体与删除线装饰仅包裹正文区间（不含两端界定符），避免删除线与描边渗到符号上
  assert.ok(hasMark('cm-md-strong', '中文粗体'))
  assert.ok(hasMark('cm-md-emphasis', '中文斜体'))
  assert.ok(hasMark('cm-md-strike', '删除线'))
  assert.equal(marks.some((item) => item.className === 'cm-md-strike' && item.text.includes('~~')), false)
  assert.ok(marks.some((item) => item.className === 'cm-md-strong' && item.text.includes('重点粗斜体')))
  assert.ok(marks.some((item) => item.className === 'cm-md-emphasis' && item.text.includes('重点粗斜体')))

  // 行内 HTML 标签、参考链接标签、链接标题与上下标装饰
  assert.ok(hasMark('cm-md-html-tag', '<kbd class="k">'))
  assert.ok(hasMark('cm-md-html-tag', '</kbd>'))
  assert.ok(hasMark('cm-md-link-label', '[ref-1]'))
  assert.ok(hasMark('cm-md-link-title', '"参考标题"'))
  assert.ok(hasMark('cm-md-sub', '~2~'))
  assert.ok(hasMark('cm-md-sup', '^2^'))

  // 行内代码胶囊，且不误伤围栏代码正文
  assert.ok(hasMark('cm-md-inline-code', '`行内代码`'))
  assert.ok(hasMark('cm-md-inline-code', '`引用内代码`'))
  assert.ok(hasMark('cm-md-inline-code', '`表内代码`'))
  assert.equal(marks.some((item) => item.className === 'cm-md-inline-code' && item.text.includes('plain code')), false)
  assert.equal(marks.some((item) => item.className === 'cm-md-inline-code' && item.text.includes('const answer')), false)

  // 强调、删除线、代码围栏与语言标识
  assert.ok(hasMark('cm-md-mark', '**'))
  assert.ok(hasMark('cm-md-mark', '*'))
  assert.ok(hasMark('cm-md-mark', '~~'))
  assert.ok(hasMark('cm-md-code-mark', '`'))
  assert.ok(hasMark('cm-md-code-mark', '```'))
  assert.ok(hasMark('cm-md-code-info', 'js'))

  // 引用行与引用符号（不外溢到后续空行）
  const quoteStart = lineOf('> 引用文字')
  assert.ok(hasMark('cm-md-quote-mark', '>'))
  assert.ok(lineClasses(quoteStart).includes('cm-md-quote-line'))
  assert.ok(lineClasses(quoteStart + 1).includes('cm-md-quote-line'))
  assert.equal(lineClasses(quoteStart + 2).includes('cm-md-quote-line'), false)

  // 列表符号与任务清单区分未完成 / 已完成（兼容大小写 X），已完成项正文带微渲染弱化类
  assert.ok(hasMark('cm-md-list-mark', '-'))
  assert.ok(hasMark('cm-md-list-mark', '1.'))
  assert.ok(hasMark('cm-md-task-todo', '[ ]'))
  assert.ok(hasMark('cm-md-task-done', '[x]'))
  assert.ok(hasMark('cm-md-task-done', '[X]'))
  assert.ok(hasMark('cm-md-task-done-text', ' 已完成任务'))
  assert.ok(hasMark('cm-md-task-done-text', ' 大写完成任务'))
  assert.equal(hasMark('cm-md-task-done-text', ' 未完成任务'), false)

  // 链接符号与图片区分
  assert.ok(hasMark('cm-md-link-mark', '['))
  assert.ok(hasMark('cm-md-link-mark', ']'))
  assert.ok(hasMark('cm-md-link-mark', '('))
  assert.ok(hasMark('cm-md-link-mark', ')'))
  assert.ok(hasMark('cm-md-link-mark', '<'))
  assert.ok(hasMark('cm-md-link-mark', '>'))
  assert.ok(hasMark('cm-md-image', '![架构图](docs/arch.png)'))
  assert.ok(hasMark('cm-md-image-mark', '!['))
  assert.ok(hasMark('cm-md-image-alt', '架构图'))

  // GFM 表头行与分隔符
  assert.ok(lineClasses(lineOf('| 表头一')).includes('cm-md-table-header'))
  assert.ok(hasMark('cm-md-table-delimiter', '|'))
  assert.ok(hasMark('cm-md-table-delimiter', '| --- | :---: |'))

  // 水平分隔线行与标记
  assert.ok(lineClasses(lineOf('***')).includes('cm-md-hr-line'))
  assert.ok(hasMark('cm-md-hr', '***'))
})

test('视口范围裁剪生效，且非 Markdown 或未加载语言的文档返回空装饰', () => {
  const mdState = EditorState.create({ doc: SAMPLE_MARKDOWN, extensions: markdownSupport })
  const mdTree = ensureSyntaxTree(mdState, SAMPLE_MARKDOWN.length, 5000)
  const visibleEnd = mdState.doc.line(2).to
  const partial = collectDecorations(mdState.doc, buildMarkdownDecorations(mdState, [{ from: 0, to: visibleEnd }], mdTree))
  assert.ok(partial.marks.some((item) => item.className.includes('cm-md-heading-mark-1') && item.text === '#'))
  assert.ok(partial.marks.some((item) => item.className.includes('cm-md-heading-mark-2') && item.text === '##'))
  assert.equal(partial.marks.some((item) => item.className.includes('cm-md-heading-mark-6')), false)
  assert.equal(partial.marks.some((item) => item.className === 'cm-md-code-info'), false)
  assert.equal(partial.lines.some((item) => item.className === 'cm-md-hr-line'), false)

  // JavaScript 文档不产生 Markdown 装饰
  const jsDoc = 'const x = "# not markdown"\n// > quote\n'
  const jsState = EditorState.create({ doc: jsDoc, extensions: javascriptSupport })
  const jsTree = ensureSyntaxTree(jsState, jsDoc.length, 5000)
  assert.equal(buildMarkdownDecorations(jsState, [{ from: 0, to: jsDoc.length }], jsTree).size, 0)

  // 未加载语言的文档（如超过 2 MB 关闭语法解析的大文件）立即返回空装饰
  const plainState = EditorState.create({ doc: SAMPLE_MARKDOWN })
  assert.equal(buildMarkdownDecorations(plainState, [{ from: 0, to: SAMPLE_MARKDOWN.length }]).size, 0)
})

test('tokens.css、editor.css 与 reader.css 满足三色推导、半透明底色、阅读页梯级及 10 套主题全量 WCAG AA 对比度', () => {
  const tokensCss = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8')
  const rawVars = new Map([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]))
  const mdDecls = [...rawVars.entries()].filter(([name]) => name.startsWith('--md-'))
  const syntaxDecls = [...rawVars.entries()].filter(([name]) => name.startsWith('--syntax-'))
  assert.ok(mdDecls.length >= 34, '应定义完整的 --md-* 语义与装饰令牌')
  assert.ok(syntaxDecls.length >= 15, '应定义细致分层的 --syntax-* 代码语义令牌')

  for (const [name, value] of mdDecls) {
    assert.match(value, /^color-mix\(in oklab,/, `${name} 必须由 color-mix(in oklab, ...) 推导`)
    assert.doesNotMatch(value, /#[0-9a-f]{3,8}\b|rgb\(/i, `${name} 不得写死独立色值，只能从主题种子与语法变量推导`)
    if (/(?:-bg(?:-\d|-active)?|-bar|-border|-rule)$/.test(name)) {
      assert.match(value, /\btransparent\b/, `${name} 必须为半透明，避免遮挡 CodeMirror 下层选区`)
    }
  }

  for (const [name, value] of syntaxDecls) {
    assert.match(value, /^color-mix\(in oklab,/, `${name} 必须由 color-mix(in oklab, ...) 推导`)
  }

  // 直接按 tokens.css 中的 OKLab color-mix 公式校验全部 10 套主题的 H1-H6 与全部代码语义色 >= 4.5:1
  for (const palette of PALETTES) {
    for (const mode of ['light', 'dark']) {
      const { paper, ink, accent } = palette[mode]
      const seeds = { '--paper': paper, '--ink': ink, '--accent': accent }
      const cache = new Map()
      const codeLineBg = compositeOver(ink, 0.04, paper)
      const headingHexes = new Set()

      for (let level = 1; level <= 6; level++) {
        const heading = resolveToken(`--md-heading-${level}`, rawVars, seeds, cache)
        const textCR = contrastRatio(heading.hex, paper)
        headingHexes.add(heading.hex)
        assert.ok(textCR >= MIN_CONTRAST, `${palette.id}.${mode} H${level} 对比度 ${textCR.toFixed(2)} 低于 ${MIN_CONTRAST}`)
      }
      assert.equal(headingHexes.size, 6, `${palette.id}.${mode} 的 H1-H6 必须解析为 6 个不同色值`)

      for (const proseToken of ['--md-strong', '--md-emphasis', '--md-strike', '--md-quote', '--md-task-done-text', '--md-link', '--md-url', '--md-special']) {
        const cr = contrastRatio(resolveToken(proseToken, rawVars, seeds, cache).hex, paper)
        assert.ok(cr >= MIN_CONTRAST, `${palette.id}.${mode} ${proseToken} 对比度 ${cr.toFixed(2)} 低于 ${MIN_CONTRAST}`)
      }

      for (const [name] of syntaxDecls) {
        const token = resolveToken(name, rawVars, seeds, cache)
        const cr = contrastRatio(token.hex, codeLineBg)
        assert.ok(cr >= MIN_CONTRAST, `${palette.id}.${mode} ${name} 在代码块底色上对比度 ${cr.toFixed(2)} 低于 ${MIN_CONTRAST}`)
      }

      const label = resolveToken('--md-label', rawVars, seeds, cache)
      const labelBg = resolveToken('--md-label-bg', rawVars, seeds, cache)
      assert.ok(contrastRatio(label.hex, compositeOver(labelBg.hex, labelBg.alpha, paper)) >= MIN_CONTRAST)
    }
  }

  const editorCss = readFileSync(new URL('../src/styles/editor.css', import.meta.url), 'utf8')
  for (const cls of [
    'cm-md-heading-mark-1',
    'cm-md-heading-mark-2',
    'cm-md-heading-mark-3',
    'cm-md-heading-mark-4',
    'cm-md-heading-mark-5',
    'cm-md-heading-mark-6',
    'cm-md-strong',
    'cm-md-emphasis',
    'cm-md-strike',
    'cm-md-mark',
    'cm-md-quote-mark',
    'cm-md-list-mark',
    'cm-md-task-todo',
    'cm-md-task-done',
    'cm-md-code-info',
    'cm-md-image-mark',
    'cm-md-image-alt',
    'cm-md-link-label',
    'cm-md-table-delimiter',
  ]) {
    assert.match(editorCss, new RegExp(`\\.${cls}\\s*,\\s*\\.${cls}\\s*(?:>\\s*)?span`), `${cls} 需同时覆盖内嵌高亮 span`)
  }
  assert.match(editorCss, /\.cm-editor\s+\.code-line\s+span\s*\{\s*font-size:\s*var\(--font-size\);\s*-webkit-text-stroke:\s*0;/, '围栏代码块内不得被标题字号或描边影响')
  assert.match(editorCss, /@media\s*\(forced-colors:\s*active\)/, '应提供高对比度模式回退样式')

  const readerCss = readFileSync(new URL('../src/styles/reader.css', import.meta.url), 'utf8')
  for (let level = 1; level <= 6; level++) {
    assert.match(readerCss, new RegExp(`#reader\\s+h${level}\\b[^}]*--md-heading-${level}`), `阅读模式 h${level} 应使用 --md-heading-${level}`)
  }
  assert.match(readerCss, /#reader\s+pre\s+code\s+span\s*\{\s*font-size:\s*inherit;/, '阅读模式代码块内不得被标题字号撑开')
  assert.match(readerCss, /#reader\s+th\s*\{[^}]*background:\s*var\(--raised\)/, '阅读模式表头应有柔和底色')
})
