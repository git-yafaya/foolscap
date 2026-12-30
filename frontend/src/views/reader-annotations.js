// 本模块负责阅读模式下的红笔高亮包裹、选区回映原文消歧（含跨格式投影映射）、选区锚框定位与右键校对菜单。
import { MARKDOWN } from '../core/languages.js'
import { matchFrontmatter } from '../core/markdown-tasks.js'
import { openMenu } from '../ui/menu.js'

const MAX_READER_MARK_CHARS = 2_000_000
const MAX_REPLACE_PREVIEW = 20
const CONTEXT_WINDOW_CHARS = 32
const SOURCE_CONTEXT_SLICE = 96
const MAX_INLINE_DEPTH = 16

const FENCE_OPEN_RE = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/
const FENCE_CLOSE_RE = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/
// 仅匹配阅读页真正隐藏的引用定义（地址后至多带一个标题）；`[^1]: 一段说明` 这类脚注会照常显示，不能跳过。
const REF_DEF_LINE_RE =
  /^[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*(?:<[^>\r\n]*>|[^<\s]\S*)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*$/
const TABLE_DELIM_LINE_RE = /^[ \t]*\|?[ \t:|-]+\|[ \t:|-]*$/
const HR_LINE_RE = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const LINE_BLOCK_PREFIX_RE = /^(?:[ \t]{0,3}(?:>[ \t]?)+|[ \t]{0,3}#{1,6}[ \t]+|[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/
const WORD_CHAR_RE = /[\p{L}\p{N}]/u
const ESCAPABLE_RE = /^[\\`*_{}[\]()#+\-.!~|<>]/
const INLINE_HTML_OPEN_RE = /^<([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>\r\n]*)?>/
const INLINE_HTML_VOID_RE = /^<(?:br|hr|img|input|wbr)(?:\s[^>\r\n]*)?\/?>/i
const INLINE_HTML_CLOSE_RE = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>/

/** 截断阅读模式行内改字预览并压平空白，避免角标过长破坏段落排版。 */
function clipReplacement(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return flat.length > MAX_REPLACE_PREVIEW ? `${flat.slice(0, MAX_REPLACE_PREVIEW - 1)}…` : flat
}

/** 拆掉阅读页中已有的红笔 <mark> 包裹并合并相邻文本节点，便于即时重绘标注且不丢失滚动位置。 */
export function clearReaderMarks(reader) {
  const marks = reader?.querySelectorAll?.('mark.redpen-mark') ?? []
  if (!marks.length) return
  for (const mark of marks) {
    const parent = mark.parentNode
    if (!parent) continue
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark)
    mark.remove()
  }
  reader.normalize?.()
}

/** 收集阅读页内可高亮的文本节点及其拼接偏移表（跳过代码块复制按钮与分页栏）。 */
function collectReaderTextSegments(reader) {
  const root = reader.querySelector?.('.reader-page-body') ?? reader
  if (typeof document.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') return { fullText: '', segments: [] }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const segments = []
  let fullText = ''
  let node = walker.nextNode()
  while (node) {
    const parent = node.parentElement
    if (node.nodeValue && !parent?.closest?.('.copy-button, .reader-pager')) {
      const start = fullText.length
      fullText += node.nodeValue
      segments.push({ node, start, end: fullText.length })
    }
    node = walker.nextNode()
  }
  return { fullText, segments }
}

/** 剥离短 Markdown 上下文片段中的格式标记（粗斜体、链接目标、表格分隔符、列表与引用符号），用于与渲染纯文本比对。 */
function stripMarkdownContext(raw) {
  if (!raw) return ''
  return String(raw)
    .replace(/^[ \t]*\|?[ \t:|-]+\|[ \t:|-]*$/gm, '')
    .replace(/!?\[([^\]\r\n]*)\]\([^)\r\n]*\)/g, '$1')
    .replace(/\]\([^)\r\n]*\)/g, '')
    .replace(/<\/?[a-zA-Z][^>\r\n]*>/g, '')
    .replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, '')
    .replace(/(\*\*|__|~~|`+|\*|_|\|)/g, '')
    .replace(/[[\]]/g, '')
}

const compactText = (text) => String(text ?? '').replace(/\s+/g, '')

function commonSuffixLength(a, b) {
  let len = 0
  const max = Math.min(a.length, b.length)
  while (len < max && a.charCodeAt(a.length - 1 - len) === b.charCodeAt(b.length - 1 - len)) len++
  return len
}

function commonPrefixLength(a, b) {
  let len = 0
  const max = Math.min(a.length, b.length)
  while (len < max && a.charCodeAt(len) === b.charCodeAt(len)) len++
  return len
}

/** 查找未跨空行（\n\n）的配对闭合分隔符位置（用于 ** / * / __ / _ / ~~）。 */
function findInlineDelimiterClose(source, start, limit, delim) {
  const dLen = delim.length
  const ch = delim[0]
  let i = start
  while (i + dLen <= limit) {
    if (source[i] === '\\' && i + 1 < limit) {
      i += 2
      continue
    }
    if (source[i] === '`') {
      let ticks = 1
      while (i + ticks < limit && source[i + ticks] === '`') ticks++
      const close = source.indexOf('`'.repeat(ticks), i + ticks)
      if (close !== -1 && close < limit) {
        i = close + ticks
        continue
      }
      i += ticks
      continue
    }
    if (source[i] === '\n' && (source[i + 1] === '\n' || (source[i + 1] === '\r' && source[i + 2] === '\n'))) {
      return -1
    }
    if (source.startsWith(delim, i)) {
      const prev = i > start ? source[i - 1] : ''
      const prevIsSpace = !prev || /\s/.test(prev)
      if (!prevIsSpace && i > start) {
        if (ch !== '*' && ch !== '_' && ch !== '~') return i
        let runStart = i
        while (runStart > start && source[runStart - 1] === ch) runStart--
        let runEnd = i + dLen
        while (runEnd < limit && source[runEnd] === ch) runEnd++
        const runLen = runEnd - runStart
        const after = runEnd < limit ? source[runEnd] : ''
        const intrawordUnderscore = ch === '_' && WORD_CHAR_RE.test(after)
        if (!intrawordUnderscore) {
          // 单星号/单下划线不误匹配成对双符，但三连符（*** / ___）可同时闭合内外层。
          if (dLen === 1 && (runLen === 1 || runLen === 3)) return i
          if (dLen === 2 && runLen === 2) return i
          if (dLen === 2 && runLen === 3) return runEnd - 2
          if (dLen === 3 && runLen >= 3) return i
        }
        i = runEnd
        continue
      }
    }
    i++
  }
  return -1
}

/** 查找 Markdown 链接/图片中 `[label]` 的配对 `]` 以及紧随其后的 `(url)` 或 `[ref]` 结尾偏移。 */
function matchInlineLinkOrImage(source, start, limit) {
  const isImage = source[start] === '!'
  const openBracket = isImage ? start + 1 : start
  if (source[openBracket] !== '[') return null

  let depth = 1
  let i = openBracket + 1
  let closeBracket = -1
  while (i < limit) {
    if (source[i] === '\\' && i + 1 < limit) {
      i += 2
      continue
    }
    if (source[i] === '`') {
      let ticks = 1
      while (i + ticks < limit && source[i + ticks] === '`') ticks++
      const close = source.indexOf('`'.repeat(ticks), i + ticks)
      if (close !== -1 && close < limit) {
        i = close + ticks
        continue
      }
      i += ticks
      continue
    }
    if (source[i] === '\n' && (source[i + 1] === '\n' || (source[i + 1] === '\r' && source[i + 2] === '\n'))) {
      return null
    }
    if (source[i] === '[') depth++
    else if (source[i] === ']') {
      depth--
      if (depth === 0) {
        closeBracket = i
        break
      }
    }
    i++
  }
  if (closeBracket < 0) return null

  const nextIdx = closeBracket + 1
  // 内联目标 [label](url)
  if (nextIdx < limit && source[nextIdx] === '(') {
    let parenDepth = 1
    let j = nextIdx + 1
    while (j < limit && parenDepth > 0 && source[j] !== '\n' && source[j] !== '\r') {
      if (source[j] === '\\' && j + 1 < limit) {
        j += 2
        continue
      }
      if (source[j] === '(') parenDepth++
      else if (source[j] === ')') parenDepth--
      j++
    }
    if (parenDepth === 0) {
      return {
        outerFrom: start,
        outerTo: j,
        innerFrom: openBracket + 1,
        innerTo: closeBracket,
      }
    }
  }

  // 引用链接 [label][ref]
  if (nextIdx < limit && source[nextIdx] === '[') {
    let j = nextIdx + 1
    while (j < limit && source[j] !== ']' && source[j] !== '\n' && source[j] !== '\r') {
      if (source[j] === '\\' && j + 1 < limit) {
        j += 2
        continue
      }
      j++
    }
    if (j < limit && source[j] === ']') {
      return {
        outerFrom: start,
        outerTo: j + 1,
        innerFrom: openBracket + 1,
        innerTo: closeBracket,
      }
    }
  }

  return null
}

/** 检查当前行内是否存在未在本行闭合的 HTML 注释起点（跳过行内代码 `...`），无则返回 -1。 */
function findUnclosedHtmlComment(source, from, to) {
  let i = from
  while (i < to) {
    if (source[i] === '`') {
      let ticks = 1
      while (i + ticks < to && source[i + ticks] === '`') ticks++
      const close = source.indexOf('`'.repeat(ticks), i + ticks)
      i = close !== -1 && close + ticks <= to ? close + ticks : i + ticks
      continue
    }
    if (source.startsWith('<!--', i)) {
      const close = source.indexOf('-->', i + 4)
      if (close === -1 || close + 3 > to) return i
      i = close + 3
      continue
    }
    i++
  }
  return -1
}

/**
 * 将 Markdown 源码投影为“阅读模式可见文本 + 逐字符源码偏移 + 完整行内格式跨度表”，
 * 用于精确支持跨粗体、斜体、删除线、行内代码、链接与行内 HTML 标签的选区定位与安全替换。
 */
function projectVisibleMarkdown(source, { stripFrontmatter = true } = {}) {
  const fmLen = stripFrontmatter ? matchFrontmatter(source).length : 0
  const chars = []
  const charSrcIndex = []
  const inlineSpans = []

  const emitChar = (ch, srcIdx) => {
    chars.push(ch)
    charSrcIndex.push(srcIdx)
  }

  const projectInline = (from, to, depth) => {
    let i = from
    while (i < to) {
      const ch = source[i]

      // 1. HTML 注释完全不可见
      if (ch === '<' && source.startsWith('<!--', i)) {
        const end = source.indexOf('-->', i + 4)
        i = end !== -1 && end + 3 <= to ? end + 3 : to
        continue
      }

      // 2. 反斜杠转义：反斜杠本身不可见，紧随符号可见
      if (ch === '\\' && i + 1 < to && ESCAPABLE_RE.test(source[i + 1])) {
        const visStart = chars.length
        emitChar(source[i + 1], i + 1)
        inlineSpans.push({ outerFrom: i, outerTo: i + 2, visStart, visEnd: chars.length })
        i += 2
        continue
      }

      // 3. 行内代码 `...`（跳过内部格式解析，遵循 CommonMark 单空格剥离）
      if (ch === '`') {
        let ticks = 1
        while (i + ticks < to && source[i + ticks] === '`') ticks++
        const delim = '`'.repeat(ticks)
        let close = source.indexOf(delim, i + ticks)
        while (close !== -1 && close + ticks <= to) {
          if (source[close - 1] !== '`' && source[close + ticks] !== '`') break
          close = source.indexOf(delim, close + 1)
        }
        if (close !== -1 && close + ticks <= to && !source.slice(i + ticks, close).includes('\n\n')) {
          let innerFrom = i + ticks
          let innerTo = close
          if (
            innerTo - innerFrom >= 2 &&
            source[innerFrom] === ' ' &&
            source[innerTo - 1] === ' ' &&
            source.slice(innerFrom, innerTo).trim() !== ''
          ) {
            innerFrom += 1
            innerTo -= 1
          }
          const visStart = chars.length
          for (let k = innerFrom; k < innerTo; k++) {
            if (source[k] === '\r') continue
            emitChar(source[k], k)
          }
          if (chars.length > visStart) {
            inlineSpans.push({ outerFrom: i, outerTo: close + ticks, visStart, visEnd: chars.length })
          }
          i = close + ticks
          continue
        }
        for (let k = 0; k < ticks; k++) emitChar('`', i + k)
        i += ticks
        continue
      }

      // 4. 链接与图片 [label](url) / ![alt](url) / [label][ref]
      if (depth < MAX_INLINE_DEPTH && (ch === '[' || (ch === '!' && source[i + 1] === '['))) {
        const link = matchInlineLinkOrImage(source, i, to)
        if (link) {
          const visStart = chars.length
          // 图片说明不显示在阅读页中，只留零宽跨度，供映射时识别选区是否跨过图片。
          if (ch !== '!') projectInline(link.innerFrom, link.innerTo, depth + 1)
          if (ch === '!' || chars.length > visStart) {
            inlineSpans.push({
              outerFrom: link.outerFrom,
              outerTo: link.outerTo,
              visStart,
              visEnd: chars.length,
            })
          }
          i = link.outerTo
          continue
        }
      }

      // 5. 成对格式符 *** / ___ / ** / __ / ~~ / * / _
      if (depth < MAX_INLINE_DEPTH && (ch === '*' || ch === '_' || ch === '~')) {
        let run = 1
        while (i + run < to && source[i + run] === ch && run < 3) run++
        const prev = i > from ? source[i - 1] : ''
        const next = i + run < to ? source[i + run] : ''
        const validOpener =
          (ch !== '~' || run === 2) &&
          Boolean(next) &&
          !/\s/.test(next) &&
          !(ch === '_' && WORD_CHAR_RE.test(prev))

        if (validOpener) {
          const delim = ch.repeat(run)
          const close = findInlineDelimiterClose(source, i + run, to, delim)
          if (close > i + run) {
            const visStart = chars.length
            projectInline(i + run, close, depth + 1)
            if (chars.length > visStart) {
              inlineSpans.push({
                outerFrom: i,
                outerTo: close + run,
                visStart,
                visEnd: chars.length,
              })
            }
            i = close + run
            continue
          }
        }
      }

      // 6. 行内 HTML 标签（成对标签记录为格式跨度，空标签直接跳过）
      if (depth < MAX_INLINE_DEPTH && ch === '<') {
        const slice = source.slice(i, Math.min(to, i + 128))
        const voidMatch = INLINE_HTML_VOID_RE.exec(slice)
        if (voidMatch) {
          i += voidMatch[0].length
          continue
        }
        const openMatch = INLINE_HTML_OPEN_RE.exec(slice)
        if (openMatch) {
          const tagName = openMatch[1]
          const tagEnd = i + openMatch[0].length
          const closeRe = new RegExp(`</${tagName}\\s*>`, 'i')
          const closeMatch = closeRe.exec(source.slice(tagEnd, to))
          if (closeMatch) {
            const closeStart = tagEnd + closeMatch.index
            const closeEnd = closeStart + closeMatch[0].length
            const visStart = chars.length
            projectInline(tagEnd, closeStart, depth + 1)
            if (chars.length > visStart) {
              inlineSpans.push({ outerFrom: i, outerTo: closeEnd, visStart, visEnd: chars.length })
            }
            i = closeEnd
            continue
          }
          i = tagEnd
          continue
        }
        const closeTagMatch = INLINE_HTML_CLOSE_RE.exec(slice)
        if (closeTagMatch) {
          i += closeTagMatch[0].length
          continue
        }
      }

      if (ch === '\r') {
        i++
        continue
      }
      // 表格竖线分隔符不进入可见文本
      if (ch === '|') {
        i++
        continue
      }

      emitChar(ch, i)
      i++
    }
  }

  // 按行切分处理块级结构（围栏代码块、多行 HTML 注释、引用定义、表格分隔行、行首块标记），其余正文走行内投影。
  let openFence = null
  let inHtmlComment = false
  let pos = fmLen
  while (pos < source.length) {
    let nl = source.indexOf('\n', pos)
    const lineEnd = nl === -1 ? source.length : (nl > pos && source[nl - 1] === '\r' ? nl - 1 : nl)
    const nextPos = nl === -1 ? source.length : nl + 1
    const line = source.slice(pos, lineEnd)

    if (openFence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line)
      if (closeMatch && closeMatch[1][0] === openFence.char && closeMatch[1].length >= openFence.len) {
        openFence = null
        pos = nextPos
        continue
      }
      for (let k = pos; k < lineEnd; k++) emitChar(source[k], k)
      if (nl !== -1) emitChar('\n', nl)
      pos = nextPos
      continue
    }

    if (inHtmlComment) {
      const closeIdx = line.indexOf('-->')
      if (closeIdx === -1) {
        pos = nextPos
        continue
      }
      inHtmlComment = false
      const afterComment = pos + closeIdx + 3
      if (afterComment < lineEnd) projectInline(afterComment, lineEnd, 0)
      if (nl !== -1) emitChar('\n', nl)
      pos = nextPos
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch && !(openMatch[1][0] === '`' && openMatch[2].includes('`'))) {
      openFence = { char: openMatch[1][0], len: openMatch[1].length }
      pos = nextPos
      continue
    }

    if (REF_DEF_LINE_RE.test(line) || TABLE_DELIM_LINE_RE.test(line) || HR_LINE_RE.test(line)) {
      pos = nextPos
      continue
    }

    let lineStart = pos
    // 跳过行首引用/标题/列表/任务复选框等块级语法前缀（支持嵌套如 `> - [ ] `）
    while (lineStart < lineEnd) {
      const pm = LINE_BLOCK_PREFIX_RE.exec(source.slice(lineStart, lineEnd))
      if (!pm || !pm[0].length) break
      lineStart += pm[0].length
    }

    // 标题行尾部的可选闭合 # 号不显示
    let effectiveEnd = lineEnd
    if (/^[ \t]{0,3}#{1,6}[ \t]+/.test(line)) {
      const trail = /[ \t]+#+[ \t]*$/.exec(source.slice(lineStart, lineEnd))
      if (trail) effectiveEnd -= trail[0].length
    }

    // 检测当前行是否开启了未在本行闭合的多行 HTML 注释（忽略行内代码中的 `<!--`）。
    const openComment = findUnclosedHtmlComment(source, lineStart, effectiveEnd)
    if (openComment >= 0) {
      if (openComment > lineStart) projectInline(lineStart, openComment, 0)
      inHtmlComment = true
      pos = nextPos
      continue
    }

    projectInline(lineStart, effectiveEnd, 0)
    if (nl !== -1) emitChar('\n', nl)
    pos = nextPos
  }

  return {
    visibleText: chars.join(''),
    charSrcIndex: Int32Array.from(charSrcIndex),
    inlineSpans,
  }
}

/**
 * 将可见文本中的选区 `[visStart, visEnd)` 映射回安全、完整的 Markdown 原文区间：
 * - 完全落在某个格式跨度内：保持内层偏移，替换时保留外层格式；
 * - 跨过并完整包含整个格式跨度：向外扩展至该跨度的起止标记，保证“采纳更改”不遗留孤立标记；
 * - 仅切开某个格式跨度的一半：标记 `partialFormat: true`，交由调用方返回 `ambiguous` 防止破坏原文格式。
 */
function mapVisibleRangeToSource(projection, visStart, visEnd) {
  const { charSrcIndex, inlineSpans } = projection
  let from = charSrcIndex[visStart]
  let to = charSrcIndex[visEnd - 1] + 1
  let partialFormat = false

  for (const span of inlineSpans) {
    if (span.visEnd <= visStart || span.visStart >= visEnd) continue
    // 0. 选区中间夹着图片：直接替换会连图片一起删掉，交由编辑模式处理
    if (span.visStart === span.visEnd) {
      partialFormat = true
      continue
    }
    // 1. 选区完全落在跨度内部（含恰好等于该跨度全部内容）：保留外层格式符号不动
    if (span.visStart <= visStart && visEnd <= span.visEnd) continue
    // 2. 选区跨过边界并完整覆盖该跨度：扩展以包含起止格式标记，避免采纳后留下孤立标记
    if (visStart <= span.visStart && span.visEnd <= visEnd) {
      if (span.outerFrom < from) from = span.outerFrom
      if (span.outerTo > to) to = span.outerTo
      continue
    }
    // 3. 选区半截切开格式标记，无法在不留残余标记且不误删未选文字的前提下安全映射
    partialFormat = true
  }

  return { from, to, partialFormat }
}

/** 读取阅读页当前显示的原文：分页大文档只取当前页。 */
function readerSourceText(content, pageInfo) {
  if (!pageInfo?.paginated) return String(content)
  return typeof content.sliceString === 'function'
    ? content.sliceString(pageInfo.from, pageInfo.to)
    : String(content).slice(pageInfo.from, pageInfo.to)
}

/** 投影当前页原文，YAML 头部只在首页剥离。 */
const projectReaderSource = (source, pageInfo) =>
  projectVisibleMarkdown(source, { stripFrontmatter: !pageInfo?.paginated || pageInfo.page === 0 })

/** 返回 needle 在文本中的全部起始位置。 */
function findAllPositions(text, needle) {
  const positions = []
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) positions.push(at)
  return positions
}

/**
 * 按标注的原文偏移算出它是第几处同样的文字，返回页面上对应的位置；
 * 页面与原文的出现次数不一致时返回 -1，交由前后文匹配。
 */
function positionBySourceOffset(positions, needle, annotation, source) {
  if (!source || !Number.isFinite(annotation.from)) return -1
  const { visibleText, charSrcIndex } = source.projection()
  const inSource = findAllPositions(visibleText, needle)
  if (inSource.length !== positions.length) return -1
  const from = annotation.from - source.baseOffset
  const to = annotation.to - source.baseOffset
  const index = inSource.findIndex((at) => charSrcIndex[at] >= from && charSrcIndex[at] < to)
  return index < 0 ? -1 : positions[index]
}

/** 在纯文本串中查找标注的显示位置：重复文字优先按原文偏移定位，无法对应时再比较前后文（兼容跨格式 quote 与 Markdown 标记差异）。 */
function findReaderQuoteMatch(fullText, annotation, cursor, source = null) {
  const candidates = [annotation.quote]
  const collapsed = annotation.quote.replace(/\s+/g, ' ').trim()
  if (collapsed && collapsed !== annotation.quote) candidates.push(collapsed)
  const stripped = stripMarkdownContext(annotation.quote).replace(/\s+/g, ' ').trim()
  if (stripped && !candidates.includes(stripped)) candidates.push(stripped)
  const compactStripped = compactText(stripMarkdownContext(annotation.quote))
  if (compactStripped && !candidates.includes(compactStripped)) candidates.push(compactStripped)

  const targetBefore = compactText(stripMarkdownContext(annotation.prefix ?? ''))
  const targetAfter = compactText(stripMarkdownContext(annotation.suffix ?? ''))

  for (const needle of candidates) {
    if (!needle) continue
    const positions = findAllPositions(fullText, needle)
    if (!positions.length) continue
    if (positions.length === 1) return { start: positions[0], end: positions[0] + needle.length }
    const exact = positionBySourceOffset(positions, needle, annotation, source)
    if (exact >= 0) return { start: exact, end: exact + needle.length }

    let bestPos = positions.find((p) => p >= cursor) ?? positions[0]
    if (targetBefore || targetAfter) {
      let bestScore = -1
      for (const pos of positions) {
        let score = 0
        const renderedBefore = compactText(fullText.slice(Math.max(0, pos - CONTEXT_WINDOW_CHARS), pos))
        const renderedAfter = compactText(
          fullText.slice(pos + needle.length, Math.min(fullText.length, pos + needle.length + CONTEXT_WINDOW_CHARS)),
        )
        if (targetBefore) score += commonSuffixLength(renderedBefore, targetBefore) * 4
        else if (!renderedBefore) score += 2
        if (targetAfter) score += commonPrefixLength(renderedAfter, targetAfter) * 4
        else if (!renderedAfter) score += 2

        // 仅当剥离空白与 Markdown 标记后仍有有效前后文时给原文精确匹配小额加分，避免纯换行或列表/引用前缀虚高分盖过真实位置。
        if (
          targetBefore &&
          annotation.prefix &&
          fullText.slice(Math.max(0, pos - annotation.prefix.length), pos).endsWith(annotation.prefix)
        ) {
          score += 4
        }
        if (
          targetAfter &&
          annotation.suffix &&
          fullText.slice(pos + needle.length, pos + needle.length + annotation.suffix.length).startsWith(annotation.suffix)
        ) {
          score += 4
        }
        if (pos >= cursor) score += 1

        if (score > bestScore) {
          bestScore = score
          bestPos = pos
        }
      }
    }
    return { start: bestPos, end: bestPos + needle.length }
  }
  return null
}

/** 按当前分页区间筛选红笔标注，避免大文档分页模式下在当前页误匹配其他页的同名文本。 */
export function filterAnnotationsForPage(list, pageInfo) {
  if (!Array.isArray(list) || !list.length) return []
  if (!pageInfo?.paginated) return list
  return list.filter((item) => item.to > pageInfo.from && item.from < pageInfo.to)
}

/** 安全地把红笔校对（划线 / 更改 / 备注）包裹到阅读页 DOM 文本节点中，绝不修改原文档或注入 HTML；传入 doc 时可准确区分重复文字。 */
export function applyReaderAnnotations(reader, list, doc = null, pageInfo = null) {
  if (!reader) return
  clearReaderMarks(reader)
  if (!Array.isArray(list) || !list.length) return
  const { fullText, segments } = collectReaderTextSegments(reader)
  if (!fullText || fullText.length > MAX_READER_MARK_CHARS || !segments.length) return

  // 只有遇到重复文字才需要投影原文，整批标注共用一次结果。
  let projection = null
  const source =
    doc?.language === MARKDOWN
      ? {
          baseOffset: pageInfo?.paginated ? pageInfo.from : 0,
          projection: () => (projection ??= projectReaderSource(readerSourceText(doc.content, pageInfo), pageInfo)),
        }
      : null
  const placements = []
  let cursor = 0
  for (const annotation of list) {
    if (!annotation?.id || !annotation?.quote) continue
    const match = findReaderQuoteMatch(fullText, annotation, cursor, source)
    if (!match) continue
    placements.push({ annotation, start: match.start, end: match.end })
    cursor = match.end
  }
  if (!placements.length) return

  // 按文本偏移从后往前切分包裹，确保靠后节点拆分不会影响靠前节点的索引。
  const sorted = placements.sort((a, b) => b.start - a.start)
  for (const { annotation, start, end } of sorted) {
    const kind = annotation.kind || (annotation.replacement ? 'replace' : annotation.note ? 'note' : 'mark')
    const preview = kind === 'replace' ? clipReplacement(annotation.replacement) : ''
    const title =
      kind === 'replace' && annotation.replacement
        ? annotation.note
          ? `建议改为：${annotation.replacement}\n备注：${annotation.note}`
          : `建议改为：${annotation.replacement}`
        : annotation.note || '红笔划线（点击编辑或更改）'

    const touched = []
    for (const seg of segments) {
      if (seg.end <= start || seg.start >= end) continue
      const localStart = Math.max(0, start - seg.start)
      const localEnd = Math.min(seg.node.nodeValue.length, end - seg.start)
      if (localEnd > localStart) touched.push({ node: seg.node, localStart, localEnd })
    }
    for (let i = touched.length - 1; i >= 0; i--) {
      const { node, localStart, localEnd } = touched[i]
      if (!node.parentNode) continue
      let target = node
      if (localEnd < target.nodeValue.length) target.splitText(localEnd)
      if (localStart > 0) target = target.splitText(localStart)
      const mark = document.createElement('mark')
      mark.className = 'redpen-mark'
      mark.dataset.annotationId = annotation.id
      mark.dataset.kind = kind
      mark.title = title
      if (i === touched.length - 1) {
        if (preview) mark.dataset.replacement = preview
        else if (annotation.note) mark.dataset.hasNote = 'true'
      }
      target.parentNode.insertBefore(mark, target)
      mark.append(target)
    }
  }
}

/** 核对单一候选在渲染出现次数不一致时是否真正匹配前后文，避免跨格式选区误落到另一处无格式文字。 */
function singleCandidateMatchesContext(cand, contextBefore, contextAfter, targetBefore, targetAfter) {
  if (!targetBefore && !targetAfter) return false
  if (targetBefore) {
    const rawOk = Boolean(contextBefore && contextBefore.trim()) && cand.rawBefore.endsWith(contextBefore)
    const overlap = commonSuffixLength(cand.srcBefore, targetBefore)
    if (!rawOk && overlap < Math.min(2, targetBefore.length)) return false
  }
  if (targetAfter) {
    const rawOk = Boolean(contextAfter && contextAfter.trim()) && cand.rawAfter.startsWith(contextAfter)
    const overlap = commonPrefixLength(cand.srcAfter, targetAfter)
    if (!rawOk && overlap < Math.min(2, targetAfter.length)) return false
  }
  return true
}

/**
 * 将阅读页里选中的文本映射回文档原文的 [from, to] 偏移区间（分页大文档仅扫描当前页切片）。
 * Markdown 模式下通过可见文本投影识别跨粗体、斜体、行内代码、链接与行内标签选区；
 * 结合渲染前后文与 DOM 出现序号消歧，出现次数不一致或半截跨格式时绝不误改另一处，返回 `{ from: 0, to: 0, text, ambiguous: true }`。
 */
export function locateQuoteInContent(
  content,
  selectedText,
  contextBefore = '',
  contextAfter = '',
  pageInfo = null,
  options = null,
) {
  if (!content || !selectedText) return null
  const rawSelected = String(selectedText)
  const trimmed = rawSelected.trim()
  if (!trimmed) return null

  const baseOffset = pageInfo?.paginated ? pageInfo.from : 0
  if (!pageInfo?.paginated && content.length > MAX_READER_MARK_CHARS) return null
  const source = readerSourceText(content, pageInfo)

  const isMarkdown = options?.markdown !== false
  const hasNonSpaceBefore = Boolean(contextBefore && contextBefore.trim())
  const hasNonSpaceAfter = Boolean(contextAfter && contextAfter.trim())
  const targetBefore = compactText(contextBefore).slice(-CONTEXT_WINDOW_CHARS)
  const targetAfter = compactText(contextAfter).slice(0, CONTEXT_WINDOW_CHARS)
  const hasContext = Boolean(targetBefore || targetAfter)
  const occIndex = options?.occurrenceIndex
  const totalRendered = options?.totalRenderedOccurrences

  let needle = trimmed
  let candidates = []

  if (isMarkdown) {
    const projection = projectReaderSource(source, pageInfo)
    const { visibleText } = projection
    needle = visibleText.includes(rawSelected) ? rawSelected : trimmed
    let at = visibleText.indexOf(needle)
    while (at >= 0) {
      const mapped = mapVisibleRangeToSource(projection, at, at + needle.length)
      const rawBefore = source.slice(Math.max(0, mapped.from - SOURCE_CONTEXT_SLICE), mapped.from)
      const rawAfter = source.slice(mapped.to, Math.min(source.length, mapped.to + SOURCE_CONTEXT_SLICE))
      const srcBefore = compactText(visibleText.slice(Math.max(0, at - CONTEXT_WINDOW_CHARS * 2), at))
      const srcAfter = compactText(
        visibleText.slice(at + needle.length, Math.min(visibleText.length, at + needle.length + CONTEXT_WINDOW_CHARS * 2)),
      )
      candidates.push({
        from: mapped.from,
        to: mapped.to,
        partialFormat: mapped.partialFormat,
        rawBefore,
        rawAfter,
        srcBefore,
        srcAfter,
      })
      at = visibleText.indexOf(needle, at + 1)
    }
  } else {
    needle = source.includes(rawSelected) ? rawSelected : trimmed
    let at = source.indexOf(needle)
    while (at >= 0) {
      const from = at
      const to = at + needle.length
      const rawBefore = source.slice(Math.max(0, from - SOURCE_CONTEXT_SLICE), from)
      const rawAfter = source.slice(to, Math.min(source.length, to + SOURCE_CONTEXT_SLICE))
      candidates.push({
        from,
        to,
        partialFormat: false,
        rawBefore,
        rawAfter,
        srcBefore: compactText(rawBefore),
        srcAfter: compactText(rawAfter),
      })
      at = source.indexOf(needle, at + 1)
    }
  }

  if (!candidates.length) return null

  const finalizeCandidate = (cand) => {
    if (!cand || cand.partialFormat) return { from: 0, to: 0, text: needle, ambiguous: true }
    return { from: baseOffset + cand.from, to: baseOffset + cand.to, text: needle }
  }

  if (candidates.length === 1) {
    const only = candidates[0]
    if (only.partialFormat) return { from: 0, to: 0, text: needle, ambiguous: true }
    // 阅读页出现次数多于原文命中次数时，必须核对前后文，防止跨格式选区误落到另一处无格式文字。
    if (Number.isInteger(totalRendered) && totalRendered !== 1) {
      if (!singleCandidateMatchesContext(only, contextBefore, contextAfter, targetBefore, targetAfter)) {
        return { from: 0, to: 0, text: needle, ambiguous: true }
      }
    }
    return finalizeCandidate(only)
  }

  // 仅用非空白渲染前后文计算语境得分；不给纯空白/换行加原始匹配高分，也不让 Markdown 格式符号导致纯文本候选不公平领先。
  const scored = candidates.map((cand) => {
    let contextScore = 0
    let overlapTotal = 0
    if (hasContext) {
      if (targetBefore) {
        const len = commonSuffixLength(cand.srcBefore, targetBefore)
        overlapTotal += len
        contextScore += len * 4
      } else if (!cand.srcBefore) {
        contextScore += 2
      }
      if (targetAfter) {
        const len = commonPrefixLength(cand.srcAfter, targetAfter)
        overlapTotal += len
        contextScore += len * 4
      } else if (!cand.srcAfter) {
        contextScore += 2
      }
    }
    let rawBonus = 0
    if (!isMarkdown) {
      if (hasNonSpaceBefore && cand.rawBefore.endsWith(contextBefore)) rawBonus += 1000 + targetBefore.length
      if (hasNonSpaceAfter && cand.rawAfter.startsWith(contextAfter)) rawBonus += 1000 + targetAfter.length
    }
    return { cand, contextScore, overlapTotal, score: contextScore + rawBonus }
  })

  let maxContextScore = -1
  let maxScore = -1
  for (const entry of scored) {
    if (entry.contextScore > maxContextScore) maxContextScore = entry.contextScore
    if (entry.score > maxScore) maxScore = entry.score
  }

  // 1. 阅读页出现次数与候选数严格一致时，优先按出现序号定位并用前后文核对；若两者冲突则返回 ambiguous，绝不误改另一处。
  if (
    Number.isInteger(occIndex) &&
    Number.isInteger(totalRendered) &&
    totalRendered === candidates.length &&
    occIndex >= 0 &&
    occIndex < candidates.length
  ) {
    const occEntry = scored[occIndex]
    if (!hasContext) {
      return finalizeCandidate(occEntry.cand)
    }
    if (occEntry.contextScore === maxContextScore) {
      return finalizeCandidate(occEntry.cand)
    }
    return { from: 0, to: 0, text: needle, ambiguous: true }
  }

  // 2. 出现次数未知或与候选数不一致时，仅在前后文唯一最高且存在真实字符重叠时采用，否则返回 ambiguous。
  const winners = scored.filter((entry) => entry.score === maxScore)
  const countsDiffer = Number.isInteger(totalRendered) && totalRendered !== candidates.length
  if (
    winners.length === 1 &&
    maxScore > 0 &&
    (!hasContext || winners[0].overlapTotal > 0) &&
    // 次数对不上说明有一处没能识别，前后文都要吻合才采用，避免落到另一处。
    (!countsDiffer || singleCandidateMatchesContext(winners[0].cand, contextBefore, contextAfter, targetBefore, targetAfter))
  ) {
    return finalizeCandidate(winners[0].cand)
  }

  return { from: 0, to: 0, text: needle, ambiguous: true }
}

/** 将 DOM Range 端点换算到 collectReaderTextSegments 的拼接字符偏移中。 */
function resolveSegmentOffset(segments, container, offset) {
  if (!segments.length || !container) return -1
  if (container.nodeType === 3) {
    const seg = segments.find((s) => s.node === container)
    if (seg) return seg.start + Math.max(0, Math.min(seg.node.nodeValue.length, offset))
  }
  if (container.nodeType === 1 && container.childNodes) {
    const refChild = container.childNodes[offset] ?? null
    if (refChild) {
      for (const seg of segments) {
        if (refChild === seg.node || refChild.contains?.(seg.node)) return seg.start
      }
    }
    let lastEnd = -1
    for (const seg of segments) {
      if (container.contains?.(seg.node)) lastEnd = seg.end
    }
    if (lastEnd >= 0) return lastEnd
  }
  return -1
}

/** 读取用户在阅读页内当前选中的文本并映射回文档原文偏移（含跨格式节点上下文与出现序号消歧）。 */
export function getReaderSelectionRange(reader, doc, pageInfo = null) {
  if (!reader || !doc?.reading || typeof document.getSelection !== 'function') return null
  const selection = document.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  if (!reader.contains(selection.anchorNode) || !reader.contains(selection.focusNode)) return null
  const text = selection.toString()
  if (!text.trim()) return null

  const { fullText, segments } = collectReaderTextSegments(reader)
  let before = ''
  let after = ''
  let occurrenceIndex = null
  let totalRenderedOccurrences = null

  if (fullText && segments.length && typeof selection.getRangeAt === 'function') {
    const range = selection.getRangeAt(0)
    const startOff = resolveSegmentOffset(segments, range?.startContainer, range?.startOffset ?? 0)
    const endOff = resolveSegmentOffset(segments, range?.endContainer, range?.endOffset ?? 0)
    if (startOff >= 0 && endOff > startOff) {
      before = fullText.slice(Math.max(0, startOff - CONTEXT_WINDOW_CHARS), startOff)
      after = fullText.slice(endOff, Math.min(fullText.length, endOff + CONTEXT_WINDOW_CHARS))
      const needle = fullText.slice(startOff, endOff).trim()
      if (needle) {
        let countBefore = 0
        let total = 0
        let at = fullText.indexOf(needle)
        while (at >= 0) {
          if (at < startOff) countBefore++
          total++
          at = fullText.indexOf(needle, at + 1)
        }
        occurrenceIndex = countBefore
        totalRenderedOccurrences = total
      }
    }
  }

  if (!before && !after && occurrenceIndex === null) {
    const anchorText = selection.anchorNode?.nodeValue ?? ''
    const focusText = selection.focusNode?.nodeValue ?? ''
    before = anchorText.slice(Math.max(0, selection.anchorOffset - CONTEXT_WINDOW_CHARS), selection.anchorOffset)
    after = focusText.slice(selection.focusOffset, selection.focusOffset + CONTEXT_WINDOW_CHARS)
  }

  return locateQuoteInContent(doc.content, text, before, after, pageInfo, {
    markdown: doc.language === MARKDOWN,
    occurrenceIndex,
    totalRenderedOccurrences,
  })
}

/** 获取阅读页内当前非空选区在视口中的包围盒，供划词红笔浮条定位。 */
export function getReaderSelectionRect(reader) {
  if (!reader || typeof document.getSelection !== 'function') return null
  const selection = document.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  if (!reader.contains(selection.anchorNode) || !reader.contains(selection.focusNode)) return null
  const rect = selection.getRangeAt(0)?.getBoundingClientRect?.()
  if (!rect || (rect.width === 0 && rect.height === 0)) return null
  return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
}

/** 响应阅读页右键菜单：选区提供划线/更改/备注（含歧义透传给控制器提示），既有标注提供采纳更改/编辑/删除。 */
export function openReaderContextMenu({
  reader,
  event,
  doc,
  pageInfo,
  copy,
  getAnnotations,
  onAnnotationAction,
  getShortcutHint,
}) {
  if (!doc?.reading || !onAnnotationAction) return false
  const hintOf = (id, fallback) => (typeof getShortcutHint === 'function' ? getShortcutHint(id) : fallback)
  const selectionRange = getReaderSelectionRange(reader, doc, pageInfo)
  if (selectionRange) {
    event.preventDefault()
    openMenu(
      reader,
      [
        { label: '复制', hint: 'Ctrl+C', run: () => copy(selectionRange.text) },
        'separator',
        { label: '红笔划线', hint: hintOf('redPenMark', 'Ctrl+R'), run: () => onAnnotationAction({ action: 'mark', range: selectionRange }) },
        { label: '红笔更改…', run: () => onAnnotationAction({ action: 'replace', range: selectionRange }) },
        { label: '红笔备注…', hint: hintOf('redPenNote', 'Ctrl+Shift+R'), run: () => onAnnotationAction({ action: 'note', range: selectionRange }) },
      ],
      { point: { x: event.clientX, y: event.clientY } },
    )
    return true
  }

  const mark = event.target?.closest?.('mark.redpen-mark[data-annotation-id]')
  if (!mark) return false
  event.preventDefault()
  const id = mark.dataset.annotationId
  const hit = (getAnnotations?.(doc) ?? []).find((item) => item.id === id) ?? null
  const items = []
  if (hit?.kind === 'replace' && hit.replacement && !doc.lossy) {
    items.push({ label: '采纳更改', run: () => onAnnotationAction({ action: 'apply', annotation: hit, id }) })
  }
  items.push(
    { label: '编辑标注…', run: () => onAnnotationAction({ action: 'edit', annotation: hit, id }) },
    { label: '删除红笔标注', run: () => onAnnotationAction({ action: 'delete', annotation: hit, id }) },
  )
  openMenu(reader, items, { point: { x: event.clientX, y: event.clientY } })
  return true
}
