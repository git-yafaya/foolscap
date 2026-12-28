// 本模块提供底部提示条，以及统一的出错提示。
import { el } from './dom.js'

const TOAST_DURATION = 6000

/** 底部提示条，同一时间只显示一条。 */
export function toast(message) {
  document.querySelector('.toast')?.remove()
  const node = el('div', { className: 'toast', role: 'alert', textContent: message })
  document.body.append(node)
  setTimeout(() => node.remove(), TOAST_DURATION)
}

export function reportError(error) {
  console.error(error)
  toast(error.message)
}

/** 包装界面触发的操作：出错时统一提示，不让失败悄悄过去。 */
export const guard = (action) => async (...args) => {
  try {
    return await action(...args)
  } catch (error) {
    reportError(error)
  }
}
