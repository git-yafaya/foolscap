// 本模块提供“快捷键设置”模态对话框，支持搜索过滤、点击录键、冲突提示、单条清除/重置与恢复全部默认。
import {
  captureShortcutFromEvent,
  findShortcutConflict,
  formatShortcut,
  normalizeLegacyKey,
  resolveCommandKeys,
  sanitizeKeybindingsMap,
} from '../core/keybindings.js'
import { el } from '../ui/dom.js'
import { closeMenu } from '../ui/menu.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

const COMMAND_GROUPS = [
  {
    title: '文件与标签',
    ids: ['new', 'open', 'reopenClosed', 'save', 'saveAs', 'print', 'close', 'nextTab', 'previousTab'],
  },
  {
    title: '查找、跳转与红笔',
    ids: ['find', 'replace', 'goToLine', 'selectNextOccurrence', 'redPenMark', 'redPenNote', 'redPenList'],
  },
  {
    title: '视图与窗口',
    ids: ['reading', 'wrap', 'lineNumbers', 'autoPair', 'restoreSession', 'alwaysOnTop', 'zoomIn', 'zoomOut', 'zoomReset', 'shortcuts'],
  },
]

/** 创建命名空间正确的 SVG 节点，避免使用 innerHTML 拼接标记。 */
function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  node.append(...children)
  return node
}

/** 创建搜索图标。 */
function createSearchIcon() {
  return svgEl(
    'svg',
    { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    svgEl('circle', { cx: '7', cy: '7', r: '4.25' }),
    svgEl('path', { d: 'm10.2 10.2 3.05 3.05' }),
  )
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
    if (pressedOutside && outside(event)) dialog.close('close')
  })
}

/** 按预定义分类整理全部命令，未列入预定义表的命令自动归入 command.group 或“其他”。 */
function groupCommands(commands) {
  const entries = Object.entries(commands ?? {}).filter(([, cmd]) => Boolean(cmd))
  const byId = new Map(entries)
  const used = new Set()
  const groups = []

  for (const group of COMMAND_GROUPS) {
    const items = []
    for (const id of group.ids) {
      const command = byId.get(id)
      if (!command) continue
      used.add(id)
      items.push({ id, command })
    }
    if (items.length) groups.push({ title: group.title, items })
  }

  const extraByTitle = new Map()
  for (const [id, command] of entries) {
    if (used.has(id)) continue
    const title = String(command.group ?? '').trim() || '其他'
    if (!extraByTitle.has(title)) extraByTitle.set(title, [])
    extraByTitle.get(title).push({ id, command })
  }
  for (const [title, items] of extraByTitle) groups.push({ title, items })

  return groups
}

/** 打开“快捷键设置”模态对话框；支持所有命令实时改键、冲突替换、清除、单条重置与恢复全部默认。 */
export function openShortcutsDialog({ commands = {}, preferences, confirm } = {}) {
  closeMenu()
  if (document.querySelector('dialog.shortcuts-dialog')) return Promise.resolve('close')

  const groups = groupCommands(commands)
  let recordingId = null
  let disposed = false
  let confirming = false

  const readOverrides = () => sanitizeKeybindingsMap(preferences?.get?.('keybindings'))

  const saveOverrides = (next) => {
    preferences?.set?.('keybindings', sanitizeKeybindingsMap(next))
  }

  const dialog = el('dialog', {
    className: 'shortcuts-dialog',
    aria: { labelledby: 'shortcuts-dialog-title' },
  })
  dialog.setAttribute('closedby', 'any')

  // 顶栏
  const header = el(
    'header',
    { className: 'shortcuts-header' },
    el('h2', { id: 'shortcuts-dialog-title', textContent: '快捷键设置' }),
    el('p', {
      className: 'shortcuts-subtitle',
      textContent: '点击任意按键槽位即可重新录制；支持 Ctrl / Alt 组合键与 F1–F12 功能键。',
    }),
  )

  // 搜索与实时校验提示区
  const searchInput = el('input', {
    type: 'search',
    className: 'shortcuts-search-input',
    placeholder: '搜索功能或快捷键…',
    spellcheck: false,
    autocomplete: 'off',
    autofocus: true,
    aria: { label: '搜索功能或快捷键' },
  })
  const searchBox = el(
    'div',
    { className: 'shortcuts-search-box' },
    el('span', { className: 'shortcuts-search-icon', aria: { hidden: 'true' } }, createSearchIcon()),
    searchInput,
  )
  const feedback = el('p', {
    className: 'shortcuts-feedback',
    aria: { live: 'polite' },
    hidden: true,
  })
  const toolbar = el('div', { className: 'shortcuts-toolbar' }, searchBox, feedback)

  const listBody = el('div', { className: 'shortcuts-body' })

  // 底栏
  const resetAllButton = el('button', {
    type: 'button',
    className: 'button',
    textContent: '恢复全部默认',
    onclick: () => {
      stopRecording()
      setFeedback('')
      saveOverrides({})
      renderList()
    },
  })
  const closeButton = el('button', {
    type: 'button',
    className: 'button primary',
    textContent: '关闭',
    onclick: () => dialog.close('close'),
  })
  const footer = el(
    'footer',
    { className: 'shortcuts-footer' },
    resetAllButton,
    closeButton,
  )

  dialog.append(header, toolbar, listBody, footer)
  bindBackdropFallback(dialog)

  function setFeedback(message) {
    feedback.textContent = message
    feedback.hidden = !message
  }

  function stopRecording(restoreFocusId = null) {
    const prev = recordingId
    recordingId = null
    if (prev) {
      renderList()
      if (restoreFocusId) {
        const btn = listBody.querySelector(`button.shortcuts-key-btn[data-command-id="${restoreFocusId}"]`)
        btn?.focus?.()
      }
    }
  }

  async function applyBinding(id, command, binding) {
    const overrides = readOverrides()
    const defaultKeys = (command.keys ?? []).map(normalizeLegacyKey).filter(Boolean)

    // 若清除绑定
    if (binding === '') {
      const next = { ...overrides }
      if (!defaultKeys.length) delete next[id]
      else next[id] = ''
      saveOverrides(next)
      setFeedback('')
      renderList()
      return
    }

    const conflict = findShortcutConflict(commands, overrides, id, binding)
    if (conflict) {
      const formatted = formatShortcut(binding)
      confirming = true
      let choice = 'replace'
      try {
        if (typeof confirm === 'function') {
          choice = await confirm({
            title: '快捷键冲突',
            message: `“${formatted}”已绑定到“${conflict.label}”，是否替换为“${command.label}”？（原命令将解除快捷键）`,
            actions: [
              { id: 'cancel', label: '取消' },
              { id: 'replace', label: '替换绑定', kind: 'primary' },
            ],
          })
        }
      } finally {
        confirming = false
      }
      if (disposed || choice !== 'replace') return
      const fresh = readOverrides()
      const next = { ...fresh, [conflict.id]: '', [id]: binding }
      saveOverrides(next)
      setFeedback('')
      renderList()
      return
    }

    const next = { ...overrides }
    if (defaultKeys.length === 1 && defaultKeys[0] === binding) delete next[id]
    else next[id] = binding
    saveOverrides(next)
    setFeedback('')
    renderList()
  }

  async function resetRow(id, command) {
    stopRecording()
    setFeedback('')
    const overrides = readOverrides()
    if (!Object.hasOwn(overrides, id)) return
    const defaultKeys = (command.keys ?? []).map(normalizeLegacyKey).filter(Boolean)
    const conflicts = []
    const seenIds = new Set()
    for (const defKey of defaultKeys) {
      const conflict = findShortcutConflict(commands, overrides, id, defKey)
      if (conflict && !seenIds.has(conflict.id)) {
        seenIds.add(conflict.id)
        conflicts.push({ ...conflict, key: defKey })
      }
    }

    if (conflicts.length && typeof confirm === 'function') {
      const first = conflicts[0]
      confirming = true
      let choice = 'replace'
      try {
        choice = await confirm({
          title: '快捷键冲突',
          message: `默认快捷键“${formatShortcut(first.key)}”当前已绑定到“${first.label}”，是否恢复“${command.label}”的默认快捷键？（原命令将解除快捷键）`,
          actions: [
            { id: 'cancel', label: '取消' },
            { id: 'replace', label: '替换绑定', kind: 'primary' },
          ],
        })
      } finally {
        confirming = false
      }
      if (disposed || choice !== 'replace') return
    }

    const next = { ...readOverrides() }
    for (const conflict of conflicts) next[conflict.id] = ''
    delete next[id]
    saveOverrides(next)
    renderList()
  }

  function renderList() {
    const overrides = readOverrides()
    const query = searchInput.value.trim().toLowerCase()
    const hasCustom = Object.keys(overrides).length > 0
    resetAllButton.disabled = !hasCustom

    const sectionNodes = []
    for (const group of groups) {
      const rowNodes = []
      for (const { id, command } of group.items) {
        const effectiveKeys = resolveCommandKeys(id, command, overrides)
        const formatted = effectiveKeys.length ? formatShortcut(effectiveKeys[0]) : ''
        const isCustomized = Object.hasOwn(overrides, id)
        const isRecording = recordingId === id

        if (query) {
          const hay = `${command.label || ''} ${id} ${formatted} ${effectiveKeys.join(' ')}`.toLowerCase()
          if (!hay.includes(query)) continue
        }

        const labelChildren = [el('span', { className: 'shortcuts-label', textContent: command.label || id })]
        if (isCustomized) {
          labelChildren.push(el('span', { className: 'shortcuts-modified', textContent: '已修改' }))
        }
        const labelWrap = el('div', { className: 'shortcuts-name' }, ...labelChildren)

        const keyBtn = el('button', {
          type: 'button',
          className: isRecording ? 'shortcuts-key-btn is-recording' : 'shortcuts-key-btn',
          title: isRecording ? '请按下新的组合键' : '点击录制快捷键',
          aria: { label: `${command.label || id}：${formatted || '未绑定'}，点击修改` },
          onclick: (event) => {
            event.stopPropagation?.()
            setFeedback('')
            if (recordingId === id) {
              stopRecording(id)
              return
            }
            recordingId = id
            renderList()
            const activeBtn = listBody.querySelector(`button.shortcuts-key-btn[data-command-id="${id}"]`)
            activeBtn?.focus?.()
          },
        })
        keyBtn.setAttribute('data-command-id', id)
        if (isRecording) {
          keyBtn.append(el('span', { className: 'shortcuts-recording-hint', textContent: '请按键…（Esc 取消，Backspace 清除）' }))
        } else if (formatted) {
          keyBtn.append(el('kbd', { className: 'shortcuts-kbd', textContent: formatted }))
        } else {
          keyBtn.append(el('span', { className: 'shortcuts-unbound', textContent: '未绑定' }))
        }

        const controls = el('div', { className: 'shortcuts-controls' }, keyBtn)

        if (effectiveKeys.length) {
          const clearBtn = el('button', {
            type: 'button',
            className: 'shortcuts-row-btn',
            textContent: '清除',
            aria: { label: `清除 ${command.label || id} 的快捷键` },
            onclick: (event) => {
              event.stopPropagation?.()
              stopRecording()
              void applyBinding(id, command, '')
            },
          })
          clearBtn.setAttribute('data-action', 'clear')
          controls.append(clearBtn)
        }

        if (isCustomized) {
          const resetBtn = el('button', {
            type: 'button',
            className: 'shortcuts-row-btn',
            textContent: '重置',
            aria: { label: `恢复 ${command.label || id} 的默认快捷键` },
            onclick: (event) => {
              event.stopPropagation?.()
              void resetRow(id, command)
            },
          })
          resetBtn.setAttribute('data-action', 'reset')
          controls.append(resetBtn)
        }

        const row = el('div', { className: 'shortcuts-row' }, labelWrap, controls)
        row.setAttribute('data-command-id', id)
        rowNodes.push(row)
      }

      if (rowNodes.length) {
        sectionNodes.push(
          el(
            'section',
            { className: 'shortcuts-group' },
            el('h3', { className: 'shortcuts-group-title', textContent: group.title }),
            el('div', { className: 'shortcuts-group-list' }, ...rowNodes),
          ),
        )
      }
    }

    if (!sectionNodes.length) {
      listBody.replaceChildren(el('p', { className: 'shortcuts-empty', textContent: '未找到匹配的快捷键。' }))
      return
    }
    listBody.replaceChildren(...sectionNodes)
  }

  searchInput.oninput = () => {
    if (recordingId) recordingId = null
    setFeedback('')
    renderList()
  }

  // 点击对话框内其他空白区域时退出录制态。
  dialog.addEventListener('click', (event) => {
    if (recordingId && !event.target?.closest?.('.shortcuts-key-btn')) {
      stopRecording()
    }
  })

  // 正在录制时按 Esc 仅退出录制，不关闭整个设置对话框。
  dialog.addEventListener('cancel', (event) => {
    if (recordingId) {
      event.preventDefault()
      stopRecording(recordingId)
    }
  })

  // 捕获录制态按键，阻止触发编辑器/浏览器默认动作（如 Ctrl+S / Ctrl+P / Tab）。
  dialog.addEventListener(
    'keydown',
    (event) => {
      if (!recordingId || confirming) return
      if (event.isComposing || event.getModifierState?.('AltGraph')) return

      const captured = captureShortcutFromEvent(event)
      event.preventDefault()
      event.stopPropagation()

      const targetId = recordingId
      const targetCommand = commands[targetId]
      if (!targetCommand) {
        stopRecording()
        return
      }

      if (captured.status === 'modifier-only') return
      if (captured.status === 'cancel') {
        setFeedback('')
        stopRecording(targetId)
        return
      }
      if (captured.status === 'clear') {
        recordingId = null
        void applyBinding(targetId, targetCommand, '')
        return
      }
      if (captured.status === 'reserved' || captured.status === 'need-modifier') {
        setFeedback(captured.message)
        return
      }
      if (captured.status === 'ok') {
        recordingId = null
        void applyBinding(targetId, targetCommand, captured.binding)
      }
    },
    true,
  )

  renderList()

  return new Promise((resolve) => {
    let settled = false
    dialog.addEventListener('close', () => {
      if (settled) return
      settled = true
      disposed = true
      recordingId = null
      const outcome = dialog.returnValue || 'close'
      dialog.returnValue = ''
      dialog.remove()
      resolve(outcome)
    })
    document.body.append(dialog)
    dialog.showModal()
  })
}
