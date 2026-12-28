// 本模块提供居中确认框。
import { el } from './dom.js'
import { closeMenu } from './menu.js'

/** 居中确认框，返回被点按钮的 id；按 Esc 或点外面返回 'cancel'。 */
export function confirmDialog({ title, message, actions }) {
  closeMenu()
  return new Promise((resolve) => {
    const dialog = el('dialog', { aria: { labelledby: 'dialog-title' } })
    const buttons = actions.map(({ id, label, kind = '' }) =>
      el('button', { className: `button ${kind}`, textContent: label, onclick: () => dialog.close(id) }),
    )
    const body = el('div', { className: 'dialog-body' })
    body.append(el('h2', { id: 'dialog-title', textContent: title }), el('p', { textContent: message }))
    body.append(el('div', { className: 'dialog-actions' }, ...buttons))
    dialog.append(body)
    dialog.onclick = ({ target }) => target === dialog && dialog.close('cancel')
    dialog.onclose = () => {
      dialog.remove()
      resolve(dialog.returnValue || 'cancel')
    }
    document.body.append(dialog)
    dialog.showModal()
    buttons.at(-1).focus()
  })
}
