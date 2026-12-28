// 本模块提供复制按钮。
import { el, icon } from './dom.js'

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
