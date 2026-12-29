// 本模块提供“跳转到行”轻量模态对话框，支持输入行号或“行:列”定位。
import { el } from '../ui/dom.js'
import { closeMenu } from '../ui/menu.js'

const GOTO_INPUT_RE = /^(\d+)(?:\s*[:：]\s*(\d+))?$/

/** 解析“行号”或“行:列”（兼容全角冒号），无效输入返回 null，行号自动钳制在 1..totalLines。 */
export function parseGoToLineInput(raw, totalLines = 1) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const match = text.match(GOTO_INPUT_RE)
  if (!match) return null

  const safeTotal = Math.max(1, Math.trunc(Number(totalLines) || 1))
  const rawLine = Number(match[1])
  const rawCol = match[2] === undefined ? 1 : Number(match[2])
  if (!Number.isSafeInteger(rawLine) || rawLine < 1) return null
  if (!Number.isSafeInteger(rawCol) || rawCol < 1) return null

  return {
    line: Math.min(safeTotal, rawLine),
    column: rawCol,
  }
}

/** 在不支持 dialog closedby 属性的环境中启用点击背景关闭回退。 */
function bindBackdropFallback(dialog) {
  if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) return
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

/** 打开“跳转到行”对话框；确认后先关闭弹窗再调用 onJump(line, column)，返回是否执行跳转。 */
export function openGoToLineDialog({ currentLine = 1, totalLines = 1, onJump } = {}) {
  closeMenu()
  if (document.querySelector('dialog.goto-dialog')) return Promise.resolve(false)

  const safeTotal = Math.max(1, Math.trunc(Number(totalLines) || 1))
  const safeCurrent = Math.min(safeTotal, Math.max(1, Math.trunc(Number(currentLine) || 1)))
  let target = null

  const dialog = el('dialog', {
    className: 'goto-dialog',
    aria: { labelledby: 'goto-dialog-title' },
  })
  dialog.setAttribute('closedby', 'any')

  const input = el('input', {
    id: 'goto-line-input',
    className: 'goto-input',
    type: 'text',
    inputMode: 'numeric',
    value: String(safeCurrent),
    placeholder: `例如 ${safeCurrent} 或 ${safeCurrent}:1`,
    spellcheck: false,
    autocomplete: 'off',
    autofocus: true,
    aria: { describedby: 'goto-line-hint' },
  })

  const errorText = el('p', {
    id: 'goto-line-error',
    className: 'goto-error',
    aria: { live: 'polite' },
    hidden: true,
  })

  input.oninput = () => {
    if (input.getAttribute('aria-invalid') === 'true') {
      input.removeAttribute('aria-invalid')
      errorText.hidden = true
      errorText.textContent = ''
    }
  }

  const cancelButton = el('button', {
    type: 'button',
    className: 'button',
    textContent: '取消',
    onclick: () => dialog.close('cancel'),
  })
  const submitButton = el('button', {
    type: 'submit',
    className: 'button primary',
    textContent: '跳转',
  })

  const form = el(
    'form',
    {
      className: 'goto-form',
      noValidate: true,
      onsubmit: (event) => {
        event.preventDefault()
        const parsed = parseGoToLineInput(input.value, safeTotal)
        if (!parsed) {
          input.setAttribute('aria-invalid', 'true')
          errorText.textContent = '请输入有效行号，如 42 或 42:8。'
          errorText.hidden = false
          input.focus?.()
          input.select?.()
          return
        }
        target = parsed
        dialog.close('jump')
      },
    },
    el(
      'div',
      { className: 'goto-head' },
      el('label', { id: 'goto-dialog-title', htmlFor: 'goto-line-input', className: 'goto-label', textContent: '跳转到行' }),
      el('span', { id: 'goto-line-hint', className: 'goto-hint', textContent: `1 – ${safeTotal}，支持 行:列` }),
    ),
    input,
    errorText,
    el('div', { className: 'dialog-actions goto-actions' }, cancelButton, submitButton),
  )

  dialog.append(form)
  bindBackdropFallback(dialog)

  return new Promise((resolve) => {
    let settled = false
    dialog.addEventListener('close', () => {
      if (settled) return
      settled = true
      const outcome = dialog.returnValue
      dialog.returnValue = ''
      dialog.remove()
      // 先关闭并卸载弹窗再触发跳转，确保编辑器能够稳妥接回键盘焦点。
      if (outcome === 'jump' && target) {
        onJump?.(target.line, target.column)
        resolve(true)
        return
      }
      resolve(false)
    })
    document.body.append(dialog)
    dialog.showModal()
    input.focus?.()
    input.select?.()
  })
}
