// 本模块负责阅读模式渲染：Markdown 排版、代码只读高亮与纯文本居中阅读。
import { highlightCode } from '@lezer/highlight'
import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import { highlightStyle } from '../core/highlight.js'
import { MARKDOWN, findLanguage, matchCodeLanguage } from '../core/languages.js'
import { copyButton } from '../ui/copy-button.js'
import { el } from '../ui/dom.js'

// 与编辑区保持一致的 2 MB 语法高亮上限，避免大文件切进阅读模式卡顿。
export const MAX_READER_HIGHLIGHT_LENGTH = 2_000_000
// 超过 300 KB 的大文档在阅读模式启用 O(log N) 按页切片渲染，确保百兆文档切入阅读模式 < 20 ms 且不卡死。
export const LARGE_READER_THRESHOLD = 300_000
export const READER_PAGE_CHARS = 120_000

/** 计算分页阅读器第 index 个边界的精确字符偏移（就近吸附到换行符，保证相邻页严丝合缝）。 */
function readerPageBoundary(content, index, totalPages) {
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

/** 计算文档当前阅读页的偏移与行号区间；完全 O(log N)，绝不调用整篇 toString()。 */
export function getReaderPageRange(content, pageIndex = 0) {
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
    }
  }
  const totalPages = Math.max(1, Math.ceil(len / READER_PAGE_CHARS))
  const page = Math.max(0, Math.min(totalPages - 1, Math.trunc(pageIndex) || 0))
  const from = readerPageBoundary(content, page, totalPages)
  const to = readerPageBoundary(content, page + 1, totalPages)
  const startLine = typeof content.lineAt === 'function' ? content.lineAt(Math.min(from, len)).number : 1
  const endPos = to > from ? to - 1 : from
  const endLine = typeof content.lineAt === 'function' ? content.lineAt(Math.min(endPos, len)).number : startLine
  return { paginated: true, page, totalPages, from, to, startLine, endLine }
}

/** 根据字符偏移定位该偏移所在的大文档阅读页码。 */
export function pageIndexForOffset(content, offset) {
  const len = content?.length ?? 0
  if (len <= LARGE_READER_THRESHOLD) return 0
  const totalPages = Math.max(1, Math.ceil(len / READER_PAGE_CHARS))
  const pos = Math.max(0, Math.min(len, Math.trunc(offset) || 0))
  let page = Math.min(totalPages - 1, Math.floor(pos / READER_PAGE_CHARS))
  while (page > 0 && pos < readerPageBoundary(content, page, totalPages)) page--
  while (page + 1 < totalPages && pos >= readerPageBoundary(content, page + 1, totalPages)) page++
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
  },
})

/** 转成未过滤的 HTML，只能交给 renderMarkdown 使用；开头的 YAML 信息不显示。 */
export function toHtml(source) {
  return marked.parse(source.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, ''))
}

/** 与 GitHub 相同的标题锚点规则，让文内目录能跳转。 */
export function slugOf(heading) {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')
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

/** 将阅读页中的相对路径图片替换为本地读取得到的 Data URL。 */
export function resolveMarkdownImages(container, loadImage) {
  if (!loadImage) return
  for (const img of container.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src')
    if (!isRelativeImageSrc(src)) continue
    Promise.resolve(loadImage(src.trim()))
      .then((dataUrl) => {
        if (dataUrl && img.isConnected !== false) img.src = dataUrl
      })
      .catch(() => {})
  }
}

/** 把 Markdown 显示到容器里。代码块随后各自上色，失败时保留原文；任务清单支持直接勾选。 */
export function renderMarkdown(container, source, copy, { loadImage } = {}) {
  container.replaceChildren(DOMPurify.sanitize(toHtml(source), { ...SANITIZE, RETURN_DOM_FRAGMENT: true }))
  // 为 GFM 任务清单启用交互并按 Marked 渲染顺序编号，供阅读模式点击回写原文。
  const checkboxes = container.querySelectorAll('li input[type="checkbox"]')
  for (let i = 0; i < checkboxes.length; i++) {
    const checkbox = checkboxes[i]
    checkbox.disabled = false
    checkbox.dataset.taskIndex = String(i)
    checkbox.setAttribute('aria-label', checkbox.checked ? '标记为未完成' : '标记为已完成')
  }
  resolveMarkdownImages(container, loadImage)
  for (const code of container.querySelectorAll('pre > code[data-language]')) {
    addCopyButton(code, copy)
    if (code.textContent.length <= MAX_READER_HIGHLIGHT_LENGTH) {
      highlightBlock(code).catch((error) => console.error(`代码块上色失败：${code.dataset.language}`, error))
    }
  }
}

/** 以只读语法高亮视图渲染代码与配置文件；超过 2 MB 时跳过高亮保持瞬开。 */
export function renderCodeDocument(container, source, language, copy) {
  const text = String(source ?? '')
  const code = el('code', { textContent: text })
  code.dataset.language = language || ''
  const pre = el('pre', {}, code)
  const block = el('div', { className: 'code-block reader-code' }, pre)
  if (text.trim()) block.append(copyButton(() => code.textContent, copy))
  container.replaceChildren(block)
  if (text.length <= MAX_READER_HIGHLIGHT_LENGTH) {
    highlightBlock(code).catch((error) => console.error(`代码块上色失败：${code.dataset.language}`, error))
  }
}

/** 以居中无干扰的纯文本视图渲染无语言文档，仅写 textContent 不拼 HTML。 */
export function renderPlainText(container, source) {
  const text = String(source ?? '')
  if (!text) {
    container.replaceChildren(el('p', { className: 'reader-empty', textContent: '空白文档' }))
    return
  }
  container.replaceChildren(el('div', { className: 'reader-plain', textContent: text }))
}

/** 按文档语言分派阅读模式渲染：Markdown 排版、代码高亮或纯文本居中阅读；大文档默认自动分页，forceFull 时整篇渲染。 */
export function renderDocument(container, doc, copy, { loadImage, page = 0, onPageChange, forceFull = false } = {}) {
  const pageInfo = forceFull
    ? {
        paginated: false,
        page: 0,
        totalPages: 1,
        from: 0,
        to: doc.content?.length ?? 0,
        startLine: 1,
        endLine: doc.content?.lines ?? 1,
      }
    : getReaderPageRange(doc.content, page)
  const source = pageInfo.paginated
    ? (typeof doc.content.sliceString === 'function'
        ? doc.content.sliceString(pageInfo.from, pageInfo.to)
        : String(doc.content).slice(pageInfo.from, pageInfo.to))
    : doc.content.toString()

  container.dataset.mode = doc.language === MARKDOWN ? 'markdown' : doc.language ? 'code' : 'plain'
  const renderTarget = pageInfo.paginated ? el('div', { className: 'reader-page-body' }) : container

  if (doc.language === MARKDOWN) {
    renderMarkdown(renderTarget, source, copy, { loadImage })
  } else if (doc.language) {
    renderCodeDocument(renderTarget, source, doc.language, copy)
  } else {
    renderPlainText(renderTarget, source)
  }

  if (pageInfo.paginated) {
    container.replaceChildren(
      createPagerBar(pageInfo, onPageChange),
      renderTarget,
      createPagerBar(pageInfo, onPageChange),
    )
  }
  return pageInfo
}

const safeDecode = (value) => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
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
