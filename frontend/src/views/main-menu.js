// 本模块负责右上角的主菜单，内容取自命令表和偏好。
import { PALETTES, sanitizeCustomColors } from '../core/themes.js'
import { byId, el } from '../ui/dom.js'
import { closeMenu, openMenu } from '../ui/menu.js'
import { segmented } from '../ui/segmented.js'
import { select } from '../ui/select.js'
import { openPaletteDialog } from './palette.js'
import { shortcutText } from './shortcuts.js'

const LAYOUT = [
  ['new', 'open', 'save', 'saveAs'],
  ['find', 'replace'],
  ['reading', 'wrap', 'lineNumbers'],
]

const THEMES = [{ id: 'system', label: '跟随系统' }, { id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }]
const MAIN_MENU_MAX_HEIGHT = 540

const row = (label, control) => el('div', { className: 'menu-row' }, el('span', { textContent: label }), control)

/** 创建随当前深浅外观切换的预设色点。 */
function presetSwatch(palette) {
  const swatch = el('span', { className: 'palette-swatch', aria: { hidden: 'true' } })
  swatch.dataset.adaptive = ''
  swatch.style.setProperty('--swatch-paper', `light-dark(${palette.light.paper}, ${palette.dark.paper})`)
  swatch.style.setProperty('--swatch-accent', `light-dark(${palette.light.accent}, ${palette.dark.accent})`)
  return swatch
}

/** 创建固定配色的自定义色点。 */
function customSwatch(colors) {
  const swatch = el('span', { className: 'palette-swatch', aria: { hidden: 'true' } })
  swatch.style.setProperty('--swatch-paper', colors.paper)
  swatch.style.setProperty('--swatch-accent', colors.accent)
  return swatch
}

export function createMainMenu({ commands, preferences, onCheckUpdate, onShowReleaseNotes }) {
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

  function paletteSelect() {
    const current = preferences.get('palette') || 'foolscap'
    const custom = sanitizeCustomColors(preferences.get('customColors'))
    return select({
      label: '主题',
      value: current,
      options: [
        ...PALETTES.map((palette) => ({
          id: palette.id,
          label: palette.label,
          leading: () => presetSwatch(palette),
        })),
        'separator',
        {
          id: 'custom',
          label: '自定义…',
          triggerLabel: '自定义',
          leading: () => customSwatch(custom),
          onSelect: () => {
            closeMenu()
            openPaletteDialog({ preferences })
          },
        },
      ],
      onChange: (palette) => preferences.set('palette', palette),
    })
  }

  byId('menu').onclick = ({ currentTarget }) => {
    const items = [
      ...LAYOUT.flatMap((group) => [...group.map(itemOf), 'separator']),
      row('字号', fontStepper()),
      row('外观', segmented({
        label: '外观',
        value: preferences.get('theme'),
        options: THEMES,
        onChange: (theme) => preferences.set('theme', theme),
      })),
      row('主题', paletteSelect()),
    ]
    const footer = []
    if (onShowReleaseNotes) footer.push({ label: '更新内容…', run: onShowReleaseNotes })
    if (onCheckUpdate) {
      footer.push(
        { label: '检查更新…', run: onCheckUpdate },
        {
          label: '自动检查更新',
          checked: preferences.get('autoCheckUpdates'),
          run: () => preferences.toggle('autoCheckUpdates'),
        },
      )
    }
    if (footer.length) items.push('separator', ...footer)
    openMenu(currentTarget, items, { maxHeight: MAIN_MENU_MAX_HEIGHT })
  }
}
