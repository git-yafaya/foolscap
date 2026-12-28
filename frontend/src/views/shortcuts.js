// 本模块负责快捷键：把按键对应到命令表里的命令。
import { closeMenu } from '../ui/menu.js'

/** 把第一个快捷键写成给人看的样子，如 shift+s 写成 Ctrl+Shift+S。 */
export function shortcutText({ keys }) {
  return keys && ['ctrl', ...keys[0].split('+')].map((key) => key[0].toUpperCase() + key.slice(1)).join('+')
}

export function bindShortcuts(commands) {
  const byKey = new Map(Object.values(commands).flatMap((command) => (command.keys ?? []).map((key) => [key, command])))

  window.addEventListener('keydown', (event) => {
    // 带 Alt 的组合留给输入法和 AltGr 键盘。
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return
    const command = byKey.get(`${event.shiftKey ? 'shift+' : ''}${event.key.toLowerCase()}`)
    if (!command) return
    event.preventDefault()
    event.stopPropagation()
    if (document.querySelector('dialog[open]') || command.disabled?.()) return
    closeMenu()
    command.run()
  }, true)
}
