// 本模块负责右上角的主菜单，内容取自命令表和偏好。
import { PALETTES, sanitizeCustomColors } from '../core/themes.js'
import { byId, el } from '../ui/dom.js'
import { closeMenu, openMenu } from '../ui/menu.js'
import { segmented } from '../ui/segmented.js'
import { openPaletteDialog } from './palette.js'
import { shortcutText } from './shortcuts.js'

const LAYOUT = [
  ['new', 'open', 'save', 'saveAs'],
  ['find', 'replace'],
  ['reading', 'wrap', 'lineNumbers'],
]

const THEMES = [{ id: 'system', label: '跟随系统' }, { id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }]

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

  function paletteSection() {
    const current = preferences.get('palette') || 'foolscap'
    const custom = sanitizeCustomColors(preferences.get('customColors'))
    const chips = []

    const markActive = (activeId) => {
      for (const { id, button } of chips) button.setAttribute('aria-checked', String(id === activeId))
    }

    for (const palette of PALETTES) {
      const button = el(
        'button',
        {
          type: 'button',
          className: 'palette-chip',
          role: 'menuitemradio',
          aria: { checked: String(current === palette.id) },
          onclick: () => {
            preferences.set('palette', palette.id)
            markActive(palette.id)
          },
        },
        presetSwatch(palette),
        el('span', { textContent: palette.label }),
      )
      chips.push({ id: palette.id, button })
    }

    const customButton = el(
      'button',
      {
        type: 'button',
        className: 'palette-chip',
        role: 'menuitemradio',
        aria: { checked: String(current === 'custom'), haspopup: 'dialog' },
        onclick: () => {
          closeMenu()
          openPaletteDialog({ preferences })
        },
      },
      customSwatch(custom),
      el('span', { textContent: '自定义…' }),
    )
    chips.push({ id: 'custom', button: customButton })

    const heading = el('span', { id: 'menu-palette-label', textContent: '主题' })
    const grid = el(
      'div',
      { className: 'palette-grid', role: 'group', aria: { labelledby: 'menu-palette-label' } },
      ...chips.map(({ button }) => button),
    )
    return el('div', { className: 'menu-palette' }, heading, grid)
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
      paletteSection(),
    ])
  }
}
