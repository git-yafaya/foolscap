// 本模块负责整个窗口的事：主题与字号、窗口按钮、拖入文件和退出前的保护。
import { isDarkColor, sanitizeCustomColors } from '../core/themes.js'
import { byId, icon } from '../ui/dom.js'

const SEED_PROPERTIES = ['--paper', '--ink', '--accent']

/** 将外观偏好应用到根元素；切回预设时清除内联种子色，避免遮挡样式表主题。 */
export function applyAppearance({ theme, fontSize, palette = 'foolscap', customColors } = {}) {
  const root = document.documentElement
  root.dataset.theme = theme
  root.style.setProperty('--font-size', `${fontSize}px`)
  root.dataset.palette = palette
  if (palette === 'custom') {
    const colors = sanitizeCustomColors(customColors)
    root.style.setProperty('--paper', colors.paper)
    root.style.setProperty('--ink', colors.ink)
    root.style.setProperty('--accent', colors.accent)
    root.dataset.scheme = isDarkColor(colors.paper) ? 'dark' : 'light'
    return
  }
  for (const name of SEED_PROPERTIES) root.style.removeProperty(name)
  delete root.dataset.scheme
}

export function renderIcons() {
  for (const button of document.querySelectorAll('[data-icon]')) button.innerHTML = icon(button.dataset.icon)
}

export function bindWindowControls(controls) {
  const bar = byId('window-controls')
  bar.hidden = !controls.visible
  bar.onclick = ({ target }) => controls[target.closest('button')?.dataset.action]?.()
}

export function bindFileDrop({ platform, onDropFiles, onDropPaths }) {
  const native = Boolean(platform?.onNativeFileDrop?.(onDropPaths))
  window.addEventListener('dragover', (event) => {
    if (event.dataTransfer?.types?.includes('Files')) event.preventDefault()
  }, true)
  window.addEventListener('drop', (event) => {
    const files = event.dataTransfer?.files
    const isFileDrop = Boolean(files?.length || event.dataTransfer?.types?.includes?.('Files'))
    if (!isFileDrop) return
    // 抢在编辑区之前取消默认行为，避免文件内容被插进正文；桌面版放行冒泡交给 Wails 解析真实路径。
    event.preventDefault()
    if (native) return
    event.stopPropagation()
    if (files?.length) onDropFiles(files)
  }, true)
}

/** 退出前存一次草稿；草稿存不下时询问用户，确认后才真正关闭。 */
export function protectOnExit({ drafts, platform, confirm }) {
  let closing = false
  const handledByDesktop = Boolean(
    platform?.onBeforeClose?.(async () => {
      if (closing) return
      closing = true
      try {
        await drafts.flush()
        if (drafts.atRisk) {
          const choice = await confirm({
            title: '草稿未能自动保留',
            message: '退出后未保存的更改会丢失。',
            actions: [
              { id: 'cancel', label: '取消' },
              { id: 'quit', label: '不保存并退出', kind: 'danger' },
            ],
          })
          if (choice !== 'quit') return
        }
        await platform.confirmClose()
      } finally {
        closing = false
      }
    }),
  )
  if (handledByDesktop) return
  window.addEventListener('pagehide', drafts.flush)
  window.addEventListener('beforeunload', (event) => {
    drafts.flush()
    if (drafts.atRisk) event.preventDefault()
  })
}
