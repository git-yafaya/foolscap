// 本模块提供通用界面部件：图标、滑动选中背景、下拉菜单、确认框和提示条。

const ICONS = {
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  folder: '<path d="M2 12V4.2c0-.4.3-.7.7-.7h3.4l1.5 1.7h5.7c.4 0 .7.3.7.7V12c0 .4-.3.7-.7.7H2.7A.7.7 0 0 1 2 12Z"/>',
  menu: '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>',
  close: '<path d="m4 4 8 8M12 4l-8 8"/>',
  minimise: '<path d="M3.5 8h9"/>',
  maximise: '<rect x="3.75" y="3.75" width="8.5" height="8.5" rx="1"/>',
  up: '<path d="m4 10 4-4 4 4"/>',
  down: '<path d="m4 6 4 4 4-4"/>',
  copy: '<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.2"/><path d="M10.5 5.5V4.2c0-.7-.5-1.2-1.2-1.2H4.2C3.5 3 3 3.5 3 4.2v5.1c0 .7.5 1.2 1.2 1.2h1.3"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
}

export const icon = (name) => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`

/** 建元素的简写：el('button', { className: 'x' }, '文字')。 */
export function el(tag, props = {}, ...children) {
  const { aria = {}, ...rest } = props
  const node = Object.assign(document.createElement(tag), rest)
  for (const [key, value] of Object.entries(aria)) node.setAttribute(`aria-${key}`, value)
  node.append(...children)
  return node
}

/** 把容器里的选中背景移到目标下方；只有用户主动切换时才滑动。 */
export function moveIndicator(indicator, target, animate) {
  indicator.classList.toggle('sliding', animate)
  indicator.style.width = `${target.offsetWidth}px`
  indicator.style.transform = `translateX(${target.offsetLeft}px)`
}

/** 分段选择，用于少量并列选项。 */
export function segmented({ label, options, value, onChange }) {
  const indicator = el('span', { className: 'indicator' })
  const buttons = options.map((option) => el('button', { textContent: option.label, onclick: () => select(option, true) }))
  let current = value
  const select = (option, byUser) => {
    current = option.id
    options.forEach((item, i) => buttons[i].setAttribute('aria-pressed', item === option))
    moveIndicator(indicator, buttons[options.indexOf(option)], byUser)
    if (byUser) onChange(option.id)
  }
  const group = el('div', { className: 'segmented', role: 'group', aria: { label } }, indicator, ...buttons)
  /** 由程序改变选中项，不触发 onChange。 */
  group.setValue = (id) => {
    const option = options.find((item) => item.id === id)
    const button = buttons[options.indexOf(option)]
    // 已经就位时不重放，免得打断用户点击触发的滑动。
    if (button.ariaPressed !== 'true' || indicator.offsetWidth !== button.offsetWidth) select(option, false)
  }
  // 放进页面后才量得到宽度。
  requestAnimationFrame(() => group.setValue(current))
  return group
}

const COPIED_DURATION = 1500

/** 复制按钮；copy(text) 成功时返回 true，按钮短暂变成对勾。 */
export function copyButton(getText, copy) {
  const button = el('button', { className: 'icon-button copy-button' })
  const show = (name, label) => {
    button.innerHTML = icon(name)
    button.title = label
    button.setAttribute('aria-label', label)
  }
  let timer
  button.onclick = async () => {
    const text = getText()
    // 没有内容时不动剪贴板，免得冲掉用户原来复制的东西。
    if (!text || !(await copy(text))) return
    show('check', '已复制')
    clearTimeout(timer)
    timer = setTimeout(show, COPIED_DURATION, 'copy', '复制代码')
  }
  show('copy', '复制代码')
  return button
}

let openedMenu = null

export function closeMenu() {
  openedMenu?.close()
}

/**
 * 在按钮旁打开菜单，再点一次收起。
 * items 可以是 { label, hint, checked, disabled, run }、{ heading }、'separator' 或现成元素。
 */
export function openMenu(anchor, items, { filter } = {}) {
  const reopening = openedMenu?.anchor === anchor
  closeMenu()
  if (reopening) return

  const previousFocus = document.activeElement
  const list = el('div', { className: 'menu-list' })
  const menu = el('div', { className: 'menu', tabIndex: -1, role: 'menu', aria: { labelledby: anchor.id } })
  const empty = el('p', { className: 'menu-empty', textContent: '没有匹配的语言', hidden: true })

  const close = () => {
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
    const rows = [...list.querySelectorAll('button:not(:disabled)')].filter((row) => !row.hidden)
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
  placeMenu(menu, anchor)
  anchor.setAttribute('aria-expanded', 'true')
  document.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('resize', close)
  openedMenu = { anchor, close }
  ;(menu.querySelector('input') ?? menu).focus()
  menu.querySelector('[aria-checked=true]')?.scrollIntoView({ block: 'nearest' })
}

const MENU_MAX_HEIGHT = 440

/** 默认在按钮下方右对齐展开；下方放不下（状态栏）时改为向上。 */
function placeMenu(menu, anchor) {
  const gap = 6
  const rect = anchor.getBoundingClientRect()
  const right = Math.max(gap, Math.min(innerWidth - rect.right, innerWidth - menu.offsetWidth - gap))
  const below = innerHeight - rect.bottom
  const upward = below < Math.min(MENU_MAX_HEIGHT, menu.offsetHeight) + gap && rect.top > below
  menu.style.right = `${right}px`
  menu.style[upward ? 'bottom' : 'top'] = `${upward ? innerHeight - rect.top + gap : rect.bottom + gap}px`
  menu.style.maxHeight = `${Math.min(MENU_MAX_HEIGHT, (upward ? rect.top : below) - gap * 2)}px`
}

/** 居中确认框，返回被点按钮的 id；按 Esc 或点外面返回 'cancel'。 */
export function confirmDialog({ title, message, actions }) {
  closeMenu()
  return new Promise((resolve) => {
    const dialog = el('dialog', { aria: { labelledby: 'dialog-title' } })
    const buttons = actions.map(({ id, label, kind = '' }) =>
      el('button', { className: `button ${kind}`, textContent: label, onclick: () => dialog.close(id) }),
    )
    const body = el('div', { className: 'dialog-body' })
    body.append(el('h2', { id: 'dialog-title', textContent: title }), el('p', { textContent: message }))
    body.append(el('div', { className: 'dialog-actions' }, ...buttons))
    dialog.append(body)
    dialog.onclick = ({ target }) => target === dialog && dialog.close('cancel')
    dialog.onclose = () => {
      dialog.remove()
      resolve(dialog.returnValue || 'cancel')
    }
    document.body.append(dialog)
    dialog.showModal()
    buttons.at(-1).focus()
  })
}

const TOAST_DURATION = 6000

/** 底部提示条，同一时间只显示一条。 */
export function toast(message) {
  document.querySelector('.toast')?.remove()
  const node = el('div', { className: 'toast', role: 'alert', textContent: message })
  document.body.append(node)
  setTimeout(() => node.remove(), TOAST_DURATION)
}
