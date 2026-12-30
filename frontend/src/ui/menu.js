// 本模块提供下拉菜单，同一时间只打开一个。
import { el, icon } from './dom.js'

let openedMenu = null

export function closeMenu() {
  openedMenu?.close()
}

/** 创建标准菜单项（支持勾选状态与快捷键提示）；默认点击后关闭主菜单并执行命令。 */
export function createMenuItem(item, { onSelect = closeMenu } = {}) {
  const role = item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'
  const button = el('button', { type: 'button', className: 'menu-item', role, disabled: Boolean(item.disabled) })
  button.innerHTML = item.checked ? icon('check') : ''
  button.append(el('span', { textContent: item.label }))
  if (item.hint) button.append(el('kbd', { textContent: item.hint }))
  if (item.checked !== undefined) button.setAttribute('aria-checked', String(Boolean(item.checked)))
  button.onclick = () => {
    if (button.disabled) return
    onSelect?.(button)
    item.run?.()
  }
  return button
}

/**
 * 在按钮旁打开菜单，再点一次收起。
 * items 可以是 { label, hint, checked, disabled, run }、{ heading }、'separator' 或现成元素。
 */
export function openMenu(anchor, items, { filter, maxHeight = MENU_MAX_HEIGHT, point } = {}) {
  const reopening = !point && openedMenu?.anchor === anchor
  closeMenu()
  if (reopening) return

  const previousFocus = document.activeElement
  const list = el('div', { className: 'menu-list' })
  const menu = el('div', {
    className: 'menu',
    tabIndex: -1,
    role: 'menu',
    ...(anchor?.id ? { aria: { labelledby: anchor.id } } : {}),
  })
  const empty = el('p', { className: 'menu-empty', textContent: '没有匹配的语言', hidden: true })

  let submenuCloseTimer = null
  const cancelSubmenuClose = () => {
    if (!submenuCloseTimer) return
    clearTimeout(submenuCloseTimer)
    submenuCloseTimer = null
  }
  const scheduleSubmenuClose = () => {
    if (submenuCloseTimer) return
    submenuCloseTimer = setTimeout(() => {
      submenuCloseTimer = null
      for (const sub of list.querySelectorAll('.menu-submenu')) sub.close?.()
    }, SUBMENU_CLOSE_DELAY)
    submenuCloseTimer?.unref?.()
  }

  const close = () => {
    cancelSubmenuClose()
    for (const sub of list.querySelectorAll('.menu-submenu')) sub.close?.()
    // 通知嵌套弹层（如自绘下拉框与二级子菜单）同步收起并解绑全局监听。
    menu.dispatchEvent?.(new Event('menuclose'))
    menu.removeEventListener('submenukeep', cancelSubmenuClose)
    menu.remove()
    if (!point) anchor?.setAttribute?.('aria-expanded', 'false')
    document.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('resize', close)
    openedMenu = null
    previousFocus?.focus?.()
  }
  const onPointerDown = ({ target }) => {
    if (!menu.contains(target) && (point || !anchor?.contains?.(target))) close()
  }

  menu.addEventListener('submenukeep', cancelSubmenuClose)
  list.addEventListener('pointerover', (event) => {
    if (event?.pointerType === 'touch') return
    const target = event?.target
    if (!target) return
    if (target.closest?.('.menu-submenu')) {
      cancelSubmenuClose()
      return
    }
    if (!target.closest?.('.menu-item')) return
    const hasOpenSubmenu = [...list.querySelectorAll('.menu-submenu')].some((sub) => sub.isOpen?.())
    if (hasOpenSubmenu) scheduleSubmenuClose()
  })

  for (const item of items) {
    if (item === 'separator') list.append(el('hr'))
    else if (item instanceof Element) list.append(item)
    else if (item.heading) list.append(el('p', { className: 'menu-heading', textContent: item.heading }))
    else list.append(createMenuItem(item, { onSelect: close }))
  }

  if (filter) {
    const search = el('input', { className: 'menu-filter', placeholder: filter, spellcheck: false, aria: { label: filter } })
    search.oninput = () => {
      const query = search.value.trim().toLowerCase()
      const rows = [...list.querySelectorAll('.menu-item')]
      for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(query)
      empty.hidden = rows.some((row) => !row.hidden)
      list.scrollTop = 0
    }
    menu.append(search)
  }
  menu.append(list, empty)

  menu.onkeydown = (event) => {
    const rows = [...list.querySelectorAll('button:not(:disabled)')].filter(
      (row) => !row.hidden && !row.closest?.('[hidden]'),
    )
    const index = rows.indexOf(document.activeElement)
    if (event.key === 'Escape') close()
    else if (event.key === 'ArrowDown') rows[(index + 1) % rows.length]?.focus()
    else if (event.key === 'ArrowUp') rows.at(index <= 0 ? -1 : index - 1)?.focus()
    else if (event.key === 'Enter' && event.target.tagName === 'INPUT') rows[0]?.click()
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  document.body.append(menu)
  if (point) placeMenuAtPoint(menu, point, maxHeight)
  else placeMenu(menu, anchor, maxHeight)
  if (!point) anchor?.setAttribute?.('aria-expanded', 'true')
  document.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('resize', close)
  openedMenu = { anchor, close }
  ;(menu.querySelector('input') ?? menu).focus()
  menu.querySelector('[aria-checked=true]')?.scrollIntoView({ block: 'nearest' })
}

const MENU_MAX_HEIGHT = 440
const SUBMENU_GAP = 6
const SUBMENU_MARGIN = 6
const SUBMENU_MIN_HEIGHT = 120
const SUBMENU_HOVER_DELAY = 120
const SUBMENU_CLOSE_DELAY = 140
const SUBMENU_HOVER_CLICK_GUARD = 250
let nextSubmenuId = 0

/** 在鼠标右键坐标处展开上下文菜单，并按视口边界自动翻转与裁切高度。 */
function placeMenuAtPoint(menu, { x, y }, maxHeight = MENU_MAX_HEIGHT) {
  const gap = 6
  const vw = window.innerWidth || document.documentElement?.clientWidth || 0
  const vh = window.innerHeight || document.documentElement?.clientHeight || 0
  const width = menu.offsetWidth || 200
  const height = menu.offsetHeight || 120
  const left = Math.max(gap, Math.min(x + width + gap > vw ? x - width : x, vw - width - gap))
  const fitsBelow = y + height + gap <= vh
  const upward = !fitsBelow && y > vh - y
  menu.style.left = `${left}px`
  menu.style.right = 'auto'
  if (upward) {
    menu.style.bottom = `${Math.max(gap, vh - y)}px`
    menu.style.top = 'auto'
    menu.style.maxHeight = `${Math.min(maxHeight, Math.max(80, y - gap * 2))}px`
  } else {
    const top = Math.max(gap, Math.min(y, vh - gap))
    menu.style.top = `${top}px`
    menu.style.bottom = 'auto'
    menu.style.maxHeight = `${Math.min(maxHeight, Math.max(80, vh - top - gap))}px`
  }
}

/** 按按钮所在半区水平对齐展开（左半区左对齐、右半区右对齐）；下方放不下（状态栏）时改为向上。 */
function placeMenu(menu, anchor, maxHeight = MENU_MAX_HEIGHT) {
  const gap = 6
  const rect = anchor.getBoundingClientRect()
  const alignLeft = rect.left + rect.width / 2 <= innerWidth / 2
  if (alignLeft) {
    const left = Math.max(gap, Math.min(rect.left, innerWidth - menu.offsetWidth - gap))
    menu.style.left = `${left}px`
    menu.style.right = 'auto'
  } else {
    const right = Math.max(gap, Math.min(innerWidth - rect.right, innerWidth - menu.offsetWidth - gap))
    menu.style.right = `${right}px`
    menu.style.left = 'auto'
  }
  const below = innerHeight - rect.bottom
  const upward = below < Math.min(maxHeight, menu.offsetHeight) + gap && rect.top > below
  menu.style[upward ? 'bottom' : 'top'] = `${upward ? innerHeight - rect.top + gap : rect.bottom + gap}px`
  menu.style.maxHeight = `${Math.min(maxHeight, (upward ? rect.top : below) - gap * 2)}px`
}

/** 定位二级浮层面板：优先顺着箭头在主菜单右侧展开，右侧空间不足时翻到左侧并按视口高度限制最大高度。 */
function placeSubmenu(panel, trigger, hostMenu) {
  const anchorRect = (hostMenu ?? trigger).getBoundingClientRect()
  const trigRect = trigger.getBoundingClientRect()
  const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0
  const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0
  const maxHeight = viewportHeight > 0 ? Math.max(SUBMENU_MIN_HEIGHT, viewportHeight - SUBMENU_MARGIN * 2) : 0
  panel.style.maxHeight = maxHeight > 0 ? `${maxHeight}px` : ''

  const panelWidth = panel.offsetWidth || 260
  const rawHeight = panel.offsetHeight || 120
  const panelHeight = maxHeight > 0 ? Math.min(rawHeight, maxHeight) : rawHeight

  const rightSpace = viewportWidth - anchorRect.right - SUBMENU_GAP - SUBMENU_MARGIN
  const leftSpace = anchorRect.left - SUBMENU_GAP - SUBMENU_MARGIN
  const placeRight = rightSpace >= panelWidth || rightSpace >= leftSpace

  const left = placeRight
    ? Math.min(Math.max(SUBMENU_MARGIN, viewportWidth - panelWidth - SUBMENU_MARGIN), anchorRect.right + SUBMENU_GAP)
    : Math.max(SUBMENU_MARGIN, anchorRect.left - panelWidth - SUBMENU_GAP)
  const maxTop = Math.max(SUBMENU_MARGIN, viewportHeight - panelHeight - SUBMENU_MARGIN)
  const top = Math.max(SUBMENU_MARGIN, Math.min(trigRect.top - 5, maxTop))

  panel.style.left = `${left}px`
  panel.style.right = ''
  panel.style.top = `${top}px`
  panel.style.bottom = ''
  panel.dataset.side = placeRight ? 'right' : 'left'
}

/** 创建挂在菜单项旁的二级浮层面板（如“最近打开”“红笔”“显示”“设置”），与主菜单共享关闭与键盘边界。 */
export function submenu({ label, content, onOpen, panelClass = '' }) {
  const panelId = `submenu-panel-${++nextSubmenuId}`
  let isOpen = false
  let hostMenu = null
  let hoverTimer = null
  let openedByHoverAt = 0

  const clearHoverTimer = () => {
    if (!hoverTimer) return
    clearTimeout(hoverTimer)
    hoverTimer = null
  }

  const arrow = el('span', { className: 'menu-submenu-arrow', aria: { hidden: 'true' } })
  arrow.innerHTML = icon('chevronRight')
  const trigger = el(
    'button',
    {
      type: 'button',
      className: 'menu-item menu-submenu-trigger',
      role: 'menuitem',
      aria: { haspopup: 'menu', expanded: 'false', controls: panelId },
    },
    el('span', { textContent: label }),
    arrow,
  )

  const panel = el(
    'div',
    { id: panelId, className: panelClass ? `submenu-panel ${panelClass}` : 'submenu-panel', role: 'menu', hidden: true, aria: { label } },
    ...content,
  )
  const supportsPopover = typeof panel.showPopover === 'function'
  if (supportsPopover) panel.setAttribute('popover', 'manual')

  const root = el('div', { className: 'menu-submenu' }, trigger, panel)

  const showTopLayer = () => {
    if (!supportsPopover) return
    try {
      if (!panel.matches?.(':popover-open')) panel.showPopover()
    } catch {}
  }

  const hideTopLayer = () => {
    if (!supportsPopover) return
    try {
      if (panel.matches?.(':popover-open')) panel.hidePopover()
    } catch {}
  }

  const panelButtons = () =>
    [...panel.querySelectorAll('button:not(:disabled)')].filter((btn) => !btn.hidden && !btn.closest?.('[hidden]'))

  const onOutsidePointerDown = ({ target }) => {
    if (!root.contains(target) && !panel.contains(target)) close({ restoreFocus: false })
  }

  const onScroll = ({ target }) => {
    // 仅在宿主主菜单自身滚动（触发项位置变化）时收起二级面板，忽略编辑区/阅读区背景滚动与面板内部滚动。
    if (
      hostMenu &&
      (target === hostMenu || hostMenu.contains(target)) &&
      target !== panel &&
      !panel.contains(target)
    ) {
      close({ restoreFocus: false })
    }
  }

  const onResize = () => close({ restoreFocus: false })
  const onHostClose = () => close({ restoreFocus: false })
  const onHostFocusIn = ({ target }) => {
    if (!root.contains(target) && !panel.contains(target)) close({ restoreFocus: false })
  }

  const cancelHostSubmenuClose = () => {
    const host = hostMenu ?? root.closest?.('.menu')
    host?.dispatchEvent?.(new Event('submenukeep'))
  }

  function close({ restoreFocus = false } = {}) {
    clearHoverTimer()
    openedByHoverAt = 0
    if (!isOpen) return
    isOpen = false
    // 通知面板内嵌套弹层（如主题下拉框）同步收起并清理监听。
    panel.dispatchEvent?.(new Event('menuclose'))
    hideTopLayer()
    panel.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    document.removeEventListener('pointerdown', onOutsidePointerDown, true)
    document.removeEventListener('scroll', onScroll, true)
    window.removeEventListener('resize', onResize)
    hostMenu?.removeEventListener('menuclose', onHostClose)
    hostMenu?.removeEventListener('focusin', onHostFocusIn)
    hostMenu = null
    if (restoreFocus) trigger.focus()
  }

  function open({ focusInside = false, byHover = false } = {}) {
    clearHoverTimer()
    if (isOpen) return
    hostMenu = root.closest?.('.menu') ?? null
    cancelHostSubmenuClose()
    // 展开当前二级浮层前，先收起同一主菜单下已展开的兄弟二级浮层，避免多个浮层重叠。
    if (hostMenu) {
      for (const sibling of hostMenu.querySelectorAll('.menu-submenu')) {
        if (sibling !== root) sibling.close?.()
      }
    }
    isOpen = true
    openedByHoverAt = byHover ? Date.now() : 0
    panel.hidden = false
    showTopLayer()
    placeSubmenu(panel, trigger, hostMenu)
    trigger.setAttribute('aria-expanded', 'true')
    onOpen?.()
    document.addEventListener('pointerdown', onOutsidePointerDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    hostMenu?.addEventListener('menuclose', onHostClose)
    hostMenu?.addEventListener('focusin', onHostFocusIn)
    if (focusInside) panelButtons()[0]?.focus()
  }

  trigger.onpointerenter = (event) => {
    if (event?.pointerType === 'touch') return
    cancelHostSubmenuClose()
    if (isOpen) return
    clearHoverTimer()
    hoverTimer = setTimeout(() => {
      hoverTimer = null
      const host = root.closest?.('.menu')
      if (!root.parentNode || !host?.parentNode) return
      open({ focusInside: false, byHover: true })
    }, SUBMENU_HOVER_DELAY)
    hoverTimer?.unref?.()
  }

  trigger.onpointerleave = clearHoverTimer

  panel.onpointerenter = (event) => {
    if (event?.pointerType === 'touch') return
    cancelHostSubmenuClose()
  }

  trigger.onclick = () => {
    clearHoverTimer()
    if (isOpen) {
      // 刚通过悬停展开后立即点击触发项时保持展开，避免用户打算点开子菜单却意外收起。
      if (openedByHoverAt && Date.now() - openedByHoverAt < SUBMENU_HOVER_CLICK_GUARD) {
        openedByHoverAt = 0
        return
      }
      close({ restoreFocus: true })
    } else {
      open({ focusInside: false })
    }
  }

  root.onkeydown = (event) => {
    if (!isOpen) {
      if (event.target === trigger && (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowRight')) {
        event.preventDefault()
        event.stopPropagation()
        open({ focusInside: true })
      }
      return
    }
    if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      event.preventDefault()
      event.stopPropagation()
      close({ restoreFocus: true })
      return
    }
    if (event.key === 'ArrowRight' && event.target === trigger) {
      event.preventDefault()
      event.stopPropagation()
      panelButtons()[0]?.focus()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      const buttons = panelButtons()
      if (!buttons.length) return
      const index = buttons.indexOf(document.activeElement)
      const next =
        event.key === 'Home'
          ? buttons[0]
          : event.key === 'End'
            ? buttons.at(-1)
            : event.key === 'ArrowDown'
              ? buttons[(index + 1) % buttons.length]
              : buttons.at(index <= 0 ? -1 : index - 1)
      next?.focus()
      event.preventDefault()
      event.stopPropagation()
    }
  }

  root.isOpen = () => isOpen
  root.close = () => close({ restoreFocus: false })
  return root
}
