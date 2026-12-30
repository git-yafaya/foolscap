// 本模块负责标题栏标签页与单标签完整文件名区：支持增删、顺滑拖拽重排、跨窗口拖出/停靠指示与右键菜单。
import { isDirty } from '../core/document.js'
import { PALETTES, normalizeHex } from '../core/themes.js'
import { byId, el, icon } from '../ui/dom.js'
import { openMenu } from '../ui/menu.js'
import { moveIndicator } from '../ui/segmented.js'

const FADE = 28
const DRAG_THRESHOLD_PX = 5
const DETACH_VERTICAL_PX = 26
const DETACH_HORIZONTAL_PX = 26
const DETACH_OFFSET_X = 80
const DETACH_OFFSET_Y = 18
const DROP_INDICATOR_WIDTH = 2
const LIGHT_DARK_RE = /^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/i
const RGB_RE = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i

/** 将单个 CSS 颜色值（十六进制、light-dark 或 rgb/rgba）解析为规范的 #rrggbb 字符串。 */
function cssColorToHex(value, isDark) {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  const direct = normalizeHex(raw)
  if (direct) return direct
  const lightDark = LIGHT_DARK_RE.exec(raw)
  if (lightDark) return cssColorToHex(isDark ? lightDark[2] : lightDark[1], isDark)
  const rgb = RGB_RE.exec(raw)
  if (rgb) {
    const channel = (n) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0')
    return `#${channel(rgb[1])}${channel(rgb[2])}${channel(rgb[3])}`
  }
  return null
}

/** 读取当前生效的 --paper / --ink / --accent 实际十六进制色值，供原生悬浮标签绘制使用。 */
function readThemeHexColors() {
  const root = document.documentElement
  const theme = root?.dataset?.theme
  const scheme = root?.dataset?.scheme
  const isDark =
    theme === 'dark' ||
    scheme === 'dark' ||
    (theme !== 'light' && scheme !== 'light' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches))
  const palette = PALETTES.find((item) => item.id === root?.dataset?.palette) ?? PALETTES[0]
  const fallback = palette[isDark ? 'dark' : 'light']
  const computed = typeof window.getComputedStyle === 'function' && root ? window.getComputedStyle(root) : null

  const resolveVar = (prop, fallbackHex) => {
    const fromComputed = computed?.getPropertyValue?.(prop)
    const fromInline = root?.style?.getPropertyValue?.(prop)
    const parsed = cssColorToHex(fromComputed || fromInline, isDark)
    if (parsed) return parsed
    if (typeof window.getComputedStyle === 'function' && document.body && typeof document.createElement === 'function') {
      const probe = document.createElement('span')
      probe.style.color = `var(${prop})`
      probe.style.display = 'none'
      document.body.append(probe)
      const resolved = cssColorToHex(window.getComputedStyle(probe)?.color, isDark)
      probe.remove()
      if (resolved) return resolved
    }
    return fallbackHex
  }

  return {
    paperHex: resolveVar('--paper', fallback.paper),
    inkHex: resolveVar('--ink', fallback.ink),
    accentHex: resolveVar('--accent', fallback.accent),
  }
}

export function createTabs({
  workspace,
  onClose,
  onCopyPath,
  onRevealInExplorer,
  canRevealInExplorer,
  onDetachTab,
  canSpawnWindow,
  onDragStart,
  onDragDetached,
  onDragCancel,
  onDragEndInBar,
  onCompleteTabDrag,
  getShortcutHint,
}) {
  const bar = byId('tabs')
  const newButton = byId('new')
  const docTitle = byId('doc-title')
  const docTitleName = docTitle?.querySelector?.('.doc-title-name')
  const indicator = bar.querySelector('.indicator')
  const dropIndicator = el('span', { className: 'tab-drop-indicator', aria: { hidden: 'true' }, hidden: true })
  bar.append(dropIndicator)
  const tabs = new Map()
  let suppressClick = false
  let tabMode = 'multi'
  let dragChain = null
  let dragSeq = 0
  let activeDrag = null

  const tabNodes = () => [...bar.querySelectorAll('.tab')]
  const canDesktopDrag = () => Boolean(canSpawnWindow?.())

  /** 按 FIFO 顺序串行派发原生拖拽 IPC，空闲时立即触发，忙时排队避免 Go 侧并发乱序执行。 */
  function enqueueDrag(fn) {
    if (typeof fn !== 'function') return Promise.resolve()
    const track = (promise) => {
      const tail = promise
        .catch((error) => console.error(error))
        .finally(() => {
          if (dragChain === tail) dragChain = null
        })
      dragChain = tail
      return tail
    }
    if (!dragChain) {
      try {
        const res = fn()
        return res && typeof res.then === 'function' ? track(Promise.resolve(res)) : Promise.resolve(res)
      } catch (error) {
        console.error(error)
        return Promise.resolve()
      }
    }
    const run = () => fn()
    return track(dragChain.then(run, run))
  }

  /** 把标签 DOM 节点安放到指定位置，确保与 workspace.docs 顺序完全同步。 */
  function placeTabElement(tab, index) {
    const siblings = tabNodes().filter((node) => node !== tab)
    const before = siblings[index] ?? (dropIndicator.parentElement === bar ? dropIndicator : null)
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

  /** 根据目标窗口 CSS clientX 与各标签中点计算跨窗口拖入时的精确插入索引（0..docs.length）。 */
  function getDropInsertIndex(clientX) {
    const nodes = tabNodes()
    if (!nodes.length || clientX == null || !Number.isFinite(Number(clientX))) return nodes.length
    const x = Number(clientX)
    for (let i = 0; i < nodes.length; i++) {
      const rect = nodes[i].getBoundingClientRect()
      const mid = rect.left + rect.width / 2
      if (x < mid) return i
    }
    return nodes.length
  }

  /** 渲染或清除跨窗口拖拽悬停到当前标签栏时的垂直插入线与底色提示。 */
  function setDropHover({ active = false, clientX = 0 } = {}) {
    if (!active || tabMode === 'single') {
      dropIndicator.hidden = true
      delete dropIndicator.dataset.index
      bar.classList.remove('drop-target-active')
      return
    }
    const nodes = tabNodes()
    const index = getDropInsertIndex(clientX)
    const barRect = bar.getBoundingClientRect?.() ?? { left: 0, width: 0 }
    const scrollLeft = bar.scrollLeft || 0
    let x = 0
    if (nodes.length > 0) {
      if (index <= 0) {
        const firstRect = nodes[0].getBoundingClientRect()
        x = Math.max(0, Math.round(firstRect.left - barRect.left + scrollLeft))
      } else if (index < nodes.length) {
        const targetRect = nodes[index].getBoundingClientRect()
        x = Math.max(0, Math.round(targetRect.left - barRect.left + scrollLeft - DROP_INDICATOR_WIDTH / 2))
      } else {
        const lastRect = nodes[nodes.length - 1].getBoundingClientRect()
        const lastRight = Number.isFinite(lastRect.right) ? lastRect.right : lastRect.left + lastRect.width
        x = Math.max(0, Math.round(lastRight - barRect.left + scrollLeft - DROP_INDICATOR_WIDTH))
      }
    }
    dropIndicator.dataset.index = String(index)
    dropIndicator.style.transform = `translateX(${x}px)`
    dropIndicator.hidden = false
    bar.classList.add('drop-target-active')
  }

  /** 切换多标签 / 单标签标题栏展示：单标签隐藏标签栏与新建按钮，直接显示完整文件名。 */
  function setTabMode(mode) {
    tabMode = mode === 'single' ? 'single' : 'multi'
    const isSingle = tabMode === 'single'
    if (isSingle) {
      activeDrag?.cancel()
      setDropHover({ active: false })
    }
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

  /** 判断当前指针是否已拖出标签栏或窗口边界，触发脱离标签栏进入悬浮随鼠模式。 */
  function isPointerOutsideForDetach(event) {
    if (tabMode === 'single' || !canDesktopDrag()) return false
    const titlebar = bar.closest?.('.titlebar') ?? bar
    const titlebarRect = titlebar.getBoundingClientRect?.() ?? { left: 0, top: 0, right: 0, bottom: 42, width: 0, height: 42 }
    const barRect = bar.getBoundingClientRect?.() ?? titlebarRect
    const vertRect = barRect.height > 0 ? barRect : titlebarRect
    const winWidth = window.innerWidth || document.documentElement?.clientWidth || 0
    const outsideVert =
      event.clientY >= vertRect.bottom + DETACH_VERTICAL_PX ||
      event.clientY <= vertRect.top - DETACH_VERTICAL_PX
    const outsideWindowHoriz =
      event.clientX <= -DETACH_HORIZONTAL_PX ||
      (winWidth > 0 && event.clientX >= winWidth + DETACH_HORIZONTAL_PX)
    if (outsideVert || outsideWindowHoriz) return true
    if (workspace.docs.length === 1 && barRect.width > 0) {
      return (
        event.clientX <= barRect.left - DETACH_HORIZONTAL_PX ||
        event.clientX >= barRect.right + DETACH_HORIZONTAL_PX
      )
    }
    return false
  }

  /** 为标签页绑定跟手水平拖拽重排、脱离标签栏跨窗口拖拽及 Escape/pointercancel 取消手势。 */
  function bindDrag(doc, tab) {
    tab.onpointerdown = (event) => {
      if (event.button !== 0 || event.target?.closest?.('.tab-close')) return
      if (tabMode === 'single') return
      if (workspace.docs.length < 2 && !canDesktopDrag()) return
      const downRect = tab.getBoundingClientRect?.() ?? { left: 0, top: 0, width: tab.offsetWidth || 140, height: 36 }
      const tabWidth = Math.round(downRect.width || tab.offsetWidth || 140)
      const grabOffsetX = Math.max(0, Math.min(tabWidth, Math.round(event.clientX - downRect.left)))
      const grabOffsetY = Math.max(0, Math.min(Math.round(downRect.height || 36), Math.round(event.clientY - downRect.top)))
      const startX = event.clientX
      const startY = event.clientY
      const pointerId = event.pointerId
      let anchorX = startX
      let anchorScrollLeft = bar.scrollLeft || 0
      let dragging = false
      let detaching = false
      let finished = false
      let mySeq = 0

      /** 实时更新栏内标签位移，确保拖动与换位时零跳动。 */
      const applyDragTransform = (dx) => {
        tab.style.transform = `translateX(${dx}px)`
      }

      const onKeyDown = (keyEvent) => {
        if (keyEvent.key !== 'Escape' || !dragging) return
        keyEvent.preventDefault?.()
        keyEvent.stopPropagation?.()
        finish({ type: 'cancel' })
      }

      const onMove = (moveEvent) => {
        if (finished) return
        if (dragging && typeof moveEvent.buttons === 'number' && moveEvent.buttons === 0) {
          finish({ type: 'cancel' })
          return
        }
        const distX = Math.abs(moveEvent.clientX - startX)
        const distY = Math.abs(moveEvent.clientY - startY)
        if (!dragging && distX <= DRAG_THRESHOLD_PX && distY <= DRAG_THRESHOLD_PX) return
        if (!dragging) {
          dragging = true
          suppressClick = true
          mySeq = ++dragSeq
          tab.classList.add('dragging')
          bar.classList.add('reordering')
          if (doc === workspace.active) bar.classList.add('dragging-active')
          try {
            tab.setPointerCapture?.(pointerId)
          } catch {}
          const dragInfo = {
            title: doc.name,
            dirty: isDirty(doc),
            grabOffsetX,
            grabOffsetY,
            tabWidth,
            ...readThemeHexColors(),
          }
          enqueueDrag(() => onDragStart?.(dragInfo))
        }

        const shouldDetach = isPointerOutsideForDetach(moveEvent)
        if (shouldDetach !== detaching) {
          detaching = shouldDetach
          tab.classList.toggle('detaching', detaching)
          if (detaching) {
            tab.style.transform = ''
            const seq = mySeq
            enqueueDrag(() => (seq === dragSeq ? onDragDetached?.(true) : undefined))
            return
          }
          const curRect = tab.getBoundingClientRect?.()
          anchorX = (curRect ? curRect.left : 0) + grabOffsetX
          anchorScrollLeft = bar.scrollLeft || 0
          const seq = mySeq
          enqueueDrag(() => (seq === dragSeq ? onDragDetached?.(false) : undefined))
        }
        if (detaching) return

        const docs = workspace.docs
        const currentIndex = docs.indexOf(doc)
        if (currentIndex < 0) return

        let dx = moveEvent.clientX - anchorX + ((bar.scrollLeft || 0) - anchorScrollLeft)
        applyDragTransform(dx)

        if (docs.length < 2) return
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
        if (targetIndex !== currentIndex) {
          const beforeLeft = tab.getBoundingClientRect?.().left ?? 0
          workspace.move(doc, targetIndex)
          const afterLeft = tab.getBoundingClientRect?.().left ?? beforeLeft
          anchorX += afterLeft - beforeLeft
          dx = moveEvent.clientX - anchorX + ((bar.scrollLeft || 0) - anchorScrollLeft)
          applyDragTransform(dx)
        }
      }

      const finish = (upEvent) => {
        if (finished) return
        finished = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        window.removeEventListener('keydown', onKeyDown, true)
        if (activeDrag?.doc === doc) activeDrag = null
        if (!dragging) return

        const wasDetaching = detaching
        const isCancel = !upEvent || upEvent.type !== 'pointerup'
        dragSeq++
        tab.style.transform = ''
        tab.classList.remove('dragging', 'detaching')
        bar.classList.remove('reordering', 'dragging-active')
        try {
          if (tab.hasPointerCapture?.(pointerId)) tab.releasePointerCapture(pointerId)
        } catch {}
        placeIndicator(false)
        setTimeout(() => { suppressClick = false }, 0)

        if (isCancel) {
          enqueueDrag(() => onDragCancel?.({ detached: wasDetaching }))
          return
        }
        if (wasDetaching) {
          if (typeof onCompleteTabDrag === 'function') {
            enqueueDrag(() => onCompleteTabDrag(doc))
          } else if (typeof onDetachTab === 'function') {
            const hasPos = Number.isFinite(upEvent.screenX) && Number.isFinite(upEvent.screenY)
            onDetachTab(doc, {
              screenX: hasPos ? Math.round(upEvent.screenX - DETACH_OFFSET_X) : 0,
              screenY: hasPos ? Math.round(upEvent.screenY - DETACH_OFFSET_Y) : 0,
              hasPos,
            })
          }
          return
        }
        enqueueDrag(() => onDragEndInBar?.())
      }

      activeDrag = { doc, cancel: () => finish({ type: 'cancel' }) }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
      window.addEventListener('keydown', onKeyDown, true)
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
    else if (dropIndicator.parentElement === bar) bar.insertBefore(tab, dropIndicator)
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
    if (activeDrag?.doc === doc) activeDrag.cancel()
    tabs.get(doc)?.tab.remove()
    tabs.delete(doc)
    placeIndicator(false)
  })

  bar.onscroll = renderFades
  bar.onwheel = ({ deltaX, deltaY }) => bar.scrollBy({ left: deltaX || deltaY })
  if (typeof ResizeObserver === 'function') new ResizeObserver(renderFades).observe(bar)
  document.fonts?.ready?.then?.(() => placeIndicator(false))

  return { setTabMode, setDropHover, getDropInsertIndex }
}
