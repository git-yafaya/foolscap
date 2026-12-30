// 本模块提供红笔校对（划线 / 更改 / 备注）统一编辑弹窗与文档标注列表弹窗，采用原生 <dialog> 与纸墨变量。
import { el } from '../ui/dom.js'
import { closeMenu } from '../ui/menu.js'
import { segmented } from '../ui/segmented.js'

const QUOTE_PREVIEW_LIMIT = 180
const KIND_OPTIONS = [
  { id: 'mark', label: '划线' },
  { id: 'replace', label: '更改' },
  { id: 'note', label: '备注' },
]
const KIND_LABELS = { mark: '划线', replace: '更改', note: '备注' }

const clipQuote = (quote) => {
  const clean = String(quote ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > QUOTE_PREVIEW_LIMIT ? `${clean.slice(0, QUOTE_PREVIEW_LIMIT)}…` : clean
}

const inferKind = (kind, replacement, note, isNew) => {
  if (kind === 'mark' || kind === 'replace' || kind === 'note') return kind
  if (replacement) return 'replace'
  if (note) return 'note'
  return isNew ? 'note' : 'mark'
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

/** 打开统一红笔校对对话框：支持 [划线 | 更改 | 备注] 切换、建议改为、备注说明、一键采纳更改与 Ctrl+Enter 保存。 */
export function openAnnotationNoteDialog({
  quote = '',
  kind,
  replacement = '',
  note = '',
  isNew = false,
  readOnly = false,
  onSave,
  onApply,
  onDelete,
} = {}) {
  closeMenu()
  document.querySelector('dialog.annotation-dialog')?.close?.('cancel')

  let currentKind = inferKind(kind, replacement, note, isNew)
  let pendingAction = null

  const dialog = el('dialog', {
    className: 'annotation-dialog',
    aria: { labelledby: 'annotation-dialog-title' },
  })
  dialog.setAttribute('closedby', 'any')

  const title = el('h2', { id: 'annotation-dialog-title', textContent: isNew ? '红笔校对' : '编辑红笔标注' })

  const replaceInput = el('textarea', {
    className: 'annotation-input',
    rows: 2,
    value: String(replacement ?? ''),
    placeholder: '输入建议修改后的文字',
    aria: { label: '建议改为' },
  })
  const replaceField = el(
    'div',
    { className: 'annotation-field' },
    el('label', { className: 'annotation-field-label', textContent: '建议改为' }),
    replaceInput,
  )

  const noteLabel = el('label', { className: 'annotation-field-label', textContent: '备注说明' })
  const textarea = el('textarea', {
    className: 'annotation-textarea',
    rows: 4,
    value: String(note ?? ''),
    placeholder: '填写校对备注或修改理由',
    aria: { label: '备注说明' },
  })
  const noteField = el('div', { className: 'annotation-field' }, noteLabel, textarea)
  const markHint = el('p', {
    className: 'annotation-mark-hint',
    textContent: '仅保留红笔划线，不附加改字建议或备注。',
  })

  const applyButton =
    onApply && !readOnly
      ? el('button', {
          type: 'button',
          className: 'button accent',
          textContent: '采纳更改',
          onclick: () => {
            const rawReplacement = replaceInput.value
            if (rawReplacement.length === 0) return
            pendingAction = { type: 'apply', replacement: rawReplacement }
            dialog.close('apply')
          },
        })
      : null

  const saveButton = el('button', { type: 'button', className: 'button primary', textContent: '保存' })

  function syncApplyVisibility() {
    if (!applyButton) return
    applyButton.hidden = !(currentKind === 'replace' && replaceInput.value.length > 0)
  }

  function syncFields({ focusInput = false } = {}) {
    replaceField.hidden = currentKind !== 'replace'
    noteField.hidden = currentKind === 'mark'
    markHint.hidden = currentKind !== 'mark'
    noteLabel.textContent = currentKind === 'replace' ? '备注说明（可选）' : '备注说明'
    textarea.placeholder = currentKind === 'replace' ? '补充修改说明（可留空）' : '填写校对备注，留空则仅保留红笔划线'
    syncApplyVisibility()
    if (!focusInput) return
    if (currentKind === 'replace') {
      replaceInput.focus()
      replaceInput.setSelectionRange?.(replaceInput.value.length, replaceInput.value.length)
    } else if (currentKind === 'note') {
      textarea.focus()
      textarea.setSelectionRange?.(textarea.value.length, textarea.value.length)
    } else {
      saveButton.focus()
    }
  }

  const kindSwitch = segmented({
    label: '校对类型',
    value: currentKind,
    options: KIND_OPTIONS,
    onChange: (next) => {
      currentKind = next
      syncFields({ focusInput: true })
    },
  })

  const submit = () => {
    const rawReplacement = currentKind === 'replace' ? replaceInput.value : ''
    const cleanNote = currentKind === 'mark' ? '' : textarea.value.trim()
    const finalKind =
      currentKind === 'replace'
        ? rawReplacement.length > 0
          ? 'replace'
          : cleanNote
            ? 'note'
            : 'mark'
        : currentKind === 'note'
          ? cleanNote
            ? 'note'
            : 'mark'
          : 'mark'
    pendingAction = { type: 'save', kind: finalKind, replacement: rawReplacement, note: cleanNote }
    dialog.close('save')
  }
  const remove = () => {
    pendingAction = { type: 'delete' }
    dialog.close('delete')
  }

  saveButton.onclick = submit
  replaceInput.oninput = syncApplyVisibility
  const handleShortcutSubmit = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      submit()
    }
  }
  replaceInput.onkeydown = handleShortcutSubmit
  textarea.onkeydown = handleShortcutSubmit

  const actions = el('div', { className: 'dialog-actions' })
  if (!isNew && onDelete) {
    actions.append(el('button', { type: 'button', className: 'button danger', textContent: '删除标注', onclick: remove }))
  }
  if (applyButton) actions.append(applyButton)
  actions.append(
    el('button', { type: 'button', className: 'button', textContent: '取消', onclick: () => dialog.close('cancel') }),
    saveButton,
  )

  const body = el(
    'div',
    { className: 'dialog-body' },
    el('div', { className: 'annotation-kind-row' }, title, kindSwitch),
    el('blockquote', { className: 'annotation-quote', textContent: clipQuote(quote) }),
    replaceField,
    noteField,
    markHint,
    actions,
  )
  dialog.append(body)
  bindBackdropFallback(dialog)
  syncFields()
  document.body.append(dialog)

  return new Promise((resolve) => {
    dialog.addEventListener(
      'close',
      () => {
        dialog.returnValue = ''
        dialog.remove()
        if (pendingAction?.type === 'save') {
          const payload = {
            kind: pendingAction.kind,
            replacement: pendingAction.replacement,
            note: pendingAction.note,
          }
          onSave?.(payload)
          resolve({ action: 'save', ...payload })
          return
        }
        if (pendingAction?.type === 'apply') {
          onApply?.(pendingAction.replacement)
          resolve({ action: 'apply', replacement: pendingAction.replacement })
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
    syncFields({ focusInput: true })
  })
}

/** 打开当前文档的红笔标注列表弹窗，支持类型徽章、改字对照、按行跳转、一键采纳、编辑、删除与清空。 */
export function openAnnotationsListDialog({
  docName = '未命名',
  items = [],
  readOnly = false,
  markShortcut = 'Ctrl+R',
  onJump,
  onEdit,
  onApply,
  onDelete,
  onClearAll,
} = {}) {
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
      const emptyText = markShortcut
        ? `当前文档暂无红笔标注。选中文字后按 ${markShortcut} 划线，或点击悬浮工具条添加更改与备注。`
        : '当前文档暂无红笔标注。选中文字后可通过悬浮工具条或右键添加划线、更改与备注。'
      listContainer.replaceChildren(
        el('p', {
          className: 'annotations-empty',
          textContent: emptyText,
        }),
      )
      return
    }
    const rows = currentItems.map((item) => {
      const isDormant = Boolean(item.dormant)
      const kind = inferKind(item.kind, item.replacement, item.note, false)
      const kindBadge = el('span', {
        className: 'annotation-kind-badge',
        textContent: KIND_LABELS[kind] ?? '划线',
      })
      kindBadge.dataset.kind = kind
      const mainParts = [
        el(
          'div',
          { className: 'annotation-row-head' },
          el('span', { className: 'annotation-line-pill', textContent: isDormant ? '未定位' : `第 ${item.line ?? 1} 行` }),
          kindBadge,
        ),
        el('p', { className: 'annotation-row-quote', textContent: clipQuote(item.quote) }),
      ]
      if (kind === 'replace' && item.replacement) {
        const preview = clipQuote(item.replacement) || '（空白）'
        mainParts.push(el('p', { className: 'annotation-row-replace', textContent: `→ ${preview}` }))
      }
      if (item.note) {
        mainParts.push(el('p', { className: 'annotation-row-note', textContent: item.note }))
      }
      const mainBtn = el(
        'button',
        {
          type: 'button',
          className: 'annotation-row-main',
          disabled: isDormant,
          onclick: () => {
            if (isDormant) return
            pendingAction = { type: 'jump', item }
            dialog.close('jump')
          },
        },
        ...mainParts,
      )
      const rowActions = []
      if (kind === 'replace' && item.replacement && !isDormant && !readOnly && onApply) {
        rowActions.push(
          el('button', {
            type: 'button',
            className: 'annotation-row-btn accent',
            textContent: '采纳',
            onclick: () => {
              pendingAction = { type: 'apply', item }
              dialog.close('apply')
            },
          }),
        )
      }
      rowActions.push(
        el('button', {
          type: 'button',
          className: 'annotation-row-btn',
          textContent: '编辑',
          onclick: () => {
            pendingAction = { type: 'edit', item }
            dialog.close('edit')
          },
        }),
        el('button', {
          type: 'button',
          className: 'annotation-row-btn danger',
          textContent: '删除',
          onclick: () => {
            onDelete?.(item)
            currentItems = currentItems.filter((entry) => entry.id !== item.id)
            renderList()
          },
        }),
      )
      const row = el('div', { className: 'annotation-row' }, mainBtn, el('div', { className: 'annotation-row-actions' }, ...rowActions))
      if (isDormant) row.dataset.dormant = 'true'
      return row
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
        dialog.returnValue = ''
        dialog.remove()
        if (pendingAction?.type === 'jump') {
          onJump?.(pendingAction.item)
          resolve({ action: 'jump', item: pendingAction.item })
          return
        }
        if (pendingAction?.type === 'apply') {
          onApply?.(pendingAction.item)
          resolve({ action: 'apply', item: pendingAction.item })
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
