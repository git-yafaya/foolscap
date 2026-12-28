// 本模块负责显示 Markdown：转成网页、过滤危险内容、给代码块上色。
import { highlightCode } from '@lezer/highlight'
import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import { highlightStyle } from '../core/highlight.js'
import { matchCodeLanguage } from '../core/languages.js'
import { copyButton } from '../ui/copy-button.js'
import { el } from '../ui/dom.js'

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
  return marked.parse(source.replace(/^---\n[\s\S]*?\n---(\n|$)/, ''))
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
  const description = matchCodeLanguage(code.dataset.language)
  if (!description) return
  const { parser } = (await description.load()).language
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

/** 把 Markdown 显示到容器里。代码块随后各自上色，失败时保留原文。 */
export function renderMarkdown(container, source, copy, { loadImage } = {}) {
  container.replaceChildren(DOMPurify.sanitize(toHtml(source), { ...SANITIZE, RETURN_DOM_FRAGMENT: true }))
  resolveMarkdownImages(container, loadImage)
  for (const code of container.querySelectorAll('pre > code[data-language]')) {
    addCopyButton(code, copy)
    highlightBlock(code).catch((error) => console.error(`代码块上色失败：${code.dataset.language}`, error))
  }
}

export function scrollToHeading(container, hash) {
  const target = decodeURIComponent(hash.slice(1)).toLowerCase()
  const headings = [...container.querySelectorAll('h1, h2, h3, h4, h5, h6')]
  headings.find((heading) => slugOf(heading.textContent) === target)?.scrollIntoView()
}
