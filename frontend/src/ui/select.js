// 本模块提供自绘下拉选择框，避免原生 select 的系统高亮与样式割裂。
import { el, icon } from './dom.js'

const POPUP_GAP = 4
const POPUP_MARGIN = 6
const POPUP_MIN_WIDTH = 140
const POPUP_MAX_HEIGHT = 320

let nextListboxId = 0

/** 定位下拉列表：默认在触发按钮下方右对齐，下方空间不足时自动向上翻转。 */
function placePopup(popup, trigger) {
  const rect = trigger.getBoundingClientRect()
  const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0
  const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0
  const minWidth = Math.max(Math.ceil(rect.width), POPUP_MIN_WIDTH)
  popup.style.minWidth = `${minWidth}px`

  const popupWidth = Math.max(popup.offsetWidth || 0, minWidth)
  const popupHeight = popup.offsetHeight || 0
  const below = Math.max(0, viewportHeight - rect.bottom - POPUP_GAP - POPUP_MARGIN)
  const above = Math.max(0, rect.top - POPUP_GAP - POPUP_MARGIN)
  const needed = Math.min(POPUP_MAX_HEIGHT, popupHeight || POPUP_MAX_HEIGHT)
  const upward = below < needed && above > below

  const desiredRight = Math.max(POPUP_MARGIN, viewportWidth - rect.right)
  const maxRight = Math.max(POPUP_MARGIN, viewportWidth - popupWidth - POPUP_MARGIN)
  const right = Math.min(desiredRight, maxRight)

  popup.style.left = ''
  popup.style.right = `${right}px`
  if (upward) {
    popup.style.top = ''
    popup.style.bottom = `${Math.max(POPUP_MARGIN, viewportHeight - rect.top + POPUP_GAP)}px`
  } else {
    popup.style.bottom = ''
    popup.style.top = `${Math.max(POPUP_MARGIN, rect.bottom + POPUP_GAP)}px`
  }
  const available = upward ? above : below
  popup.style.maxHeight = available > 0 ? `${Math.min(POPUP_MAX_HEIGHT, available)}px` : `${POPUP_MAX_HEIGHT}px`
  popup.dataset.placement = upward ? 'top' : 'bottom'
}

/**
 * 创建自绘下拉选择框，替代原生 <select>。
 * options 项为 { id, label, triggerLabel?, leading?, onSelect? } 或 'separator'。
 */
export function select({ label, options, value, onChange }) {
  const listboxId = `select-listbox-${++nextListboxId}`
  const choices = options.filter((item) => item !== 'separator')
  let current = value
  let isOpen = false
  let hostMenu = null

  const leadingSlot = el('span', { className: 'select-leading', aria: { hidden: 'true' } })
  const valueText = el('span', { className: 'select-value' })
  const chevron = el('span', { className: 'select-chevron', aria: { hidden: 'true' } })
  chevron.innerHTML = icon('chevron')

  const trigger = el(
    'button',
    {
      type: 'button',
      className: 'select-trigger',
      aria: {
        haspopup: 'listbox',
        expanded: 'false',
        controls: listboxId,
      },
    },
    leadingSlot,
    valueText,
    chevron,
  )

  const popup = el('div', {
    id: listboxId,
    className: 'select-popup',
    role: 'listbox',
    hidden: true,
    aria: { label },
  })
  // 支持 Popover API 时提升到顶层渲染，避免被外层菜单的 overflow 或层叠上下文裁切。
  const supportsPopover = typeof popup.showPopover === 'function'
  if (supportsPopover) popup.setAttribute('popover', 'manual')

  const optionEntries = []

  const syncTrigger = () => {
    const active = choices.find((item) => item.id === current) ?? choices[0]
    if (!active) return
    const displayLabel = active.triggerLabel ?? active.label
    valueText.textContent = displayLabel
    const node = active.leading?.()
    if (leadingSlot.replaceChildren) leadingSlot.replaceChildren(...(node ? [node] : []))
    else {
      leadingSlot.textContent = ''
      if (node) leadingSlot.append(node)
    }
    leadingSlot.hidden = !node
    trigger.setAttribute('aria-label', `${label}：${displayLabel}`)
  }

  const syncOptions = () => {
    for (const { option, button, check } of optionEntries) {
      const selected = option.id === current
      button.setAttribute('aria-selected', String(selected))
      check.innerHTML = selected ? icon('check') : ''
    }
  }

  const showTopLayer = () => {
    if (!supportsPopover) return
    try {
      if (!popup.matches?.(':popover-open')) popup.showPopover()
    } catch {}
  }

  const hideTopLayer = () => {
    if (!supportsPopover) return
    try {
      if (popup.matches?.(':popover-open')) popup.hidePopover()
    } catch {}
  }

  const onOutsidePointerDown = ({ target }) => {
    if (!root.contains(target) && !popup.contains(target)) close({ restoreFocus: false })
  }

  const onScroll = ({ target }) => {
    if (target !== popup && !popup.contains(target)) close({ restoreFocus: false })
  }

  const onResize = () => close({ restoreFocus: false })
  const onHostClose = () => close({ restoreFocus: false })

  function close({ restoreFocus = false } = {}) {
    if (!isOpen) return
    isOpen = false
    hideTopLayer()
    popup.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    document.removeEventListener('pointerdown', onOutsidePointerDown, true)
    document.removeEventListener('scroll', onScroll, true)
    window.removeEventListener('resize', onResize)
    hostMenu?.removeEventListener('menuclose', onHostClose)
    hostMenu = null
    if (restoreFocus) trigger.focus()
  }

  const focusOption = (index) => {
    if (!optionEntries.length) return
    const wrapped = ((index % optionEntries.length) + optionEntries.length) % optionEntries.length
    const target = optionEntries[wrapped].button
    target.focus()
    target.scrollIntoView?.({ block: 'nearest' })
  }

  const activeOptionIndex = () => {
    const idx = optionEntries.findIndex(({ option }) => option.id === current)
    return idx >= 0 ? idx : 0
  }

  function open({ focusList = true } = {}) {
    if (isOpen) return
    isOpen = true
    popup.hidden = false
    showTopLayer()
    placePopup(popup, trigger)
    trigger.setAttribute('aria-expanded', 'true')
    document.addEventListener('pointerdown', onOutsidePointerDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    hostMenu = root.closest?.('.submenu-panel') ?? root.closest?.('.menu') ?? null
    hostMenu?.addEventListener('menuclose', onHostClose)
    if (focusList) focusOption(activeOptionIndex())
  }

  function choose(option) {
    if (option.onSelect) {
      close({ restoreFocus: false })
      option.onSelect()
      return
    }
    current = option.id
    syncTrigger()
    syncOptions()
    onChange?.(option.id)
    close({ restoreFocus: true })
  }

  for (const item of options) {
    if (item === 'separator') {
      popup.append(el('hr', { aria: { hidden: 'true' } }))
      continue
    }
    const check = el('span', { className: 'select-check', aria: { hidden: 'true' } })
    const children = []
    const leadingNode = item.leading?.()
    if (leadingNode) children.push(leadingNode)
    children.push(el('span', { className: 'select-option-label', textContent: item.label }))
    if (item.hint) children.push(el('span', { className: 'select-option-hint', textContent: item.hint }))
    children.push(check)
    const button = el(
      'button',
      {
        type: 'button',
        className: 'select-option',
        role: 'option',
        aria: { selected: String(item.id === current) },
        onclick: () => choose(item),
      },
      ...children,
    )
    button.dataset.value = item.id
    optionEntries.push({ option: item, button, check })
    popup.append(button)
  }

  trigger.onclick = () => {
    if (isOpen) close({ restoreFocus: true })
    else open({ focusList: true })
  }

  const root = el('div', { className: 'select' }, trigger, popup)

  root.onkeydown = (event) => {
    if (!isOpen) {
      if (event.target === trigger && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault()
        event.stopPropagation()
        open({ focusList: true })
      }
      return
    }
    const buttons = optionEntries.map(({ button }) => button)
    const index = buttons.indexOf(document.activeElement)
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close({ restoreFocus: true })
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      focusOption(index < 0 ? activeOptionIndex() : index + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      focusOption(index < 0 ? activeOptionIndex() : index - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      event.stopPropagation()
      focusOption(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      focusOption(buttons.length - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      if (index >= 0) choose(optionEntries[index].option)
      else close({ restoreFocus: true })
    } else if (event.key === 'Tab') {
      close({ restoreFocus: false })
    }
  }

  /** 由程序同步当前选中项（可附带自定义触发器文案），不触发 onChange。 */
  root.setValue = (id, displayOverride) => {
    current = id
    syncTrigger()
    if (typeof displayOverride === 'string' && displayOverride) {
      valueText.textContent = displayOverride
      trigger.setAttribute('aria-label', `${label}：${displayOverride}`)
    }
    syncOptions()
  }

  root.close = () => close({ restoreFocus: false })

  syncTrigger()
  syncOptions()
  return root
}
