// 本模块负责右上角的主菜单，内容取自命令表和偏好。
import { shortcutText } from './shortcuts.js'
import { byId, el } from '../ui/dom.js'
import { openMenu } from '../ui/menu.js'
import { segmented } from '../ui/segmented.js'

const LAYOUT = [
  ['new', 'open', 'save', 'saveAs'],
  ['find', 'replace'],
  ['reading', 'wrap', 'lineNumbers'],
]

const THEMES = [{ id: 'system', label: '跟随系统' }, { id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }]

const row = (label, control) => el('div', { className: 'menu-row' }, el('span', { textContent: label }), control)

export function createMainMenu({ commands, preferences }) {
  const itemOf = (id) => {
    const command = commands[id]
    return {
      label: command.label,
      hint: shortcutText(command),
      checked: command.checked?.(),
      disabled: command.disabled?.(),
      run: command.run,
    }
  }

  function fontStepper() {
    const value = el('output', { textContent: preferences.get('fontSize') })
    const step = (text, { label, run }) =>
      el('button', {
        textContent: text,
        aria: { label },
        onclick: () => {
          run()
          value.textContent = preferences.get('fontSize')
        },
      })
    return el('div', { className: 'stepper' }, step('−', commands.zoomOut), value, step('+', commands.zoomIn))
  }

  byId('menu').onclick = ({ currentTarget }) => {
    openMenu(currentTarget, [
      ...LAYOUT.flatMap((group) => [...group.map(itemOf), 'separator']),
      row('字号', fontStepper()),
      row('外观', segmented({
        label: '外观',
        value: preferences.get('theme'),
        options: THEMES,
        onChange: (theme) => preferences.set('theme', theme),
      })),
    ])
  }
}
