// 本模块负责整个窗口的事：主题与字号、窗口按钮、拖入文件和退出前的保护。
import { buildFontStack } from '../core/fonts.js'
import { isDarkColor, sanitizeCustomColors } from '../core/themes.js'
import { byId, icon } from '../ui/dom.js'

const SEED_PROPERTIES = ['--paper', '--ink', '--accent']
const TITLEBAR_INTERACTIVE = 'button, .tab, #mode, input, a'

const isTitlebarEmpty = (event) => event.button === 0 && !event.target?.closest?.(TITLEBAR_INTERACTIVE)

/** 将外观偏好应用到根元素；切回预设时清除内联种子色，避免遮挡样式表主题。 */
export function applyAppearance({ theme, fontSize, palette = 'foolscap', customColors, font } = {}) {
  const root = document.documentElement
  root.dataset.theme = theme
  root.style.setProperty('--font-size', `${fontSize}px`)
  root.style.setProperty('--font-text', buildFontStack(font))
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

/** 绑定桌面窗口控制按钮、置顶按钮及标题栏双击全屏/三击贴边半屏手势。 */
export function bindWindowControls(controls, { onError } = {}) {
  const visible = Boolean(controls.visible)
  const bar = byId('window-controls')
  if (bar) {
    bar.hidden = !visible
    bar.onclick = ({ target }) => controls[target.closest('button')?.dataset.action]?.()
  }

  const pin = byId('pin')
  let pinned = false
  let toggling = false
  const syncPin = () => {
    if (!pin) return
    pin.setAttribute('aria-pressed', String(pinned))
    pin.title = pinned ? '取消置顶' : '窗口置顶'
  }
  async function togglePin() {
    if (toggling) return pinned
    toggling = true
    try {
      const applied = await controls.setAlwaysOnTop?.(!pinned)
      pinned = typeof applied === 'boolean' ? applied : false
      syncPin()
      return pinned
    } finally {
      toggling = false
    }
  }
  if (pin) {
    pin.hidden = !visible
    syncPin()
    pin.onclick = () => {
      Promise.resolve(togglePin()).catch((error) => onError?.(error))
    }
  }

  const titlebar = document.querySelector?.('.titlebar')
  if (visible && titlebar) {
    titlebar.addEventListener('mousedown', (event) => {
      if (!isTitlebarEmpty(event) || event.detail !== 1) return
      // 双击前记录窗口离哪侧屏幕边更近，便于紧接着三击时贴边半屏。
      Promise.resolve(controls.rememberWindowSide?.()).catch(() => {})
    })
    titlebar.addEventListener('click', (event) => {
      if (!isTitlebarEmpty(event)) return
      if (event.detail === 2) {
        ;(controls.toggleMaximise ?? controls.maximise)?.()
      } else if (event.detail === 3) {
        Promise.resolve(controls.snapNearestHalf?.()).catch((error) => onError?.(error))
      }
    })
  }

  return { enabled: visible, isPinned: () => pinned, toggle: togglePin }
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
