// 本模块提供下拉菜单，同一时间只打开一个。
import { el, icon } from './dom.js'

let openedMenu = null

export function closeMenu() {
  openedMenu?.close()
}

/**
 * 在按钮旁打开菜单，再点一次收起。
 * items 可以是 { label, hint, checked, disabled, run }、{ heading }、'separator' 或现成元素。
 */
export function openMenu(anchor, items, { filter, maxHeight = MENU_MAX_HEIGHT } = {}) {
  const reopening = openedMenu?.anchor === anchor
  closeMenu()
  if (reopening) return

  const previousFocus = document.activeElement
  const list = el('div', { className: 'menu-list' })
  const menu = el('div', { className: 'menu', tabIndex: -1, role: 'menu', aria: { labelledby: anchor.id } })
  const empty = el('p', { className: 'menu-empty', textContent: '没有匹配的语言', hidden: true })

  const close = () => {
    // 通知嵌套弹层（如自绘下拉框）同步收起并解绑全局监听。
    menu.dispatchEvent?.(new Event('menuclose'))
    menu.remove()
    anchor.setAttribute('aria-expanded', 'false')
    document.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('resize', close)
    openedMenu = null
    previousFocus?.focus()
  }
  const onPointerDown = ({ target }) => {
    if (!menu.contains(target) && !anchor.contains(target)) close()
  }

  for (const item of items) {
    if (item === 'separator') list.append(el('hr'))
    else if (item instanceof Element) list.append(item)
    else if (item.heading) list.append(el('p', { className: 'menu-heading', textContent: item.heading }))
    else {
      const role = item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'
      const button = el('button', { className: 'menu-item', role, disabled: Boolean(item.disabled) })
      button.innerHTML = item.checked ? icon('check') : ''
      button.append(el('span', { textContent: item.label }))
      if (item.hint) button.append(el('kbd', { textContent: item.hint }))
      if (item.checked !== undefined) button.setAttribute('aria-checked', item.checked)
      button.onclick = () => {
        close()
        item.run()
      }
      list.append(button)
    }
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
  placeMenu(menu, anchor, maxHeight)
  anchor.setAttribute('aria-expanded', 'true')
  document.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('resize', close)
  openedMenu = { anchor, close }
  ;(menu.querySelector('input') ?? menu).focus()
  menu.querySelector('[aria-checked=true]')?.scrollIntoView({ block: 'nearest' })
}

const MENU_MAX_HEIGHT = 440

/** 默认在按钮下方右对齐展开；下方放不下（状态栏）时改为向上。 */
function placeMenu(menu, anchor, maxHeight = MENU_MAX_HEIGHT) {
  const gap = 6
  const rect = anchor.getBoundingClientRect()
  const right = Math.max(gap, Math.min(innerWidth - rect.right, innerWidth - menu.offsetWidth - gap))
  const below = innerHeight - rect.bottom
  const upward = below < Math.min(maxHeight, menu.offsetHeight) + gap && rect.top > below
  menu.style.right = `${right}px`
  menu.style[upward ? 'bottom' : 'top'] = `${upward ? innerHeight - rect.top + gap : rect.bottom + gap}px`
  menu.style.maxHeight = `${Math.min(maxHeight, (upward ? rect.top : below) - gap * 2)}px`
}
