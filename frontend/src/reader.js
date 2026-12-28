// 本模块负责 Markdown 阅读模式：转成网页、过滤危险内容、给代码块上色。
import { LanguageDescription } from '@codemirror/language'
import { highlightCode } from '@lezer/highlight'
import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import { highlightStyle } from './editor.js'
import { languages } from './languages.js'
import { copyButton, el } from './ui.js'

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
  const { language } = code.dataset
  const description = language && LanguageDescription.matchLanguageName(languages, language, false)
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
  block.append(code.parentElement, copyButton(() => code.textContent, copy))
}

/** 把 Markdown 显示到容器里。代码块随后各自上色，失败时保留原文。 */
export function renderMarkdown(container, source, copy) {
  container.replaceChildren(DOMPurify.sanitize(toHtml(source), { ...SANITIZE, RETURN_DOM_FRAGMENT: true }))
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
