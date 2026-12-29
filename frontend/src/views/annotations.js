// 本模块提供红笔标注的批注编辑弹窗与文档标注列表跳转弹窗，完全采用原生 <dialog> 与纸墨主题变量。
import { el } from '../ui/dom.js'
import { closeMenu } from '../ui/menu.js'

const QUOTE_PREVIEW_LIMIT = 180

const clipQuote = (quote) => {
  const clean = String(quote ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > QUOTE_PREVIEW_LIMIT ? `${clean.slice(0, QUOTE_PREVIEW_LIMIT)}…` : clean
}

/** 在不支持 dialog closedby 属性的环境中启用点击遮罩背景关闭回退。 */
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

/** 打开红笔批注编辑对话框；支持 Ctrl+Enter 快捷保存、删除标注与清空批注（仅保留红笔划线）。 */
export function openAnnotationNoteDialog({ quote = '', note = '', isNew = false, onSave, onDelete } = {}) {
  closeMenu()
  document.querySelector('dialog.annotation-dialog')?.close?.('cancel')

  const dialog = el('dialog', {
    className: 'annotation-dialog',
    aria: { labelledby: 'annotation-dialog-title' },
  })
  dialog.setAttribute('closedby', 'any')

  const textarea = el('textarea', {
    className: 'annotation-textarea',
    rows: 4,
    value: String(note ?? ''),
    placeholder: '批注备注，可留空仅作红笔划线',
    aria: { label: '批注内容' },
  })

  let pendingAction = null
  const submit = () => {
    pendingAction = { type: 'save', note: textarea.value.trim() }
    dialog.close('save')
  }
  const remove = () => {
    pendingAction = { type: 'delete' }
    dialog.close('delete')
  }

  textarea.onkeydown = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      submit()
    }
  }

  const actions = el('div', { className: 'dialog-actions' })
  if (!isNew && onDelete) {
    actions.append(el('button', { type: 'button', className: 'button danger', textContent: '删除标注', onclick: remove }))
  }
  actions.append(
    el('button', { type: 'button', className: 'button', textContent: '取消', onclick: () => dialog.close('cancel') }),
    el('button', { type: 'button', className: 'button primary', textContent: '保存', onclick: submit }),
  )

  const body = el(
    'div',
    { className: 'dialog-body' },
    el('h2', { id: 'annotation-dialog-title', textContent: isNew ? '添加红笔批注' : '红笔批注' }),
    el('blockquote', { className: 'annotation-quote', textContent: clipQuote(quote) }),
    textarea,
    actions,
  )
  dialog.append(body)
  bindBackdropFallback(dialog)
  document.body.append(dialog)

  return new Promise((resolve) => {
    dialog.addEventListener(
      'close',
      () => {
        dialog.remove()
        if (pendingAction?.type === 'save') {
          onSave?.(pendingAction.note)
          resolve({ action: 'save', note: pendingAction.note })
          return
        }
        if (pendingAction?.type === 'delete') {
          onDelete?.()
          resolve({ action: 'delete' })
          return
        }
        resolve({ action: 'cancel' })
      },
      { once: true },
    )
    dialog.showModal()
    textarea.focus()
    textarea.setSelectionRange?.(textarea.value.length, textarea.value.length)
  })
}

/** 打开当前文档的红笔标注列表弹窗，支持按行跳转、编辑批注、单条删除与一键清空。 */
export function openAnnotationsListDialog({ docName = '未命名', items = [], onJump, onEdit, onDelete, onClearAll } = {}) {
  closeMenu()
  document.querySelector('dialog.annotations-list-dialog')?.close?.('cancel')

  let currentItems = [...items]
  let pendingAction = null

  const dialog = el('dialog', {
    className: 'annotations-list-dialog',
    aria: { labelledby: 'annotations-list-title' },
  })
  dialog.setAttribute('closedby', 'any')

  const subtitle = el('p', { className: 'annotations-subtitle' })
  const listContainer = el('div', { className: 'annotations-list' })
  const clearButton = el('button', {
    type: 'button',
    className: 'button danger',
    textContent: '清空全部',
    onclick: () => {
      onClearAll?.()
      currentItems = []
      renderList()
    },
  })

  function renderList() {
    subtitle.textContent = `${docName}（共 ${currentItems.length} 条）`
    clearButton.hidden = currentItems.length === 0
    if (!currentItems.length) {
      listContainer.replaceChildren(
        el('p', {
          className: 'annotations-empty',
          textContent: '当前文档暂无红笔标注。选中文字后按 Ctrl+Shift+M 即可添加。',
        }),
      )
      return
    }
    const rows = currentItems.map((item) => {
      const mainParts = [
        el('div', { className: 'annotation-row-head' }, el('span', { className: 'annotation-line-pill', textContent: `第 ${item.line ?? 1} 行` })),
        el('p', { className: 'annotation-row-quote', textContent: clipQuote(item.quote) }),
      ]
      if (item.note) {
        mainParts.push(el('p', { className: 'annotation-row-note', textContent: item.note }))
      }
      const mainBtn = el(
        'button',
        {
          type: 'button',
          className: 'annotation-row-main',
          onclick: () => {
            pendingAction = { type: 'jump', item }
            dialog.close('jump')
          },
        },
        ...mainParts,
      )
      const editBtn = el('button', {
        type: 'button',
        className: 'annotation-row-btn',
        textContent: '批注',
        onclick: () => {
          pendingAction = { type: 'edit', item }
          dialog.close('edit')
        },
      })
      const deleteBtn = el('button', {
        type: 'button',
        className: 'annotation-row-btn danger',
        textContent: '删除',
        onclick: () => {
          onDelete?.(item)
          currentItems = currentItems.filter((entry) => entry.id !== item.id)
          renderList()
        },
      })
      return el('div', { className: 'annotation-row' }, mainBtn, el('div', { className: 'annotation-row-actions' }, editBtn, deleteBtn))
    })
    listContainer.replaceChildren(...rows)
  }

  renderList()

  const closeButton = el('button', {
    type: 'button',
    className: 'button primary',
    textContent: '关闭',
    onclick: () => dialog.close('close'),
  })

  const body = el(
    'div',
    { className: 'dialog-body' },
    el('header', { className: 'annotations-header' }, el('h2', { id: 'annotations-list-title', textContent: '红笔标注' }), subtitle),
    listContainer,
    el('div', { className: 'dialog-actions' }, clearButton, closeButton),
  )
  dialog.append(body)
  bindBackdropFallback(dialog)
  document.body.append(dialog)

  return new Promise((resolve) => {
    dialog.addEventListener(
      'close',
      () => {
        dialog.remove()
        if (pendingAction?.type === 'jump') {
          onJump?.(pendingAction.item)
          resolve({ action: 'jump', item: pendingAction.item })
          return
        }
        if (pendingAction?.type === 'edit') {
          onEdit?.(pendingAction.item)
          resolve({ action: 'edit', item: pendingAction.item })
          return
        }
        resolve({ action: 'close' })
      },
      { once: true },
    )
    dialog.showModal()
    ;(listContainer.querySelector('button') ?? closeButton).focus()
  })
}
