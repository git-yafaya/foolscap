// 本模块负责快捷键：把按键对应到命令表里的命令。
import { closeMenu } from '../ui/menu.js'

/** 把第一个快捷键写成给人看的样子，如 shift+s 写成 Ctrl+Shift+S。 */
export function shortcutText({ keys }) {
  return keys && ['ctrl', ...keys[0].split('+')].map((key) => key[0].toUpperCase() + key.slice(1)).join('+')
}

export function bindShortcuts(commands) {
  const byKey = new Map(Object.values(commands).flatMap((command) => (command.keys ?? []).map((key) => [key, command])))

  window.addEventListener('keydown', (event) => {
    // 排除输入法组字与欧式 AltGr 键盘，仅放行明确登记了 alt+ 的命令（如 Ctrl+Alt+M）。
    if (!(event.ctrlKey || event.metaKey) || event.isComposing || event.getModifierState?.('AltGraph')) return
    const prefix = `${event.altKey ? 'alt+' : ''}${event.shiftKey ? 'shift+' : ''}`
    const command = byKey.get(`${prefix}${event.key.toLowerCase()}`)
    if (!command) return
    event.preventDefault()
    event.stopPropagation()
    if (document.querySelector('dialog[open]') || command.disabled?.()) return
    closeMenu()
    command.run()
  }, true)
}
