// 本模块负责全局快捷键格式化与动态分发，实时响应用户自定义键位覆盖。
import {
  eventToCanonicalShortcut,
  formatShortcut,
  normalizeLegacyKey,
  resolveCommandKeys,
} from '../core/keybindings.js'
import { closeMenu } from '../ui/menu.js'

// 允许按住按键连续触发的命令；保存/新建/关闭等一次性命令忽略 repeat，防止连发冲突。
const REPEATABLE_COMMANDS = new Set(['zoomIn', 'zoomOut', 'nextTab', 'previousTab', 'selectNextOccurrence'])

/** 把命令当前生效的第一个快捷键写成可读文字（如 Ctrl+Shift+S / Alt+Z / F2）；未绑定时返回空串。 */
export function shortcutText(command, id = command?.id, overrides = null) {
  if (!command) return ''
  const resolved =
    id && overrides
      ? resolveCommandKeys(id, command, overrides)
      : (command.keys ?? []).map(normalizeLegacyKey).filter(Boolean)
  return resolved.length ? formatShortcut(resolved[0]) : ''
}

/** 监听窗口按键并按最新偏好 keybindings 动态分派命令，支持 Ctrl/Alt 组合与 F1–F12 功能键。 */
export function bindShortcuts(commands, preferences = null) {
  window.addEventListener(
    'keydown',
    (event) => {
      // 快捷键设置框打开时放行按键，避免全局捕获拦截录制框对 Ctrl+S / Ctrl+R 等组合键的监听。
      if (document.querySelector('dialog.shortcuts-dialog[open]')) return
      const pressed = eventToCanonicalShortcut(event)
      if (!pressed) return

      const overrides = preferences?.get?.('keybindings') ?? {}
      let matchedId = ''
      let matched = null
      for (const [id, command] of Object.entries(commands)) {
        if (!command) continue
        if (resolveCommandKeys(id, command, overrides).includes(pressed)) {
          matchedId = id
          matched = command
          break
        }
      }
      if (!matched) return

      event.preventDefault()
      event.stopPropagation()
      if (event.repeat && !REPEATABLE_COMMANDS.has(matchedId)) return
      if (document.querySelector('dialog[open]') || matched.disabled?.()) return
      closeMenu()
      matched.run()
    },
    true,
  )
}
