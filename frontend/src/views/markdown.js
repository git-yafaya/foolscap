// 本模块负责阅读模式渲染：Markdown 排版、代码只读高亮、纯文本居中阅读、大文档安全分页、跨页标题定位与异步渲染就绪通知。
import { highlightCode } from '@lezer/highlight'
import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import { highlightStyle } from '../core/highlight.js'
import { MARKDOWN, findLanguage, matchCodeLanguage } from '../core/languages.js'
import { extractMarkdownTasks, matchFrontmatter } from '../core/markdown-tasks.js'
import { copyButton } from '../ui/copy-button.js'
import { el } from '../ui/dom.js'

// 与编辑区保持一致的 2 MB 语法高亮上限，避免大文件切进阅读模式卡顿。
export const MAX_READER_HIGHLIGHT_LENGTH = 2_000_000
// 超过 300 KB 的大文档在阅读模式启用按页切片渲染，确保百兆文档切入阅读模式 < 20 ms 且不卡死。
export const LARGE_READER_THRESHOLD = 300_000
export const READER_PAGE_CHARS = 120_000

const MAX_FULL_FENCE_SCAN_CHARS = 5_000_000
const FRONTMATTER_PROBE_CHARS = 8192
const FENCE_OPEN_RE = /^([ \t]{0,3}(?:>[ \t]?)*)([ \t]{0,3})(`{3,}|~{3,})([^\r\n]*)$/
const FENCE_CLOSE_RE = /^([ \t]{0,3}(?:>[ \t]?)*)[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/
const ATX_HEADING_RE = /^[ \t]{0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/
const SETEXT_UNDERLINE_RE = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/
const NON_PARAGRAPH_START_RE = /^[ \t]{0,3}(?:>|#{1,6}(?:[ \t]|$)|(?:[-*+]|\d{1,9}[.)])[ \t]|(?:[-*_][ \t]*){3,}$)/

const fenceBlocksCache = new WeakMap()

/** 读取文档前部切片用于检测 YAML Frontmatter，绝不对大文档调用整篇 toString()。 */
function frontmatterLengthOf(content) {
  const len = content?.length ?? 0
  if (!len) return 0
  const probe =
    typeof content.sliceString === 'function'
      ? content.sliceString(0, Math.min(len, FRONTMATTER_PROBE_CHARS))
      : String(content).slice(0, Math.min(len, FRONTMATTER_PROBE_CHARS))
  return matchFrontmatter(probe).length
}

/** 按行遍历 CodeMirror Text 或纯字符串并产出每行的精确偏移，绝不对 Text 调用 toString()。 */
function* iterLinesWithOffsets(content, startOffset = 0) {
  const len = content?.length ?? 0
  if (!len || startOffset >= len) return

  if (typeof content.lineAt === 'function' && typeof content.iterLines === 'function') {
    const first = content.lineAt(Math.min(startOffset, len))
    let pos = first.from
    for (const text of content.iterLines(first.number)) {
      const to = pos + text.length
      const nextPos = to < len ? to + 1 : len
      yield { text, from: pos, to, nextPos }
      pos = nextPos
    }
    return
  }

  const str = String(content)
  let pos = startOffset
  while (pos < str.length) {
    let nl = str.indexOf('\n', pos)
    let lineEnd
    let nextPos
    if (nl === -1) {
      lineEnd = str.length
      nextPos = str.length
    } else {
      nextPos = nl + 1
      lineEnd = nl > pos && str[nl - 1] === '\r' ? nl - 1 : nl
    }
    yield { text: str.slice(pos, lineEnd), from: pos, to: lineEnd, nextPos }
    pos = nextPos
  }
}

/** 扫描 Markdown 文档中全部围栏代码块区间（不可变 Text 按引用缓存；> 5 MB 跳过全文扫描保证百兆瞬开）。 */
function getFencedBlocks(content) {
  const len = content?.length ?? 0
  if (!len || len > MAX_FULL_FENCE_SCAN_CHARS) return null
  if (typeof content === 'object' && content !== null && fenceBlocksCache.has(content)) {
    return fenceBlocksCache.get(content)
  }

  const fmLen = frontmatterLengthOf(content)
  const blocks = []
  let open = null

  for (const line of iterLinesWithOffsets(content, fmLen)) {
    if (open) {
      const closeMatch = FENCE_CLOSE_RE.exec(line.text)
      if (
        closeMatch &&
        closeMatch[1].trimEnd() === open.quotePrefix &&
        closeMatch[2][0] === open.char &&
        closeMatch[2].length >= open.len
      ) {
        blocks.push({ from: open.from, to: line.nextPos, opener: open.opener, closer: open.closer })
        open = null
        continue
      }
      if (open.quotePrefix && !line.text.trimStart().startsWith('>')) {
        blocks.push({ from: open.from, to: line.from, opener: open.opener, closer: open.closer })
        open = null
      } else {
        continue
      }
    }

    const openMatch = FENCE_OPEN_RE.exec(line.text)
    if (!openMatch) continue
    const [, quotePrefix, , fence, info] = openMatch
    if (fence[0] === '`' && info.includes('`')) continue
    open = {
      from: line.from,
      opener: line.text,
      closer: `${quotePrefix}${fence[0].repeat(fence.length)}`,
      quotePrefix: quotePrefix.trimEnd(),
      char: fence[0],
      len: fence.length,
    }
  }

  if (open) {
    blocks.push({ from: open.from, to: len, opener: open.opener, closer: open.closer })
  }
  if (typeof content === 'object' && content !== null) {
    fenceBlocksCache.set(content, blocks)
  }
  return blocks
}

/** 二分查找严格包含偏移 pos（from < pos < to）的围栏代码块。 */
function findEnclosingFence(blocks, pos) {
  if (!blocks?.length || pos <= 0) return null
  let lo = 0
  let hi = blocks.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const block = blocks[mid]
    if (pos <= block.from) hi = mid - 1
    else if (pos >= block.to) lo = mid + 1
    else return block
  }
  return null
}

/** 计算仅按行对齐的基础分页边界偏移（不含代码块调整）。 */
function rawLineBoundary(content, index, totalPages) {
  const len = content.length
  if (index <= 0) return 0
  if (index >= totalPages) return len
  const raw = index * READER_PAGE_CHARS
  if (raw >= len) return len
  if (typeof content.lineAt === 'function') {
    const line = content.lineAt(raw)
    if (line.length <= READER_PAGE_CHARS / 2) {
      const nextStart = line.to < len ? line.to + 1 : len
      if (nextStart > (index - 1) * READER_PAGE_CHARS && nextStart < (index + 1) * READER_PAGE_CHARS) {
        return nextStart
      }
    }
  }
  return raw
}

/** 计算分页阅读器第 index 个边界的精确字符偏移（避开 Markdown 围栏代码块且保证严格单调不重不漏）。 */
function readerPageBoundary(content, index, totalPages, markdown = true) {
  const len = content.length
  if (index <= 0) return 0
  if (index >= totalPages) return len
  const base = rawLineBoundary(content, index, totalPages)
  if (!markdown) return base
  const blocks = getFencedBlocks(content)
  if (!blocks?.length) return base
  const fence = findEnclosingFence(blocks, base)
  if (!fence) return base
  const prevBase = rawLineBoundary(content, index - 1, totalPages)
  const nextBase = rawLineBoundary(content, index + 1, totalPages)
  // 边界落在代码块内部且代码块本身可完整放进下一页时，前移至代码块起点；超长代码块（>= 单页容量）留待跨页渲染补齐围栏标记。
  if (fence.from > prevBase && fence.to <= nextBase && fence.to - fence.from < READER_PAGE_CHARS) {
    return fence.from
  }
  return base
}

/** 计算文档当前阅读页的偏移、行号区间与跨页超长围栏补齐标记；百兆文档绝不调用整篇 toString()。 */
export function getReaderPageRange(content, pageIndex = 0, { markdown = true } = {}) {
  const len = content?.length ?? 0
  if (len <= LARGE_READER_THRESHOLD) {
    return {
      paginated: false,
      page: 0,
      totalPages: 1,
      from: 0,
      to: len,
      startLine: 1,
      endLine: content?.lines ?? 1,
      openFencePrefix: '',
      closeFenceSuffix: '',
    }
  }
  const totalPages = Math.max(1, Math.ceil(len / READER_PAGE_CHARS))
  const page = Math.max(0, Math.min(totalPages - 1, Math.trunc(pageIndex) || 0))
  const from = readerPageBoundary(content, page, totalPages, markdown)
  const to = readerPageBoundary(content, page + 1, totalPages, markdown)
  const startLine = typeof content.lineAt === 'function' ? content.lineAt(Math.min(from, len)).number : 1
  const endPos = to > from ? to - 1 : from
  const endLine = typeof content.lineAt === 'function' ? content.lineAt(Math.min(endPos, len)).number : startLine

  let openFencePrefix = ''
  let closeFenceSuffix = ''
  if (markdown) {
    const blocks = getFencedBlocks(content)
    if (blocks?.length) {
      const openFence = from > 0 ? findEnclosingFence(blocks, from) : null
      const tailFence = to < len ? findEnclosingFence(blocks, to) : null
      if (openFence) openFencePrefix = `${openFence.opener}\n`
      if (tailFence) closeFenceSuffix = `\n${tailFence.closer}`
    }
  }

  return {
    paginated: true,
    page,
    totalPages,
    from,
    to,
    startLine,
    endLine,
    openFencePrefix,
    closeFenceSuffix,
  }
}

/** 根据字符偏移定位该偏移所在的大文档阅读页码。 */
export function pageIndexForOffset(content, offset, { markdown = true } = {}) {
  const len = content?.length ?? 0
  if (len <= LARGE_READER_THRESHOLD) return 0
  const totalPages = Math.max(1, Math.ceil(len / READER_PAGE_CHARS))
  const pos = Math.max(0, Math.min(len, Math.trunc(offset) || 0))
  let page = Math.min(totalPages - 1, Math.floor(pos / READER_PAGE_CHARS))
  while (page > 0 && pos < readerPageBoundary(content, page, totalPages, markdown)) page--
  while (page + 1 < totalPages && pos >= readerPageBoundary(content, page + 1, totalPages, markdown)) page++
  return page
}

/** 构建大文档阅读模式的顶部/底部分页栏，支持上一页、下一页与输入页码跳转。 */
function createPagerBar(pageInfo, onPageChange) {
  const { page, totalPages, startLine, endLine } = pageInfo
  const prevBtn = el('button', {
    type: 'button',
    className: 'reader-pager-btn',
    textContent: '上一页',
    disabled: page <= 0,
    onclick: () => onPageChange?.(page - 1),
  })
  const nextBtn = el('button', {
    type: 'button',
    className: 'reader-pager-btn',
    textContent: '下一页',
    disabled: page >= totalPages - 1,
    onclick: () => onPageChange?.(page + 1),
  })
  const jumpInput = el('input', {
    type: 'number',
    className: 'reader-pager-input',
    min: 1,
    max: totalPages,
    value: String(page + 1),
    aria: { label: `跳转到页码（1 到 ${totalPages}）` },
  })
  const commitJump = () => {
    const parsed = Number.parseInt(jumpInput.value, 10)
    if (!Number.isFinite(parsed)) {
      jumpInput.value = String(page + 1)
      return
    }
    const target = Math.max(0, Math.min(totalPages - 1, parsed - 1))
    if (target !== page) onPageChange?.(target)
    else jumpInput.value = String(page + 1)
  }
  jumpInput.onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      commitJump()
    }
  }
  jumpInput.onchange = commitJump

  const info = el('span', {
    className: 'reader-pager-info',
    textContent: `第 ${page + 1} / ${totalPages} 页（第 ${startLine}–${endLine} 行）`,
  })
  const controls = el(
    'div',
    { className: 'reader-pager-controls' },
    prevBtn,
    jumpInput,
    el('span', { className: 'reader-pager-total', textContent: `/ ${totalPages}` }),
    nextBtn,
  )
  return el('nav', { className: 'reader-pager', aria: { label: '大文档分页阅读' } }, info, controls)
}

const escapeHtml = (text) =>
  text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])

const marked = new Marked({
  gfm: true,
  renderer: {
    code({ text, lang }) {
      const language = escapeHtml(lang?.match(/^\S+/)?.[0] ?? '')
      return `<pre><code data-language="${language}">${escapeHtml(text)}</code></pre>\n`
    },
    checkbox({ checked }) {
      return `<input data-gfm-task="" ${checked ? 'checked="" ' : ''}disabled="" type="checkbox">`
    },
  },
})

/** 转成未过滤的 HTML，只能交给 renderMarkdown 使用；仅在文档首行确为有效 YAML Frontmatter 时隐藏。 */
export function toHtml(source, { stripFrontmatter = true } = {}) {
  const text = String(source ?? '')
  const fm = stripFrontmatter ? matchFrontmatter(text) : ''
  return marked.parse(fm ? text.slice(fm.length) : text)
}

/** 与 GitHub 相同的标题锚点规则，让文内目录能跳转。 */
export function slugOf(heading) {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')
}

const decodeBasicEntities = (str) =>
  str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")

/** 递归提取 Marked 行内词法树的纯文本内容，使扫描标题与 DOM textContent 一致。 */
function inlineTokensToText(tokens) {
  if (!Array.isArray(tokens)) return ''
  let out = ''
  for (const token of tokens) {
    if (!token) continue
    if (token.type === 'br') {
      out += ' '
    } else if (token.type === 'codespan' || token.type === 'escape') {
      out += decodeBasicEntities(token.text ?? '')
    } else if (token.type === 'image') {
      out += decodeBasicEntities(token.text ?? '')
    } else if (token.type === 'html') {
      continue
    } else if (Array.isArray(token.tokens) && token.tokens.length) {
      out += inlineTokensToText(token.tokens)
    } else if (typeof token.text === 'string') {
      out += decodeBasicEntities(token.text)
    }
  }
  return out
}

const safeDecode = (value) => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * 跨全文扫描 Markdown 标题（跳过 YAML 头部与围栏代码块），按 GitHub 规则匹配 #hash 及 -1/-2 重复后缀，
 * 返回目标标题的字符偏移、所属分页与该页内局部锚点 slug。
 */
export function findHeadingInMarkdown(content, hash) {
  const raw = String(hash ?? '').replace(/^#/, '')
  if (!raw) return { offset: 0, page: 0, slug: '', pageLocalSlug: '', top: true }
  const target = safeDecode(raw).toLowerCase()
  const fmLen = frontmatterLengthOf(content)

  const globalCounts = new Map()
  const pageCounts = new Map()
  let openFence = null
  let prevParagraphLine = null

  const visitHeading = (headingRaw, offset) => {
    const plain = inlineTokensToText(marked.Lexer.lexInline(headingRaw))
    const base = slugOf(plain)
    const seen = globalCounts.get(base) ?? 0
    globalCounts.set(base, seen + 1)
    const globalSlug = seen ? `${base}-${seen}` : base

    const page = pageIndexForOffset(content, offset, { markdown: true })
    const pageKey = `${page}\0${base}`
    const localSeen = pageCounts.get(pageKey) ?? 0
    pageCounts.set(pageKey, localSeen + 1)
    const pageLocalSlug = localSeen ? `${base}-${localSeen}` : base

    if (globalSlug === target) {
      return { offset, page, slug: globalSlug, pageLocalSlug }
    }
    return null
  }

  for (const line of iterLinesWithOffsets(content, fmLen)) {
    if (openFence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line.text)
      if (
        closeMatch &&
        closeMatch[1].trimEnd() === openFence.quotePrefix &&
        closeMatch[2][0] === openFence.char &&
        closeMatch[2].length >= openFence.len
      ) {
        openFence = null
        continue
      }
      if (openFence.quotePrefix && !line.text.trimStart().startsWith('>')) {
        openFence = null
      } else {
        continue
      }
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line.text)
    if (fenceMatch && !(fenceMatch[3][0] === '`' && fenceMatch[4].includes('`'))) {
      openFence = {
        quotePrefix: fenceMatch[1].trimEnd(),
        char: fenceMatch[3][0],
        len: fenceMatch[3].length,
      }
      prevParagraphLine = null
      continue
    }

    if (prevParagraphLine && SETEXT_UNDERLINE_RE.test(line.text)) {
      const hit = visitHeading(prevParagraphLine.text.trim(), prevParagraphLine.from)
      prevParagraphLine = null
      if (hit) return hit
      continue
    }

    const atxMatch = ATX_HEADING_RE.exec(line.text)
    if (atxMatch) {
      prevParagraphLine = null
      const cleaned = (atxMatch[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').replace(/^#+[ \t]*$/, '').trim()
      const hit = visitHeading(cleaned, line.from)
      if (hit) return hit
      continue
    }

    if (line.text.trim() === '' || NON_PARAGRAPH_START_RE.test(line.text)) {
      prevParagraphLine = null
    } else {
      prevParagraphLine = line
    }
  }

  return null
}

// 去掉 style、class、id，避免文档内容改动或冒充软件自己的界面。
const SANITIZE = {
  FORBID_TAGS: ['style', 'form', 'button', 'select', 'textarea', 'dialog'],
  FORBID_ATTR: ['style', 'class', 'id', 'name'],
}

async function highlightBlock(code) {
  const description = findLanguage(code.dataset.language) ?? matchCodeLanguage(code.dataset.language)
  if (!description) return
  const parser = (await description.load())?.language?.parser
  if (!parser || code.isConnected === false) return
  const text = code.textContent
  const output = document.createDocumentFragment()
  const append = (content, classes) => {
    const node = document.createElement('span')
    node.textContent = content
    node.className = classes
    output.append(node)
  }
  highlightCode(text, parser.parse(text), highlightStyle, append, () => output.append('\n'))
  code.replaceChildren(output)
}

function addCopyButton(code, copy) {
  const block = el('div', { className: 'code-block' })
  code.parentElement.replaceWith(block)
  block.append(code.parentElement)
  if (code.textContent.trim()) block.append(copyButton(() => code.textContent, copy))
}

/** 判断图片地址是否为需要按文档所在目录解析的相对路径。 */
export function isRelativeImageSrc(src) {
  const value = src?.trim()
  return Boolean(value) && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)
}

/** 将阅读页中的相对路径图片替换为本地读取得到的 Data URL；返回在全部图片结算后完成的 Promise（单图失败不阻断其余图片）。 */
export function resolveMarkdownImages(container, loadImage) {
  if (!loadImage) return Promise.resolve()
  const tasks = []
  for (const img of container.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src')
    if (!isRelativeImageSrc(src)) continue
    let pending
    try {
      pending = Promise.resolve(loadImage(src.trim()))
    } catch {
      continue
    }
    const task = pending
      .then((dataUrl) => {
        if (!dataUrl || img.isConnected === false) return
        img.src = dataUrl
        if (typeof img.decode === 'function') {
          return img.decode().catch(() => {})
        }
      })
      .catch(() => {})
    tasks.push(task)
  }
  return tasks.length ? Promise.allSettled(tasks).then(() => {}) : Promise.resolve()
}

/** 把 Markdown 显示到容器里，返回在代码块上色与本地图片读取全部完成后结算的 Promise；任务清单编号与源码偏移严格同源。 */
export function renderMarkdown(
  container,
  source,
  copy,
  { loadImage, stripFrontmatter = true, offsetAdjust = 0 } = {},
) {
  const text = String(source ?? '')
  const fm = stripFrontmatter ? matchFrontmatter(text) : ''
  const body = fm ? text.slice(fm.length) : text
  const tokens = marked.lexer(body)
  const html = marked.parser(tokens)
  container.replaceChildren(DOMPurify.sanitize(html, { ...SANITIZE, RETURN_DOM_FRAGMENT: true }))

  // 仅绑定 Marked 自身生成的 GFM 任务复选框，并与 extractMarkdownTasks 共享同一份词法树。
  const tasks = extractMarkdownTasks(text, { stripFrontmatter, tokens })
  const checkboxes = container.querySelectorAll('li input[type="checkbox"][data-gfm-task]')
  for (let i = 0; i < checkboxes.length; i++) {
    const checkbox = checkboxes[i]
    const task = tasks[i]
    if (!task) continue
    checkbox.disabled = false
    checkbox.dataset.taskIndex = String(i)
    if (task.from >= offsetAdjust) {
      checkbox.dataset.taskFrom = String(task.from - offsetAdjust)
      checkbox.dataset.taskTo = String(task.to - offsetAdjust)
    }
    checkbox.setAttribute('aria-label', checkbox.checked ? '标记为未完成' : '标记为已完成')
  }

  const pending = [resolveMarkdownImages(container, loadImage)]
  for (const code of container.querySelectorAll('pre > code[data-language]')) {
    addCopyButton(code, copy)
    if (code.textContent.length <= MAX_READER_HIGHLIGHT_LENGTH) {
      pending.push(
        highlightBlock(code).catch((error) => console.error(`代码块上色失败：${code.dataset.language}`, error)),
      )
    }
  }
  return Promise.allSettled(pending).then(() => {})
}

/** 以只读语法高亮视图渲染代码与配置文件，返回高亮完成的 Promise；超过 2 MB 时跳过高亮保持瞬开。 */
export function renderCodeDocument(container, source, language, copy) {
  const text = String(source ?? '')
  const code = el('code', { textContent: text })
  code.dataset.language = language || ''
  const pre = el('pre', {}, code)
  const block = el('div', { className: 'code-block reader-code' }, pre)
  if (text.trim()) block.append(copyButton(() => code.textContent, copy))
  container.replaceChildren(block)
  if (text.length <= MAX_READER_HIGHLIGHT_LENGTH) {
    return highlightBlock(code).catch((error) => console.error(`代码块上色失败：${code.dataset.language}`, error))
  }
  return Promise.resolve()
}

/** 以居中无干扰的纯文本视图渲染无语言文档，仅写 textContent 不拼 HTML。 */
export function renderPlainText(container, source) {
  const text = String(source ?? '')
  if (!text) {
    container.replaceChildren(el('p', { className: 'reader-empty', textContent: '空白文档' }))
    return Promise.resolve()
  }
  container.replaceChildren(el('div', { className: 'reader-plain', textContent: text }))
  return Promise.resolve()
}

/**
 * 按文档语言分派阅读模式渲染：Markdown 排版、代码高亮或纯文本居中阅读；大文档默认自动分页，forceFull 时整篇渲染。
 * 同步返回分页元数据对象，并附带 `ready` Promise 以等待全部语法高亮与本地图片完成。
 */
export function renderDocument(container, doc, copy, { loadImage, page = 0, onPageChange, forceFull = false } = {}) {
  const isMarkdown = doc.language === MARKDOWN
  const pageInfo = forceFull
    ? {
        paginated: false,
        page: 0,
        totalPages: 1,
        from: 0,
        to: doc.content?.length ?? 0,
        startLine: 1,
        endLine: doc.content?.lines ?? 1,
        openFencePrefix: '',
        closeFenceSuffix: '',
      }
    : getReaderPageRange(doc.content, page, { markdown: isMarkdown })
  const rawSource = pageInfo.paginated
    ? (typeof doc.content.sliceString === 'function'
        ? doc.content.sliceString(pageInfo.from, pageInfo.to)
        : String(doc.content).slice(pageInfo.from, pageInfo.to))
    : doc.content.toString()

  const source =
    isMarkdown && pageInfo.paginated && (pageInfo.openFencePrefix || pageInfo.closeFenceSuffix)
      ? `${pageInfo.openFencePrefix}${rawSource}${pageInfo.closeFenceSuffix}`
      : rawSource

  container.dataset.mode = isMarkdown ? 'markdown' : doc.language ? 'code' : 'plain'
  const renderTarget = pageInfo.paginated ? el('div', { className: 'reader-page-body' }) : container

  let ready
  if (isMarkdown) {
    ready = renderMarkdown(renderTarget, source, copy, {
      loadImage,
      stripFrontmatter: !pageInfo.paginated || pageInfo.page === 0,
      offsetAdjust: pageInfo.openFencePrefix?.length ?? 0,
    })
  } else if (doc.language) {
    ready = renderCodeDocument(renderTarget, source, doc.language, copy)
  } else {
    ready = renderPlainText(renderTarget, source)
  }

  if (pageInfo.paginated) {
    container.replaceChildren(
      createPagerBar(pageInfo, onPageChange),
      renderTarget,
      createPagerBar(pageInfo, onPageChange),
    )
  }
  pageInfo.ready = ready
  return pageInfo
}

/** 按 GitHub 规则滚动到对应标题；支持重复标题的 -1/-2 后缀，空 # 回到顶部。 */
export function scrollToHeading(container, hash) {
  const raw = String(hash ?? '').replace(/^#/, '')
  if (!raw) {
    container.scrollTop = 0
    return true
  }
  const target = safeDecode(raw).toLowerCase()
  const counts = new Map()
  for (const heading of container.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const base = slugOf(heading.textContent)
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    const slug = seen ? `${base}-${seen}` : base
    if (slug === target) {
      heading.scrollIntoView()
      return true
    }
  }
  return false
}
