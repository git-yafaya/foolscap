// 本模块负责整个窗口的事：主题与字号、窗口按钮、拖入文件和退出前的保护。
import { byId, icon } from '../ui/dom.js'

export function applyAppearance({ theme, fontSize }) {
  document.documentElement.dataset.theme = theme
  document.documentElement.style.setProperty('--font-size', `${fontSize}px`)
}

export function renderIcons() {
  for (const button of document.querySelectorAll('[data-icon]')) button.innerHTML = icon(button.dataset.icon)
}

export function bindWindowControls(controls) {
  const bar = byId('window-controls')
  bar.hidden = !controls.visible
  bar.onclick = ({ target }) => controls[target.closest('button')?.dataset.action]?.()
}

export function bindFileDrop(onDrop) {
  window.addEventListener('dragover', (event) => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault()
  }, true)
  window.addEventListener('drop', (event) => {
    if (!event.dataTransfer.files.length) return
    // 抢在编辑区之前处理，否则文件内容会被插进正文。
    event.preventDefault()
    event.stopPropagation()
    onDrop(event.dataTransfer.files)
  }, true)
}

/** 退出前存一次草稿；草稿存不下时拦住，让用户有机会保存。 */
export function protectOnExit(drafts) {
  window.addEventListener('pagehide', drafts.flush)
  window.addEventListener('beforeunload', (event) => {
    drafts.flush()
    if (drafts.atRisk) event.preventDefault()
  })
}
