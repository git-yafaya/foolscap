// 本模块提供自定义三色调色盘对话框，支持基于预设微调并实时预览。
import { MIN_CONTRAST, PALETTES, contrastRatio, normalizeHex, sanitizeCustomColors } from '../core/themes.js'
import { el } from '../ui/dom.js'
import { closeMenu } from '../ui/menu.js'
import { applyAppearance } from './window.js'

const SEEDS = [
  { key: 'paper', label: '纸张底色' },
  { key: 'ink', label: '正文墨色' },
  { key: 'accent', label: '点缀主色' },
]

const DARK_STARTERS = [
  { id: 'foolscap', label: '深色稿纸' },
  { id: 'ivory', label: '深色象牙' },
]

/** 生成快捷起步色板列表（全部浅色预设 + 常用深色预设）。 */
function buildStarters() {
  const light = PALETTES.map((palette) => ({ label: palette.label, colors: palette.light }))
  const dark = DARK_STARTERS.flatMap(({ id, label }) => {
    const match = PALETTES.find((palette) => palette.id === id)
    return match ? [{ label, colors: match.dark }] : []
  })
  return [...light, ...dark]
}

/** 创建圆形双色预览点（纸张底色 + 点缀主色）。 */
function colorSwatch(paper, accent) {
  const swatch = el('span', { className: 'palette-swatch', aria: { hidden: 'true' } })
  swatch.style.setProperty('--swatch-paper', paper)
  swatch.style.setProperty('--swatch-accent', accent)
  return swatch
}

/** 启用不支持 dialog closedby 属性的浏览器下的点击背景关闭回退。 */
function bindBackdropFallback(dialog) {
  if ('closedBy' in HTMLDialogElement.prototype) return
  const outside = (event) => {
    const rect = dialog.getBoundingClientRect()
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
  }
  let pressedOutside = false
  dialog.addEventListener('pointerdown', (event) => {
    pressedOutside = outside(event)
  })
  dialog.addEventListener('pointerup', (event) => {
    if (pressedOutside && outside(event)) dialog.close('cancel')
  })
}

/** 打开自定义三色调色盘对话框；编辑时实时预览，取消时恢复原偏好。 */
export function openPaletteDialog({ preferences }) {
  closeMenu()
  if (document.querySelector('dialog.palette-dialog')) return

  const saved = {
    theme: preferences.get('theme'),
    fontSize: preferences.get('fontSize'),
    palette: preferences.get('palette'),
    customColors: sanitizeCustomColors(preferences.get('customColors')),
  }
  const draft = { ...saved.customColors }
  const starters = buildStarters()
  const fields = new Map()

  const dialog = el('dialog', { className: 'palette-dialog', aria: { labelledby: 'palette-dialog-title' } })
  dialog.setAttribute('closedby', 'any')

  const contrast = el('p', { className: 'palette-contrast', aria: { live: 'polite' } })

  const preview = () => {
    applyAppearance({
      theme: saved.theme,
      fontSize: saved.fontSize,
      palette: 'custom',
      customColors: draft,
    })
  }

  const starterButtons = starters.map(({ label, colors }) => {
    const button = el(
      'button',
      {
        type: 'button',
        className: 'palette-chip',
        aria: { pressed: 'false' },
        onclick: () => {
          for (const { key } of SEEDS) {
            draft[key] = colors[key]
            syncField(key, colors[key], true)
          }
          refreshState()
          preview()
        },
      },
      colorSwatch(colors.paper, colors.accent),
      el('span', { textContent: label }),
    )
    return { button, colors }
  })

  function syncField(key, hex, updateText) {
    const field = fields.get(key)
    if (!field) return
    field.picker.value = hex
    field.pickerWrap.style.setProperty('--swatch-color', hex)
    if (updateText) field.text.value = hex
    field.text.removeAttribute('aria-invalid')
  }

  function refreshState() {
    const ratio = contrastRatio(draft.paper, draft.ink)
    const low = ratio < MIN_CONTRAST
    contrast.classList.toggle('warning', low)
    contrast.textContent = low
      ? `正文对比度 ${ratio.toFixed(1)} ∶ 1（建议不低于 ${MIN_CONTRAST} ∶ 1）`
      : `正文对比度 ${ratio.toFixed(1)} ∶ 1`

    for (const { button, colors } of starterButtons) {
      const matched = SEEDS.every(({ key }) => draft[key] === colors[key])
      button.setAttribute('aria-pressed', String(matched))
    }
  }

  const rows = SEEDS.map(({ key, label }, index) => {
    const inputId = `palette-seed-${key}`
    const picker = el('input', { type: 'color', value: draft[key], aria: { label: `选择${label}` } })
    const pickerWrap = el('span', { className: 'palette-picker' }, picker)
    pickerWrap.style.setProperty('--swatch-color', draft[key])

    const text = el('input', {
      id: inputId,
      className: 'palette-hex',
      type: 'text',
      value: draft[key],
      maxLength: 7,
      spellcheck: false,
      autocomplete: 'off',
      autofocus: index === 0,
    })

    picker.oninput = () => {
      const hex = normalizeHex(picker.value)
      if (!hex) return
      draft[key] = hex
      syncField(key, hex, true)
      refreshState()
      preview()
    }

    text.oninput = () => {
      const hex = normalizeHex(text.value)
      if (!hex) {
        text.setAttribute('aria-invalid', 'true')
        return
      }
      draft[key] = hex
      syncField(key, hex, false)
      refreshState()
      preview()
    }

    text.onblur = () => {
      const hex = normalizeHex(text.value)
      if (hex) {
        draft[key] = hex
        syncField(key, hex, true)
        refreshState()
        preview()
      } else {
        text.value = draft[key]
        text.removeAttribute('aria-invalid')
      }
    }

    fields.set(key, { picker, pickerWrap, text })
    return el('div', { className: 'palette-row' }, el('label', { htmlFor: inputId, textContent: label }), pickerWrap, text)
  })

  const cancelButton = el('button', {
    type: 'button',
    className: 'button',
    textContent: '取消',
    onclick: () => dialog.close('cancel'),
  })
  const applyButton = el('button', {
    type: 'submit',
    value: 'apply',
    className: 'button primary',
    textContent: '应用',
  })

  const form = el(
    'form',
    { method: 'dialog', className: 'dialog-body' },
    el('h2', { id: 'palette-dialog-title', textContent: '自定义调色盘' }),
    el('div', { className: 'palette-starters', role: 'group', aria: { label: '起步预设' } }, ...starterButtons.map(({ button }) => button)),
    el('div', { className: 'palette-fields' }, ...rows),
    contrast,
    el('div', { className: 'dialog-actions' }, cancelButton, applyButton),
  )

  dialog.append(form)
  bindBackdropFallback(dialog)

  dialog.addEventListener('close', () => {
    const outcome = dialog.returnValue
    dialog.returnValue = ''
    dialog.remove()
    if (outcome === 'apply') {
      preferences.update({ customColors: sanitizeCustomColors(draft), palette: 'custom' })
      return
    }
    applyAppearance(saved)
  })

  refreshState()
  document.body.append(dialog)
  dialog.showModal()
}
