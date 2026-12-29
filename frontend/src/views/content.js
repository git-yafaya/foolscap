// 本模块负责正文区域在编辑和阅读之间切换；阅读页盖在编辑区上面，编辑位置因此不会丢。
import { canRead, replaceContent } from '../core/document.js'
import { MARKDOWN } from '../core/languages.js'
import { toggleMarkdownTask } from '../core/markdown-tasks.js'
import { byId } from '../ui/dom.js'
import { segmented } from '../ui/segmented.js'
import { guard } from '../ui/toast.js'

const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:)/i
const LOCAL_FILE_SCHEME_RE = /^file:/i
const WIN_DRIVE_RE = /^[a-z]:[\\/]/i
const ANY_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

/** 将链接拆分为路径部分与可选 #hash 片段（保留 # 前缀）。 */
function splitHash(href) {
  const index = href.indexOf('#')
  if (index < 0) return { pathPart: href.trim(), hashPart: '' }
  return { pathPart: href.slice(0, index).trim(), hashPart: href.slice(index) }
}

export function createContent({ workspace, editor, copy, openLink, readLocalImage, resolveLocalLink, openLocalFile, shortcut }) {
  const reader = byId('reader')
  const scrollTops = new WeakMap()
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

  const renderReader = (doc) => {
    const task = guard(async () => {
      const { renderDocument } = await import('./markdown.js')
      // 加载期间可能已换到别的标签页或切回编辑。
      if (doc !== workspace.active || !doc.reading) return
      const loadImage = doc.path && readLocalImage ? (src) => readLocalImage(doc.path, src) : null
      renderDocument(reader, doc, copy, { loadImage })
      reader.scrollTop = scrollTops.get(doc) ?? editor.scrollProgress() * (reader.scrollHeight - reader.clientHeight)
    })()
    renderTask = task
    return task
  }

  const followLink = guard(async (event) => {
    if (event.type === 'click' && event.button !== 0) return
    if (event.type === 'auxclick' && event.button !== 1) return
    const rawHref = event.target?.closest?.('a')?.getAttribute?.('href')
    if (rawHref == null) return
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
    if (!targetDoc) return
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
    if (doc.reading) renderReader(doc)
    focus(doc)
  })
  workspace.on('change', (doc, changed) => {
    if ('reading' in changed) scrollTops.delete(doc)
    if (doc !== workspace.active) return
    showMode(doc)
    if (doc.reading && ('reading' in changed || 'content' in changed || 'path' in changed || 'language' in changed)) {
      renderReader(doc)
    }
    if ('reading' in changed) focus(doc)
  })
}
