// 本模块负责正文区域在编辑和阅读之间切换；阅读页盖在编辑区上面，编辑位置因此不会丢，并支持红笔标注。
import { canRead, replaceContent } from '../core/document.js'
import { MARKDOWN } from '../core/languages.js'
import { toggleMarkdownTask } from '../core/markdown-tasks.js'
import { byId } from '../ui/dom.js'
import { openMenu } from '../ui/menu.js'
import { segmented } from '../ui/segmented.js'
import { guard } from '../ui/toast.js'

const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:)/i
const LOCAL_FILE_SCHEME_RE = /^file:/i
const WIN_DRIVE_RE = /^[a-z]:[\\/]/i
const ANY_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const MAX_READER_MARK_CHARS = 2_000_000

/** 将链接拆分为路径部分与可选 #hash 片段（保留 # 前缀）。 */
function splitHash(href) {
  const index = href.indexOf('#')
  if (index < 0) return { pathPart: href.trim(), hashPart: '' }
  return { pathPart: href.slice(0, index).trim(), hashPart: href.slice(index) }
}

/** 拆掉阅读页中已有的红笔 <mark> 包裹并合并相邻文本节点，便于即时重绘标注且不丢失滚动条位置。 */
function clearReaderMarks(reader) {
  const marks = reader.querySelectorAll?.('mark.redpen-mark') ?? []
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
    // 若同时存在多处同名文本，优先匹配前后文一致的条目。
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

/** 安全地把红笔标注包裹到阅读页的 DOM 文本节点中，绝不修改文档原文或注入 HTML。 */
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
      mark.title = annotation.note || '红笔标注（点击查看或编辑批注）'
      if (i === touched.length - 1 && annotation.note) mark.dataset.hasNote = 'true'
      target.parentNode.insertBefore(mark, target)
      mark.append(target)
    }
  }
}

/** 将阅读页里选中的文本映射回文档原文的 [from, to] 偏移区间（分页大文档仅扫描当前页切片）。 */
function locateQuoteInContent(content, selectedText, contextBefore = '', contextAfter = '', pageInfo = null) {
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

export function createContent({
  workspace,
  editor,
  copy,
  openLink,
  readLocalImage,
  resolveLocalLink,
  openLocalFile,
  getAnnotations,
  onAnnotationAction,
  shortcut,
}) {
  const reader = byId('reader')
  const scrollTops = new WeakMap()
  const pageStates = new WeakMap()
  let renderedDoc = null
  let renderTask = Promise.resolve()
  const modeSwitch = segmented({
    label: '显示方式',
    value: 'edit',
    options: [{ id: 'edit', label: '编辑' }, { id: 'read', label: '阅读' }],
    onChange: (mode) => workspace.update(workspace.active, { reading: mode === 'read' }),
  })
  modeSwitch.title = shortcut
  byId('mode').append(modeSwitch)

  const focus = (doc) => (doc.reading ? reader : editor).focus()

  function showMode(doc) {
    byId('mode').hidden = !canRead(doc)
    if (canRead(doc)) modeSwitch.setValue(doc.reading ? 'read' : 'edit')
    byId('editor').inert = doc.reading
    reader.hidden = !doc.reading
  }

  /** 按当前分页区间筛选红笔标注，避免大文档分页模式下在当前页误匹配其他页的同名文本。 */
  const filterAnnotationsForPage = (list, pageInfo) => {
    if (!pageInfo?.paginated) return list
    return list.filter((item) => item.to > pageInfo.from && item.from < pageInfo.to)
  }

  const renderReader = (doc, { page, resetScroll = false } = {}) => {
    const task = guard(async () => {
      const { getReaderPageRange, renderDocument } = await import('./markdown.js')
      // 加载期间可能已换到别的标签页或切回编辑。
      if (doc !== workspace.active || !doc.reading) return
      let targetPage = page
      if (targetPage === undefined) {
        const saved = pageStates.get(doc)
        if (saved) {
          targetPage = saved.page
        } else {
          const probe = getReaderPageRange(doc.content, 0)
          targetPage = probe.paginated
            ? Math.min(probe.totalPages - 1, Math.floor((editor.scrollProgress?.() ?? 0) * probe.totalPages))
            : 0
        }
      }
      const loadImage = doc.path && readLocalImage ? (src) => readLocalImage(doc.path, src) : null
      const pageInfo = renderDocument(reader, doc, copy, {
        loadImage,
        page: targetPage,
        onPageChange: (nextPage) => {
          scrollTops.set(doc, 0)
          void renderReader(doc, { page: nextPage, resetScroll: true })
        },
      })
      pageStates.set(doc, pageInfo)
      renderedDoc = doc
      applyReaderAnnotations(reader, filterAnnotationsForPage(getAnnotations?.(doc) ?? [], pageInfo))
      if (resetScroll) {
        reader.scrollTop = 0
      } else if (pageInfo.paginated) {
        reader.scrollTop = scrollTops.get(doc) ?? 0
      } else {
        reader.scrollTop = scrollTops.get(doc) ?? editor.scrollProgress() * (reader.scrollHeight - reader.clientHeight)
      }
    })()
    renderTask = task
    return task
  }

  /** 读取用户在阅读页内当前选中的文本并映射回文档原文偏移。 */
  function getReaderSelectionRange(doc = workspace.active) {
    if (!doc?.reading || typeof document.getSelection !== 'function') return null
    const selection = document.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
    if (!reader.contains(selection.anchorNode) || !reader.contains(selection.focusNode)) return null
    const text = selection.toString()
    if (!text.trim()) return null
    const anchorText = selection.anchorNode?.nodeValue ?? ''
    const focusText = selection.focusNode?.nodeValue ?? ''
    const before = anchorText.slice(Math.max(0, selection.anchorOffset - 16), selection.anchorOffset)
    const after = focusText.slice(selection.focusOffset, selection.focusOffset + 16)
    return locateQuoteInContent(doc.content, text, before, after, pageStates.get(doc))
  }

  const followLink = guard(async (event) => {
    if (event.type === 'click' && event.button !== 0) return
    if (event.type === 'auxclick' && event.button !== 1) return
    const link = event.target?.closest?.('a')
    const rawHref = link?.getAttribute?.('href')
    if (rawHref == null) {
      if (event.type === 'click') {
        const mark = event.target?.closest?.('mark.redpen-mark[data-annotation-id]')
        if (mark) onAnnotationAction?.({ action: 'edit', id: mark.dataset.annotationId })
      }
      return
    }
    // 不能让链接把软件自己的页面换掉。
    event.preventDefault()

    const href = rawHref.trim()
    if (!href) return
    if (EXTERNAL_SCHEME_RE.test(href)) return openLink(href)
    if (href.startsWith('#')) {
      const { scrollToHeading } = await import('./markdown.js')
      scrollToHeading(reader, href)
      return
    }
    if (ANY_SCHEME_RE.test(href) && !LOCAL_FILE_SCHEME_RE.test(href) && !WIN_DRIVE_RE.test(href)) {
      throw new Error('出于安全考虑，只支持打开网页、邮件或本地文档链接。')
    }

    const { pathPart, hashPart } = splitHash(href)
    if (!pathPart) {
      if (hashPart) {
        const { scrollToHeading } = await import('./markdown.js')
        scrollToHeading(reader, hashPart)
      }
      return
    }
    if (!resolveLocalLink || !openLocalFile) {
      throw new Error('浏览器预览版无法打开本地文件链接。')
    }

    const sourceDoc = workspace.active
    const isAbsoluteLocal = LOCAL_FILE_SCHEME_RE.test(pathPart) || WIN_DRIVE_RE.test(pathPart)
    if (!sourceDoc?.path && !isAbsoluteLocal) {
      throw new Error('请先保存当前文档，再打开相对路径链接。')
    }

    const targetPath = await resolveLocalLink(sourceDoc?.path ?? '', pathPart)
    if (!targetPath) {
      throw new Error('浏览器预览版无法打开本地文件链接。')
    }

    await openLocalFile(targetPath)
    const targetDoc = workspace.active
    // 单标签模式下若链接已在新独立窗口打开，当前窗口仍停留在源文档，不应把源文档滚动到目标锚点。
    const openedHere =
      targetDoc &&
      (targetDoc !== sourceDoc ||
        (sourceDoc?.path && targetPath.replaceAll('/', '\\').toLowerCase() === sourceDoc.path.replaceAll('/', '\\').toLowerCase()))
    if (!openedHere) return
    if (canRead(targetDoc)) {
      if (!targetDoc.reading) workspace.update(targetDoc, { reading: true })
      await renderTask
      if (hashPart && targetDoc.language === MARKDOWN && workspace.active === targetDoc && targetDoc.reading) {
        const { scrollToHeading } = await import('./markdown.js')
        scrollToHeading(reader, hashPart)
      }
    }
  })
  reader.onclick = followLink
  reader.onauxclick = followLink
  reader.oncontextmenu = (event) => {
    const doc = workspace.active
    if (!doc?.reading || !onAnnotationAction) return
    const selectionRange = getReaderSelectionRange(doc)
    if (selectionRange) {
      event.preventDefault()
      openMenu(
        reader,
        [
          { label: '复制', hint: 'Ctrl+C', run: () => copy(selectionRange.text) },
          'separator',
          { label: '红笔标注', hint: 'Ctrl+Shift+M', run: () => onAnnotationAction({ action: 'mark', range: selectionRange }) },
          { label: '红笔批注…', hint: 'Ctrl+Alt+M', run: () => onAnnotationAction({ action: 'note', range: selectionRange }) },
        ],
        { point: { x: event.clientX, y: event.clientY } },
      )
      return
    }
    const mark = event.target?.closest?.('mark.redpen-mark[data-annotation-id]')
    if (!mark) return
    event.preventDefault()
    const id = mark.dataset.annotationId
    openMenu(
      reader,
      [
        { label: '编辑批注…', run: () => onAnnotationAction({ action: 'edit', id }) },
        { label: '清除红笔标注', run: () => onAnnotationAction({ action: 'delete', id }) },
      ],
      { point: { x: event.clientX, y: event.clientY } },
    )
  }
  reader.onchange = guard((event) => {
    const checkbox = event.target?.closest?.('input[type="checkbox"][data-task-index]')
    if (!checkbox) return
    const doc = workspace.active
    if (!doc || !doc.reading || doc.language !== MARKDOWN) return
    if (doc.lossy) {
      checkbox.checked = !checkbox.checked
      throw new Error('当前文件为只读，无法勾选任务清单。请先在右下角更换编码。')
    }
    const index = Number(checkbox.dataset.taskIndex)
    const pageInfo = pageStates.get(doc)
    if (pageInfo?.paginated && typeof doc.content.sliceString === 'function' && typeof doc.content.replace === 'function') {
      const slice = doc.content.sliceString(pageInfo.from, pageInfo.to)
      const nextSlice = toggleMarkdownTask(slice, index, checkbox.checked)
      if (nextSlice === slice) return
      scrollTops.set(doc, reader.scrollTop)
      const replaced = doc.content.replace(pageInfo.from, pageInfo.to, replaceContent(nextSlice).content)
      workspace.update(doc, { content: replaced })
      return
    }
    const source = doc.content.toString()
    const next = toggleMarkdownTask(source, index, checkbox.checked)
    if (next === source) return
    // 勾选回写原文后会重绘阅读视图，提前记住滚动条位置避免页面跳回顶部。
    scrollTops.set(doc, reader.scrollTop)
    workspace.update(doc, replaceContent(next))
  })

  workspace.on('activate', (doc, { previous }) => {
    if (previous?.reading) scrollTops.set(previous, reader.scrollTop)
    showMode(doc)
    if (doc.reading) {
      renderReader(doc)
    } else if (renderedDoc) {
      reader.replaceChildren()
      renderedDoc = null
    }
    focus(doc)
  })
  workspace.on('remove', (doc) => {
    scrollTops.delete(doc)
    pageStates.delete(doc)
    if (renderedDoc === doc) {
      reader.replaceChildren()
      renderedDoc = null
    }
  })
  workspace.on('change', (doc, changed) => {
    if ('reading' in changed) {
      scrollTops.delete(doc)
      pageStates.delete(doc)
      if (!doc.reading && renderedDoc === doc) {
        reader.replaceChildren()
        renderedDoc = null
      }
    }
    if (doc !== workspace.active) return
    showMode(doc)
    if (doc.reading && ('reading' in changed || 'content' in changed || 'path' in changed || 'language' in changed)) {
      renderReader(doc)
    }
    if ('reading' in changed) focus(doc)
  })

  return {
    getReaderSelectionRange,
    refreshAnnotations(doc, list) {
      if (doc === workspace.active && doc.reading) {
        applyReaderAnnotations(reader, filterAnnotationsForPage(list, pageStates.get(doc)))
      }
    },
    async scrollToAnnotation(id, offset) {
      const doc = workspace.active
      if (!id || !doc?.reading || reader.hidden) return false
      const currentPage = pageStates.get(doc)
      if (currentPage?.paginated && Number.isFinite(offset)) {
        const { pageIndexForOffset } = await import('./markdown.js')
        const targetPage = pageIndexForOffset(doc.content, offset)
        if (targetPage !== currentPage.page) {
          await renderReader(doc, { page: targetPage, resetScroll: true })
        }
      }
      const marks = reader.querySelectorAll?.('mark.redpen-mark[data-annotation-id]') ?? []
      const target = [...marks].find((mark) => mark.dataset.annotationId === id)
      if (!target) return false
      target.scrollIntoView?.({ block: 'center' })
      return true
    },
  }
}
