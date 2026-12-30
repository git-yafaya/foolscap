// 本模块负责标题栏标签页与单标签完整文件名区：支持增删、水平拖拽重排、拖出独立窗口与右键菜单。
import { isDirty } from '../core/document.js'
import { byId, el, icon } from '../ui/dom.js'
import { openMenu } from '../ui/menu.js'
import { moveIndicator } from '../ui/segmented.js'

const FADE = 28
const DRAG_THRESHOLD = 6
const DETACH_VERTICAL_PX = 36
const DETACH_HORIZONTAL_PX = 48
const DETACH_OFFSET_X = 80
const DETACH_OFFSET_Y = 18

export function createTabs({
  workspace,
  onClose,
  onCopyPath,
  onRevealInExplorer,
  canRevealInExplorer,
  onDetachTab,
  canSpawnWindow,
  getShortcutHint,
}) {
  const bar = byId('tabs')
  const newButton = byId('new')
  const docTitle = byId('doc-title')
  const docTitleName = docTitle?.querySelector?.('.doc-title-name')
  const indicator = bar.querySelector('.indicator')
  const tabs = new Map()
  let suppressClick = false
  let tabMode = 'multi'

  const tabNodes = () => [...bar.querySelectorAll('.tab')]

  /** 把标签 DOM 节点安放到指定位置，确保与 workspace.docs 顺序完全同步。 */
  function placeTabElement(tab, index) {
    const siblings = tabNodes().filter((node) => node !== tab)
    const before = siblings[index] ?? null
    if (before) bar.insertBefore(tab, before)
    else bar.append(tab)
  }

  /** 更新单标签模式下铺满标题栏中段的完整文件名与未保存圆点。 */
  function renderDocTitle(doc) {
    if (!docTitle) return
    const current = doc ?? workspace.active
    if (!current) return
    const dirty = isDirty(current)
    if (docTitleName) docTitleName.textContent = current.name
    else docTitle.textContent = current.name
    docTitle.title = current.path ?? current.name
    docTitle.classList.toggle('dirty', dirty)
  }

  /** 切换多标签 / 单标签标题栏展示：单标签隐藏标签栏与新建按钮，直接显示完整文件名。 */
  function setTabMode(mode) {
    tabMode = mode === 'single' ? 'single' : 'multi'
    const isSingle = tabMode === 'single'
    bar.hidden = isSingle
    if (newButton) newButton.hidden = isSingle
    if (docTitle) docTitle.hidden = !isSingle
    renderDocTitle(workspace.active)
    if (!isSingle) placeIndicator(false)
  }

  if (docTitle) {
    docTitle.oncontextmenu = (event) => {
      const doc = workspace.active
      if (!doc?.path) return
      event.preventDefault()
      const items = [{ label: '复制文件路径', run: () => onCopyPath?.(doc.path) }]
      if (canRevealInExplorer?.()) {
        items.push({ label: '在资源管理器中显示', run: () => onRevealInExplorer?.(doc.path) })
      }
      openMenu(docTitle, items, { point: { x: event.clientX, y: event.clientY } })
    }
  }

  /** 按鼠标右键坐标打开标签页上下文菜单。 */
  function openTabContextMenu(doc, tab, event) {
    event.preventDefault()
    const closeHint = typeof getShortcutHint === 'function' ? getShortcutHint('close') : 'Ctrl+W'
    const items = [
      { label: '关闭标签页', ...(closeHint ? { hint: closeHint } : {}), run: () => onClose(doc) },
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
    if (workspace.docs.length >= 2 && canSpawnWindow?.()) {
      items.push({ label: '在新窗口中打开', run: () => onDetachTab?.(doc) })
    }
    if (doc.path) {
      items.push('separator', { label: '复制文件路径', run: () => onCopyPath?.(doc.path) })
      if (canRevealInExplorer?.()) {
        items.push({ label: '在资源管理器中显示', run: () => onRevealInExplorer?.(doc.path) })
      }
    }
    openMenu(tab, items, { point: { x: event.clientX, y: event.clientY } })
  }

  /** 判断当前指针是否已拖出标题栏或窗口边界足够距离，满足独立窗口分离条件。 */
  function isPointerOutsideForDetach(event) {
    if (tabMode === 'single' || workspace.docs.length < 2 || !canSpawnWindow?.()) return false
    const titlebar = bar.closest?.('.titlebar') ?? bar
    const rect = titlebar.getBoundingClientRect?.() ?? { top: 0, bottom: 42 }
    const winWidth = window.innerWidth || document.documentElement?.clientWidth || 0
    const outsideVert = event.clientY > rect.bottom + DETACH_VERTICAL_PX || event.clientY < rect.top - DETACH_VERTICAL_PX
    const outsideHoriz = event.clientX < -DETACH_HORIZONTAL_PX || (winWidth > 0 && event.clientX > winWidth + DETACH_HORIZONTAL_PX)
    return outsideVert || outsideHoriz
  }

  /** 为标签页绑定水平拖拽重排与拖出窗口单开新窗口手势。 */
  function bindDrag(doc, tab) {
    tab.onpointerdown = (event) => {
      if (event.button !== 0 || event.target?.closest?.('.tab-close')) return
      if (workspace.docs.length < 2) return
      const startX = event.clientX
      const startY = event.clientY
      const pointerId = event.pointerId
      let dragging = false
      let detaching = false

      const onMove = (moveEvent) => {
        const dx = Math.abs(moveEvent.clientX - startX)
        const dy = Math.abs(moveEvent.clientY - startY)
        if (!dragging && dx <= DRAG_THRESHOLD && dy <= DRAG_THRESHOLD) return
        if (!dragging) {
          dragging = true
          suppressClick = true
          tab.classList.add('dragging')
          bar.classList.add('reordering')
          try {
            tab.setPointerCapture?.(pointerId)
          } catch {}
        }

        const shouldDetach = isPointerOutsideForDetach(moveEvent)
        if (shouldDetach !== detaching) {
          detaching = shouldDetach
          tab.classList.toggle('detaching', detaching)
        }
        if (detaching) return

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

      const finish = (upEvent) => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        if (!dragging) return
        const shouldSpawn = detaching && upEvent?.type === 'pointerup'
        tab.classList.remove('dragging', 'detaching')
        bar.classList.remove('reordering')
        try {
          if (tab.hasPointerCapture?.(pointerId)) tab.releasePointerCapture(pointerId)
        } catch {}
        placeIndicator(false)
        setTimeout(() => { suppressClick = false }, 0)
        if (shouldSpawn) {
          const hasPos = Number.isFinite(upEvent.screenX) && Number.isFinite(upEvent.screenY)
          onDetachTab?.(doc, {
            screenX: hasPos ? Math.round(upEvent.screenX - DETACH_OFFSET_X) : 0,
            screenY: hasPos ? Math.round(upEvent.screenY - DETACH_OFFSET_Y) : 0,
            hasPos,
          })
        }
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
    if (doc === workspace.active) {
      document.title = `${doc.name} - 稿纸`
      renderDocTitle(doc)
    }
  }

  function placeIndicator(animate) {
    if (tabMode === 'single') return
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
    const entry = tabs.get(doc)
    if (entry) {
      entry.label.setAttribute('aria-current', 'true')
      entry.tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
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
  if (typeof ResizeObserver === 'function') new ResizeObserver(renderFades).observe(bar)
  document.fonts?.ready?.then?.(() => placeIndicator(false))

  return { setTabMode }
}
