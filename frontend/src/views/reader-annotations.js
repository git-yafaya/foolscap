// 本模块负责阅读模式下的红笔高亮包裹、选区回映原文消歧、选区锚框定位与右键校对菜单。
import { MARKDOWN } from '../core/languages.js'
import { matchFrontmatter } from '../core/markdown-tasks.js'
import { openMenu } from '../ui/menu.js'

const MAX_READER_MARK_CHARS = 2_000_000
const MAX_REPLACE_PREVIEW = 20
const CONTEXT_WINDOW_CHARS = 32
const SOURCE_CONTEXT_SLICE = 96

const FENCE_OPEN_RE = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/
const FENCE_CLOSE_RE = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/
const REF_DEF_LINE_RE = /^[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*\S[^\r\n]*$/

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

/** 扫描 Markdown 源码中在阅读模式下不可见的区间（YAML 头部、HTML 注释、链接目标 URL 与引用定义），避免重复文字误匹配到隐藏语法。 */
function collectInvisibleMarkdownRanges(source, { stripFrontmatter = true } = {}) {
  const ranges = []
  const fmLen = stripFrontmatter ? matchFrontmatter(source).length : 0
  if (fmLen > 0) ranges.push([0, fmLen])

  // 先标记围栏代码块范围，代码块内的字符按原样显示，不做注释或链接剥离。
  const fenced = []
  let openFence = null
  let pos = fmLen
  while (pos < source.length) {
    let nl = source.indexOf('\n', pos)
    const lineEnd = nl === -1 ? source.length : (nl > pos && source[nl - 1] === '\r' ? nl - 1 : nl)
    const nextPos = nl === -1 ? source.length : nl + 1
    const line = source.slice(pos, lineEnd)

    if (openFence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line)
      if (closeMatch && closeMatch[1][0] === openFence.char && closeMatch[1].length >= openFence.len) {
        fenced.push([openFence.from, nextPos])
        openFence = null
      }
      pos = nextPos
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch && !(openMatch[1][0] === '`' && openMatch[2].includes('`'))) {
      openFence = { from: pos, char: openMatch[1][0], len: openMatch[1].length }
      pos = nextPos
      continue
    }

    if (REF_DEF_LINE_RE.test(line)) {
      ranges.push([pos, nextPos])
    }
    pos = nextPos
  }
  if (openFence) fenced.push([openFence.from, source.length])

  const inRanges = (index, list) => list.some(([a, b]) => index >= a && index < b)

  // 标记非代码块内的 HTML 注释与内联链接/图片目标 (...url...)。
  let i = fmLen
  while (i < source.length) {
    if (inRanges(i, fenced)) {
      const hit = fenced.find(([a, b]) => i >= a && i < b)
      i = hit ? hit[1] : i + 1
      continue
    }
    // 跳过行内代码 `...`，防止误把代码里的 ](...) 当作 Markdown 链接。
    if (source[i] === '`') {
      let ticks = 1
      while (source[i + ticks] === '`') ticks++
      const close = source.indexOf('`'.repeat(ticks), i + ticks)
      i = close !== -1 ? close + ticks : i + ticks
      continue
    }
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4)
      const closeAt = end !== -1 ? end + 3 : source.length
      ranges.push([i, closeAt])
      i = closeAt
      continue
    }
    if (source[i] === ']' && source[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      while (j < source.length && depth > 0 && source[j] !== '\n' && source[j] !== '\r') {
        if (source[j] === '\\' && j + 1 < source.length) {
          j += 2
          continue
        }
        if (source[j] === '(') depth++
        else if (source[j] === ')') depth--
        j++
      }
      if (depth === 0) {
        ranges.push([i + 1, j])
        i = j
        continue
      }
    }
    i++
  }

  return ranges
}

function overlapsRange(from, to, ranges) {
  for (const [a, b] of ranges) {
    if (from < b && to > a) return true
  }
  return false
}

/** 在纯文本串中查找最贴合 prefix/suffix 且优先不早于 cursor 的目标匹配位置（兼容 Markdown 格式标记差异）。 */
function findReaderQuoteMatch(fullText, annotation, cursor) {
  const candidates = [annotation.quote]
  const collapsed = annotation.quote.replace(/\s+/g, ' ').trim()
  if (collapsed && collapsed !== annotation.quote) candidates.push(collapsed)

  const targetBefore = compactText(stripMarkdownContext(annotation.prefix ?? ''))
  const targetAfter = compactText(stripMarkdownContext(annotation.suffix ?? ''))

  for (const needle of candidates) {
    if (!needle) continue
    const positions = []
    let at = fullText.indexOf(needle)
    while (at >= 0) {
      positions.push(at)
      at = fullText.indexOf(needle, at + 1)
    }
    if (!positions.length) continue
    if (positions.length === 1) return { start: positions[0], end: positions[0] + needle.length }

    let bestPos = positions.find((p) => p >= cursor) ?? positions[0]
    if (annotation.prefix || annotation.suffix) {
      let bestScore = -1
      for (const pos of positions) {
        let score = 0
        const rawBeforeOk =
          Boolean(annotation.prefix) &&
          fullText.slice(Math.max(0, pos - annotation.prefix.length), pos).endsWith(annotation.prefix)
        const rawAfterOk =
          Boolean(annotation.suffix) &&
          fullText.slice(pos + needle.length, pos + needle.length + annotation.suffix.length).startsWith(annotation.suffix)
        if (rawBeforeOk) score += 1000
        if (rawAfterOk) score += 1000

        const renderedBefore = compactText(fullText.slice(Math.max(0, pos - CONTEXT_WINDOW_CHARS), pos))
        const renderedAfter = compactText(
          fullText.slice(pos + needle.length, Math.min(fullText.length, pos + needle.length + CONTEXT_WINDOW_CHARS)),
        )
        score += commonSuffixLength(renderedBefore, targetBefore) * 4
        score += commonPrefixLength(renderedAfter, targetAfter) * 4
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

/** 安全地把红笔校对（划线 / 更改 / 备注）包裹到阅读页 DOM 文本节点中，绝不修改原文档或注入 HTML。 */
export function applyReaderAnnotations(reader, list) {
  if (!reader) return
  clearReaderMarks(reader)
  if (!Array.isArray(list) || !list.length) return
  const { fullText, segments } = collectReaderTextSegments(reader)
  if (!fullText || fullText.length > MAX_READER_MARK_CHARS || !segments.length) return

  const placements = []
  let cursor = 0
  for (const annotation of list) {
    if (!annotation?.id || !annotation?.quote) continue
    const match = findReaderQuoteMatch(fullText, annotation, cursor)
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

/**
 * 将阅读页里选中的文本映射回文档原文的 [from, to] 偏移区间（分页大文档仅扫描当前页切片）。
 * 结合渲染前后文（忽略 Markdown 格式符）与 DOM 出现序号消歧；若仍无法唯一确定则返回 `{ from: 0, to: 0, text, ambiguous: true }`，绝不误改第一处。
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
  const source = pageInfo?.paginated
    ? (typeof content.sliceString === 'function'
        ? content.sliceString(pageInfo.from, pageInfo.to)
        : String(content).slice(pageInfo.from, pageInfo.to))
    : typeof content.toString === 'function'
      ? content.toString()
      : String(content)

  const needle = source.includes(rawSelected) ? rawSelected : trimmed
  const positions = []
  let pos = source.indexOf(needle)
  while (pos >= 0) {
    positions.push(pos)
    pos = source.indexOf(needle, pos + 1)
  }
  if (!positions.length) return null
  if (positions.length === 1) {
    return { from: baseOffset + positions[0], to: baseOffset + positions[0] + needle.length, text: needle }
  }

  const isMarkdown = options?.markdown !== false
  let candidates = positions
  if (isMarkdown) {
    const invisible = collectInvisibleMarkdownRanges(source, {
      stripFrontmatter: !pageInfo?.paginated || pageInfo.page === 0,
    })
    const visible = positions.filter((p) => !overlapsRange(p, p + needle.length, invisible))
    if (visible.length) candidates = visible
  }
  if (candidates.length === 1) {
    return { from: baseOffset + candidates[0], to: baseOffset + candidates[0] + needle.length, text: needle }
  }

  const targetBefore = compactText(contextBefore).slice(-CONTEXT_WINDOW_CHARS)
  const targetAfter = compactText(contextAfter).slice(0, CONTEXT_WINDOW_CHARS)
  const hasContext = Boolean(contextBefore || contextAfter)

  const scored = candidates.map((cand) => {
    let score = 0
    if (contextBefore && source.slice(Math.max(0, cand - contextBefore.length), cand).endsWith(contextBefore)) {
      score += 1000 + contextBefore.length
    }
    if (
      contextAfter &&
      source.slice(cand + needle.length, cand + needle.length + contextAfter.length).startsWith(contextAfter)
    ) {
      score += 1000 + contextAfter.length
    }

    if (hasContext) {
      const rawBefore = source.slice(Math.max(0, cand - SOURCE_CONTEXT_SLICE), cand)
      const rawAfter = source.slice(cand + needle.length, Math.min(source.length, cand + needle.length + SOURCE_CONTEXT_SLICE))
      const srcBefore = compactText(isMarkdown ? stripMarkdownContext(rawBefore) : rawBefore)
      const srcAfter = compactText(isMarkdown ? stripMarkdownContext(rawAfter) : rawAfter)

      if (targetBefore) score += commonSuffixLength(srcBefore, targetBefore) * 4
      else if (!srcBefore) score += 2

      if (targetAfter) score += commonPrefixLength(srcAfter, targetAfter) * 4
      else if (!srcAfter) score += 2
    }

    return { pos: cand, score }
  })

  let maxScore = -1
  for (const entry of scored) {
    if (entry.score > maxScore) maxScore = entry.score
  }
  const winners = scored.filter((entry) => entry.score === maxScore)

  if (winners.length === 1 && maxScore > 0) {
    const winPos = winners[0].pos
    return { from: baseOffset + winPos, to: baseOffset + winPos + needle.length, text: needle }
  }

  // 上下文仍并列或为空时，仅在渲染出现次数与可见原文出现次数严格一一对应时按出现序号定位。
  const occIndex = options?.occurrenceIndex
  const totalRendered = options?.totalRenderedOccurrences
  if (
    Number.isInteger(occIndex) &&
    Number.isInteger(totalRendered) &&
    totalRendered === candidates.length &&
    occIndex >= 0 &&
    occIndex < candidates.length
  ) {
    const byOcc = candidates[occIndex]
    if (maxScore <= 0 || winners.some((w) => w.pos === byOcc)) {
      return { from: baseOffset + byOcc, to: baseOffset + byOcc + needle.length, text: needle }
    }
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
