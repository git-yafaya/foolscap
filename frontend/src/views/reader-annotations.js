// 本模块负责阅读模式下的红笔高亮包裹、选区回映原文、选区锚框定位与右键校对菜单。
import { openMenu } from '../ui/menu.js'

const MAX_READER_MARK_CHARS = 2_000_000
const MAX_REPLACE_PREVIEW = 20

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

/** 在纯文本串中查找最贴合 prefix/suffix 且不早于 cursor 的目标匹配位置。 */
function findReaderQuoteMatch(fullText, annotation, cursor) {
  const candidates = [annotation.quote]
  const collapsed = annotation.quote.replace(/\s+/g, ' ').trim()
  if (collapsed && collapsed !== annotation.quote) candidates.push(collapsed)
  for (const needle of candidates) {
    if (!needle) continue
    let idx = fullText.indexOf(needle, cursor)
    if (idx < 0 && cursor > 0) idx = fullText.indexOf(needle)
    if (idx < 0) continue
    if (annotation.prefix || annotation.suffix) {
      let best = idx
      let pos = idx
      while (pos >= 0) {
        const prefixOk = !annotation.prefix || fullText.slice(Math.max(0, pos - annotation.prefix.length), pos).endsWith(annotation.prefix)
        const suffixOk = !annotation.suffix || fullText.slice(pos + needle.length, pos + needle.length + annotation.suffix.length).startsWith(annotation.suffix)
        if (prefixOk && suffixOk) {
          best = pos
          break
        }
        pos = fullText.indexOf(needle, pos + 1)
      }
      return { start: best, end: best + needle.length }
    }
    return { start: idx, end: idx + needle.length }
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

/** 将阅读页里选中的文本映射回文档原文的 [from, to] 偏移区间（分页大文档仅扫描当前页切片）。 */
export function locateQuoteInContent(content, selectedText, contextBefore = '', contextAfter = '', pageInfo = null) {
  if (!content || !selectedText) return null
  const needle = selectedText.trim()
  if (!needle) return null
  const baseOffset = pageInfo?.paginated ? pageInfo.from : 0
  if (!pageInfo?.paginated && content.length > MAX_READER_MARK_CHARS) return null
  const source = pageInfo?.paginated
    ? (typeof content.sliceString === 'function'
        ? content.sliceString(pageInfo.from, pageInfo.to)
        : String(content).slice(pageInfo.from, pageInfo.to))
    : typeof content.toString === 'function'
      ? content.toString()
      : String(content)
  let best = -1
  let pos = source.indexOf(needle)
  while (pos >= 0) {
    if (best < 0) best = pos
    const beforeOk = !contextBefore || source.slice(Math.max(0, pos - contextBefore.length), pos).endsWith(contextBefore)
    const afterOk = !contextAfter || source.slice(pos + needle.length, pos + needle.length + contextAfter.length).startsWith(contextAfter)
    if (beforeOk && afterOk) {
      best = pos
      break
    }
    pos = source.indexOf(needle, pos + 1)
  }
  return best >= 0 ? { from: baseOffset + best, to: baseOffset + best + needle.length, text: needle } : null
}

/** 读取用户在阅读页内当前选中的文本并映射回文档原文偏移。 */
export function getReaderSelectionRange(reader, doc, pageInfo = null) {
  if (!reader || !doc?.reading || typeof document.getSelection !== 'function') return null
  const selection = document.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  if (!reader.contains(selection.anchorNode) || !reader.contains(selection.focusNode)) return null
  const text = selection.toString()
  if (!text.trim()) return null
  const anchorText = selection.anchorNode?.nodeValue ?? ''
  const focusText = selection.focusNode?.nodeValue ?? ''
  const before = anchorText.slice(Math.max(0, selection.anchorOffset - 16), selection.anchorOffset)
  const after = focusText.slice(selection.focusOffset, selection.focusOffset + 16)
  return locateQuoteInContent(doc.content, text, before, after, pageInfo)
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

/** 响应阅读页右键菜单：选区提供划线/更改/备注，既有标注提供采纳更改/编辑/删除。 */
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
