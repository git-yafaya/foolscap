// 本模块负责正文区域在编辑和阅读之间切换；阅读页盖在编辑区上面，编辑位置因此不会丢。
import { canRead } from '../core/document.js'
import { byId } from '../ui/dom.js'
import { segmented } from '../ui/segmented.js'
import { guard } from '../ui/toast.js'

export function createContent({ workspace, editor, copy, openLink, readLocalImage, shortcut }) {
  const reader = byId('reader')
  const scrollTops = new WeakMap()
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

  const renderReader = guard(async (doc) => {
    const { renderMarkdown } = await import('./markdown.js')
    // 加载期间可能已换到别的标签页或切回编辑。
    if (doc !== workspace.active || !doc.reading) return
    const loadImage = doc.path && readLocalImage ? (src) => readLocalImage(doc.path, src) : null
    renderMarkdown(reader, doc.content.toString(), copy, { loadImage })
    reader.scrollTop = scrollTops.get(doc) ?? editor.scrollProgress() * (reader.scrollHeight - reader.clientHeight)
  })

  const followLink = guard(async (event) => {
    const href = event.target.closest('a')?.getAttribute('href')
    if (href == null) return
    // 不能让链接把软件自己的页面换掉。
    event.preventDefault()
    if (/^(https?:|mailto:)/i.test(href)) return openLink(href)
    if (!href.startsWith('#')) throw new Error('暂不支持打开指向本地文件的链接。')
    const { scrollToHeading } = await import('./markdown.js')
    scrollToHeading(reader, href)
  })
  reader.onclick = followLink
  reader.onauxclick = followLink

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
    if (doc.reading && ('reading' in changed || 'content' in changed || 'path' in changed)) renderReader(doc)
    if ('reading' in changed) focus(doc)
  })
}
