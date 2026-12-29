// 本模块负责标签页一栏：跟随工作区增删、拖拽重排、右键菜单、切换和标出未保存。
import { isDirty } from '../core/document.js'
import { byId, el, icon } from '../ui/dom.js'
import { openMenu } from '../ui/menu.js'
import { moveIndicator } from '../ui/segmented.js'

const FADE = 28
const DRAG_THRESHOLD = 6

export function createTabs({ workspace, onClose, onCopyPath, onRevealInExplorer, canRevealInExplorer }) {
  const bar = byId('tabs')
  const indicator = bar.querySelector('.indicator')
  const tabs = new Map()
  let suppressClick = false

  const tabNodes = () => [...bar.querySelectorAll('.tab')]

  /** 把标签 DOM 节点安放到指定位置，确保与 workspace.docs 顺序完全同步。 */
  function placeTabElement(tab, index) {
    const siblings = tabNodes().filter((node) => node !== tab)
    const before = siblings[index] ?? null
    if (before) bar.insertBefore(tab, before)
    else bar.append(tab)
  }

  /** 按鼠标右键坐标打开标签页上下文菜单。 */
  function openTabContextMenu(doc, tab, event) {
    event.preventDefault()
    const items = [
      { label: '关闭标签页', hint: 'Ctrl+W', run: () => onClose(doc) },
      {
        label: '关闭其他标签页',
        disabled: workspace.docs.length <= 1,
        run: async () => {
          for (const other of workspace.docs) {
            if (other === doc) continue
            const closed = await onClose(other)
            if (closed === false) break
          }
        },
      },
    ]
    if (doc.path) {
      items.push('separator', { label: '复制文件路径', run: () => onCopyPath?.(doc.path) })
      if (canRevealInExplorer?.()) {
        items.push({ label: '在资源管理器中显示', run: () => onRevealInExplorer?.(doc.path) })
      }
    }
    openMenu(tab, items, { point: { x: event.clientX, y: event.clientY } })
  }

  /** 为标签页绑定水平拖拽重排交互：超过阈值后再进入拖拽态，不影响正常点击。 */
  function bindDrag(doc, tab) {
    tab.onpointerdown = (event) => {
      if (event.button !== 0 || event.target?.closest?.('.tab-close')) return
      if (workspace.docs.length < 2) return
      const startX = event.clientX
      const pointerId = event.pointerId
      let dragging = false

      const onMove = (moveEvent) => {
        if (!dragging && Math.abs(moveEvent.clientX - startX) <= DRAG_THRESHOLD) return
        if (!dragging) {
          dragging = true
          suppressClick = true
          tab.classList.add('dragging')
          bar.classList.add('reordering')
          try {
            tab.setPointerCapture?.(pointerId)
          } catch {}
        }
        const docs = workspace.docs
        const currentIndex = docs.indexOf(doc)
        if (currentIndex < 0) return
        const ordered = tabNodes()
        let targetIndex = currentIndex
        for (let i = 0; i < ordered.length; i++) {
          const node = ordered[i]
          if (node === tab) continue
          const rect = node.getBoundingClientRect()
          const mid = rect.left + rect.width / 2
          if (i < currentIndex && moveEvent.clientX < mid) {
            targetIndex = i
            break
          }
          if (i > currentIndex && moveEvent.clientX > mid) {
            targetIndex = i
          }
        }
        if (targetIndex !== currentIndex) workspace.move(doc, targetIndex)
      }

      const finish = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        if (!dragging) return
        tab.classList.remove('dragging')
        bar.classList.remove('reordering')
        try {
          if (tab.hasPointerCapture?.(pointerId)) tab.releasePointerCapture(pointerId)
        } catch {}
        placeIndicator(false)
        setTimeout(() => { suppressClick = false }, 0)
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
    }
  }

  function add(doc, { index } = {}) {
    const label = el('button', {
      className: 'tab-label',
      onclick: () => {
        if (suppressClick) {
          suppressClick = false
          return
        }
        workspace.activate(doc, { byUser: true })
      },
    })
    const close = el('button', { className: 'tab-close', onclick: () => onClose(doc) })
    close.innerHTML = icon('close')
    const tab = el('div', { className: 'tab' }, label, close)
    // 用鼠标点标签时，光标留在正文里。
    tab.onmousedown = (event) => event.preventDefault()
    tab.onauxclick = ({ button }) => button === 1 && onClose(doc)
    tab.oncontextmenu = (event) => openTabContextMenu(doc, tab, event)
    bindDrag(doc, tab)
    tabs.set(doc, { tab, label, close })
    if (Number.isFinite(index)) placeTabElement(tab, index)
    else bar.append(tab)
    render(doc)
    placeIndicator(false)
  }

  function render(doc) {
    const entry = tabs.get(doc)
    if (!entry) return
    const { tab, label, close } = entry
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
    const activeEntry = workspace.active && tabs.get(workspace.active)
    if (activeEntry) moveIndicator(indicator, activeEntry.tab, animate)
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
  workspace.on('reorder', (doc, toIndex) => {
    const entry = tabs.get(doc)
    if (!entry) return
    placeTabElement(entry.tab, toIndex)
    placeIndicator(false)
  })
  workspace.on('activate', (doc, { previous, byUser }) => {
    tabs.get(previous)?.label.removeAttribute('aria-current')
    const { tab, label } = tabs.get(doc)
    label.setAttribute('aria-current', 'true')
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    placeIndicator(byUser)
    render(doc)
  })
  workspace.on('remove', (doc) => {
    tabs.get(doc)?.tab.remove()
    tabs.delete(doc)
    placeIndicator(false)
  })

  bar.onscroll = renderFades
  bar.onwheel = ({ deltaX, deltaY }) => bar.scrollBy({ left: deltaX || deltaY })
  new ResizeObserver(renderFades).observe(bar)
  document.fonts.ready.then(() => placeIndicator(false))
}
