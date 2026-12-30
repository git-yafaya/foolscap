// 本模块负责标题栏主菜单的分组层级与二级浮层（最近打开、红笔、显示、设置），内容取自命令表和偏好。
import { DEFAULT_FONT_ID, MANAGED_FONTS, fontDisplayLabel, isDefaultFontPref, sanitizeFontPreference } from '../core/fonts.js'
import { splitFilePath } from '../core/paths.js'
import { PALETTES, sanitizeCustomColors } from '../core/themes.js'
import { confirmDialog } from '../ui/dialog.js'
import { byId, el, icon } from '../ui/dom.js'
import { closeMenu, createMenuItem, openMenu, submenu } from '../ui/menu.js'
import { segmented } from '../ui/segmented.js'
import { select } from '../ui/select.js'
import { guard } from '../ui/toast.js'
import { openFontDialog } from './font-dialog.js'
import { openPaletteDialog } from './palette.js'
import { openShortcutsDialog } from './shortcuts-dialog.js'
import { shortcutText } from './shortcuts.js'
import { applyFontPreference } from './window.js'

const THEMES = [{ id: 'system', label: '跟随系统' }, { id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }]
const TAB_MODES = [{ id: 'multi', label: '多标签' }, { id: 'single', label: '单标签' }]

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

/** 计算字体下拉框的当前选中键（默认、单一托管预设或自定义/中英混搭）。 */
function fontSelectValue(pref) {
  if (isDefaultFontPref(pref)) return DEFAULT_FONT_ID
  if (pref.cjk.source === 'managed' && (pref.latin.source === 'follow' || pref.latin.source === 'builtin')) {
    return pref.cjk.id
  }
  if (pref.latin.source === 'managed' && pref.cjk.source === 'builtin') {
    return pref.latin.id
  }
  return 'custom'
}

/** 刷新勾选菜单项的图标与 aria-checked 状态（用于子菜单再次打开时同步外部偏好变化）。 */
function syncCheckedItem(button, item) {
  if (!button || !item || item.checked === undefined) return
  const checked = Boolean(item.checked)
  button.innerHTML = checked ? icon('check') : ''
  button.append(el('span', { textContent: item.label }))
  if (item.hint) button.append(el('kbd', { textContent: item.hint }))
  button.setAttribute('aria-checked', String(checked))
}

export function createMainMenu({
  commands,
  preferences,
  fonts,
  confirm = confirmDialog,
  onOpenRecent,
  onClearRecent,
  onChangeTabMode,
  onOpenAbout,
}) {
  const itemOf = (id, keybindings) => {
    const command = commands[id]
    if (!command) return null
    return {
      label: command.label,
      hint: shortcutText(command, id, keybindings),
      checked: command.checked?.(),
      disabled: command.disabled?.(),
      run: command.run,
    }
  }

  /** 构建“最近打开”二级浮层：顶部放“恢复关闭的标签页”，下方列出最近文件并支持一键清空。 */
  function recentSubmenu(keybindings) {
    const recent = preferences.get('recentFiles') ?? []
    const content = []
    const reopenItem = itemOf('reopenClosed', keybindings)
    if (reopenItem) {
      content.push(createMenuItem(reopenItem), el('hr'))
    }
    if (!recent.length) {
      content.push(el('p', { className: 'menu-empty', textContent: '暂无最近打开的文件' }))
    } else {
      for (const filePath of recent) {
        const { name, dir } = splitFilePath(filePath)
        const item = el(
          'button',
          {
            type: 'button',
            className: 'menu-item',
            role: 'menuitem',
            title: filePath,
            onclick: () => {
              closeMenu()
              onOpenRecent?.(filePath)
            },
          },
          el('span', { className: 'recent-name', textContent: name }),
          ...(dir ? [el('span', { className: 'recent-dir', textContent: dir })] : []),
        )
        content.push(item)
      }
    }
    content.push(
      el('hr'),
      el('button', {
        type: 'button',
        className: 'menu-item',
        role: 'menuitem',
        textContent: '清空最近打开记录',
        disabled: !recent.length,
        onclick: () => {
          closeMenu()
          onClearRecent?.()
        },
      }),
    )
    return submenu({ label: '最近打开', content, panelClass: 'recent-panel' })
  }

  /** 构建“红笔”二级浮层，收纳划线、更改/备注与标注列表入口。 */
  function redPenSubmenu(keybindings) {
    const mark = itemOf('redPenMark', keybindings)
    const note = itemOf('redPenNote', keybindings)
    const list = itemOf('redPenList', keybindings)
    const content = []
    if (mark) content.push(createMenuItem(mark))
    if (note) content.push(createMenuItem(note))
    if (content.length && list) content.push(el('hr'))
    if (list) content.push(createMenuItem(list))
    return submenu({ label: '红笔', content, panelClass: 'action-panel' })
  }

  /** 构建“显示”面板内的实时开关行（自动换行 / 显示行号），点击即时生效且不收起浮层。 */
  function toggleRow(id, keybindings) {
    const command = commands[id]
    if (!command) return null
    const hint = shortcutText(command, id, keybindings)
    const button = el(
      'button',
      {
        type: 'button',
        className: 'menu-row menu-toggle-row',
        role: 'menuitemcheckbox',
        aria: { checked: String(Boolean(command.checked?.())) },
        onclick: () => {
          command.run()
          button.setAttribute('aria-checked', String(Boolean(command.checked?.())))
        },
      },
      el('span', { textContent: command.label }),
      ...(hint ? [el('kbd', { textContent: hint })] : []),
      el('span', { className: 'menu-switch', aria: { hidden: 'true' } }),
    )
    return {
      node: button,
      sync: () => button.setAttribute('aria-checked', String(Boolean(command.checked?.()))),
    }
  }

  function fontStepper() {
    const value = el('output', { textContent: preferences.get('fontSize') })
    const step = (text, { label, run }) =>
      el('button', {
        type: 'button',
        textContent: text,
        aria: { label },
        onclick: () => {
          run()
          value.textContent = preferences.get('fontSize')
        },
      })
    return {
      node: el('div', { className: 'stepper' }, step('−', commands.zoomOut), value, step('+', commands.zoomIn)),
      sync: () => { value.textContent = preferences.get('fontSize') },
    }
  }

  function fontSelect() {
    const pref = sanitizeFontPreference(preferences.get('font'))
    const activeValue = fontSelectValue(pref)
    let control
    const runSelectManaged = guard(async (id) => {
      const ok = await fonts?.selectManagedFont?.(id)
      if (!ok || !control) return
      const updated = sanitizeFontPreference(preferences.get('font'))
      control.setValue(fontSelectValue(updated), fontDisplayLabel(updated))
    })

    control = select({
      label: '字体',
      value: activeValue,
      options: [
        {
          id: DEFAULT_FONT_ID,
          label: '默认字体',
        },
        'separator',
        ...MANAGED_FONTS.map((font) => {
          const downloaded = Boolean(fonts?.isDownloaded?.(font.id))
          const option = {
            id: font.id,
            label: font.label,
            hint: downloaded ? '' : '需下载',
          }
          // 未下载的精选字体先收起菜单再弹下载确认框，避免浮层遮挡确认框。
          if (!downloaded) {
            option.onSelect = () => {
              closeMenu()
              void runSelectManaged(font.id)
            }
          }
          return option
        }),
        'separator',
        {
          id: 'custom',
          label: '自定义字体…',
          triggerLabel: activeValue === 'custom' ? fontDisplayLabel(pref) : '自定义字体',
          onSelect: () => {
            closeMenu()
            void openFontDialog({ preferences, fonts, onPreview: applyFontPreference })
          },
        },
      ],
      onChange: (id) => {
        if (id === DEFAULT_FONT_ID) {
          fonts?.selectDefault?.() ?? preferences.set('font', sanitizeFontPreference(null))
          return
        }
        void runSelectManaged(id)
      },
    })
    return control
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

  function displaySubmenu(keybindings) {
    const fontControl = fontSelect()
    const fontSize = fontStepper()
    const appearance = segmented({
      label: '外观',
      value: preferences.get('theme'),
      options: THEMES,
      onChange: (theme) => preferences.set('theme', theme),
    })
    const palette = paletteSelect()
    const tabMode = segmented({
      label: '标签页',
      value: preferences.get('tabMode') || 'multi',
      options: TAB_MODES,
      onChange: (mode) => (onChangeTabMode ? onChangeTabMode(mode) : preferences.set('tabMode', mode)),
    })
    const wrapToggle = toggleRow('wrap', keybindings)
    const lineNumbersToggle = toggleRow('lineNumbers', keybindings)
    const toggleNodes = [wrapToggle?.node, lineNumbersToggle?.node].filter(Boolean)

    return submenu({
      label: '显示',
      content: [
        row('字体', fontControl),
        row('字号', fontSize.node),
        row('外观', appearance),
        row('主题', palette),
        row('标签页', tabMode),
        ...(toggleNodes.length ? [el('hr'), ...toggleNodes] : []),
      ],
      onOpen: () => {
        const currentFont = sanitizeFontPreference(preferences.get('font'))
        fontControl.setValue(fontSelectValue(currentFont), fontDisplayLabel(currentFont))
        fontSize.sync()
        appearance.setValue(preferences.get('theme'))
        palette.setValue(preferences.get('palette') || 'foolscap')
        tabMode.setValue(preferences.get('tabMode') || 'multi')
        wrapToggle?.sync()
        lineNumbersToggle?.sync()
      },
    })
  }

  /** 构建“设置”二级浮层，收纳自动补全括号、恢复上次会话与快捷键弹窗入口。 */
  function settingsSubmenu(keybindings) {
    const autoPairItem = itemOf('autoPair', keybindings)
    const restoreItem = itemOf('restoreSession', keybindings)
    const shortcutsItem = itemOf('shortcuts', keybindings)
    const autoPairBtn = autoPairItem ? createMenuItem(autoPairItem) : null
    const restoreBtn = restoreItem ? createMenuItem(restoreItem) : null
    const shortcutsBtn = createMenuItem({
      label: shortcutsItem?.label ?? '快捷键…',
      hint: shortcutsItem?.hint ?? '',
      run: () => openShortcutsDialog({ commands, preferences, confirm }),
    })
    const toggles = [autoPairBtn, restoreBtn].filter(Boolean)
    const content = [...toggles, ...(toggles.length ? [el('hr')] : []), shortcutsBtn]

    return submenu({
      label: '设置',
      content,
      panelClass: 'action-panel',
      onOpen: () => {
        if (autoPairBtn) syncCheckedItem(autoPairBtn, itemOf('autoPair', keybindings))
        if (restoreBtn) syncCheckedItem(restoreBtn, itemOf('restoreSession', keybindings))
      },
    })
  }

  byId('menu').onclick = ({ currentTarget }) => {
    const keybindings = preferences.get('keybindings') ?? {}
    const fileGroup = [
      itemOf('new', keybindings),
      itemOf('open', keybindings),
      recentSubmenu(keybindings),
      itemOf('save', keybindings),
      itemOf('saveAs', keybindings),
      itemOf('print', keybindings),
    ].filter(Boolean)
    const searchGroup = [
      itemOf('find', keybindings),
      itemOf('replace', keybindings),
      itemOf('goToLine', keybindings),
      redPenSubmenu(keybindings),
    ].filter(Boolean)
    const viewGroup = [
      itemOf('reading', keybindings),
      displaySubmenu(keybindings),
      settingsSubmenu(keybindings),
    ].filter(Boolean)
    const items = [
      ...fileGroup,
      'separator',
      ...searchGroup,
      'separator',
      ...viewGroup,
    ]
    if (onOpenAbout) items.push('separator', { label: '关于…', run: onOpenAbout })
    openMenu(currentTarget, items, { maxHeight: 720 })
  }
}
