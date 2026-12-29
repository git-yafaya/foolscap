// 本模块提供会滑动的选中背景，以及用它做的分段选择。
import { el } from './dom.js'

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
    if (!option) return
    const button = buttons[options.indexOf(option)]
    if (!button) return
    // 已经就位时不重放，免得打断用户点击触发的滑动。
    if (button.ariaPressed !== 'true' || indicator.offsetWidth !== button.offsetWidth) select(option, false)
  }
  // 放进页面后才量得到宽度。
  requestAnimationFrame(() => group.setValue(current))
  return group
}
