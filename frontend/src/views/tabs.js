// 本模块负责标签页一栏：跟随工作区增删、切换和标出未保存。
import { isDirty } from '../core/document.js'
import { byId, el, icon } from '../ui/dom.js'
import { moveIndicator } from '../ui/segmented.js'

const FADE = 28

export function createTabs({ workspace, onClose }) {
  const bar = byId('tabs')
  const indicator = bar.querySelector('.indicator')
  const tabs = new Map()

  function add(doc) {
    const label = el('button', { className: 'tab-label', onclick: () => workspace.activate(doc, { byUser: true }) })
    const close = el('button', { className: 'tab-close', onclick: () => onClose(doc) })
    close.innerHTML = icon('close')
    const tab = el('div', { className: 'tab' }, label, close)
    // 用鼠标点标签时，光标留在正文里。
    tab.onmousedown = (event) => event.preventDefault()
    tab.onauxclick = ({ button }) => button === 1 && onClose(doc)
    tabs.set(doc, { tab, label, close })
    bar.append(tab)
    render(doc)
  }

  function render(doc) {
    const { tab, label, close } = tabs.get(doc)
    const dirty = isDirty(doc)
    if (label.textContent !== doc.name) {
      label.textContent = doc.name
      placeIndicator(false)
    }
    label.title = doc.path ?? doc.name
    tab.classList.toggle('dirty', dirty)
    close.setAttribute('aria-label', `关闭 ${doc.name}${dirty ? '（未保存）' : ''}`)
    if (doc === workspace.active) document.title = `${doc.name} - 稿纸`
  }

  function placeIndicator(animate) {
    if (workspace.active) moveIndicator(indicator, tabs.get(workspace.active).tab, animate)
    renderFades()
  }

  /** 标签放不下时，让还有内容的那一侧渐隐，提示可以滚动。 */
  function renderFades() {
    const hiddenRight = bar.scrollWidth - bar.clientWidth - bar.scrollLeft
    bar.style.setProperty('--fade-left', `${Math.min(FADE, bar.scrollLeft)}px`)
    bar.style.setProperty('--fade-right', `${Math.min(FADE, Math.max(0, hiddenRight))}px`)
  }

  workspace.on('add', add)
  workspace.on('change', render)
  workspace.on('activate', (doc, { previous, byUser }) => {
    tabs.get(previous)?.label.removeAttribute('aria-current')
    const { tab, label } = tabs.get(doc)
    label.setAttribute('aria-current', 'true')
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    placeIndicator(byUser)
    render(doc)
  })
  workspace.on('remove', (doc) => {
    tabs.get(doc).tab.remove()
    tabs.delete(doc)
    placeIndicator(false)
  })

  bar.onscroll = renderFades
  bar.onwheel = ({ deltaX, deltaY }) => bar.scrollBy({ left: deltaX || deltaY })
  new ResizeObserver(renderFades).observe(bar)
  document.fonts.ready.then(() => placeIndicator(false))
}
