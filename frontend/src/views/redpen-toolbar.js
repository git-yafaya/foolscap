// 本模块提供编辑与阅读双模式通用的划词红笔悬浮工具条（[ 划线 | 更改 | 备注 ]），选中 1–2000 字符后贴选区上方 8px 出现。
import { byId, el } from '../ui/dom.js'

const MIN_SELECTION_CHARS = 1
const MAX_SELECTION_CHARS = 2000
const TOOLBAR_GAP = 8
const VIEWPORT_MARGIN = 8
const TITLEBAR_CLEARANCE = 48

/** 创建划词红笔悬浮条并接管标题栏 #redpen 入口按钮；点击按钮不破坏当前文本选区。 */
export function createRedPenToolbar({ workspace, editor, content, onAction, onTopButton, getShortcutHint } = {}) {
  const editorHost = byId('editor')
  const readerHost = byId('reader')
  const topButton = byId('redpen')
  if (topButton) {
    topButton.onmousedown = (event) => event.preventDefault()
    topButton.onclick = () => {
      hide()
      onTopButton?.(topButton)
    }
  }
  const bar = el('div', {
    className: 'redpen-toolbar',
    role: 'toolbar',
    hidden: true,
    aria: { label: '红笔快捷校对' },
  })
  bar.setAttribute('focusgroup', 'toolbar wrap')
  const supportsPopover = typeof bar.showPopover === 'function'
  if (supportsPopover) bar.setAttribute('popover', 'manual')

  let visible = false
  let activeRange = null
  let pendingRaf = 0

  const hintOf = (id, fallback) => (typeof getShortcutHint === 'function' ? getShortcutHint(id) : fallback)

  const makeButton = (action, label, title) => {
    const btn = el('button', {
      type: 'button',
      className: 'redpen-toolbar-btn',
      textContent: label,
      title,
    })
    btn.dataset.action = action
    btn.onmousedown = (event) => event.preventDefault()
    btn.onclick = (event) => {
      event.preventDefault()
      event.stopPropagation()
      const range = activeRange
      hide()
      if (range) onAction?.({ action, range })
    }
    return btn
  }

  const markBtn = makeButton('mark', '划线', '红笔划线 (Ctrl+R)')
  const replaceBtn = makeButton('replace', '更改', '红笔更改建议')
  const noteBtn = makeButton('note', '备注', '红笔备注 (Ctrl+Shift+R)')
  const buttons = [markBtn, replaceBtn, noteBtn]

  const sep = () => el('span', { className: 'redpen-toolbar-sep', role: 'separator', aria: { orientation: 'vertical' } })
  bar.append(markBtn, sep(), replaceBtn, sep(), noteBtn)
  bar.onmousedown = (event) => event.preventDefault()

  // 在不支持原生 focusgroup 的环境中启用规范 roving tabindex 键盘导航回退。
  const hasNativeFocusgroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype
  if (!hasNativeFocusgroup) {
    buttons.forEach((btn, idx) => { btn.tabIndex = idx === 0 ? 0 : -1 })
    bar.addEventListener('focusin', ({ target }) => {
      if (!buttons.includes(target)) return
      buttons.forEach((btn) => { btn.tabIndex = btn === target ? 0 : -1 })
    })
    bar.addEventListener('keydown', (event) => {
      const idx = buttons.indexOf(document.activeElement)
      if (idx < 0) return
      let nextIdx = -1
      if (event.key === 'ArrowRight') nextIdx = (idx + 1) % buttons.length
      else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + buttons.length) % buttons.length
      else if (event.key === 'Home') nextIdx = 0
      else if (event.key === 'End') nextIdx = buttons.length - 1
      if (nextIdx < 0) return
      event.preventDefault()
      buttons[nextIdx].focus()
    })
  }

  document.body?.append?.(bar)

  function syncTooltips() {
    const markHint = hintOf('redPenMark', 'Ctrl+R')
    const noteHint = hintOf('redPenNote', 'Ctrl+Shift+R')
    markBtn.title = markHint ? `红笔划线 (${markHint})` : '红笔划线'
    noteBtn.title = noteHint ? `红笔备注 (${noteHint})` : '红笔备注'
    if (topButton) topButton.title = markHint ? `红笔标注 (${markHint})` : '红笔标注'
  }

  /** 同步标题栏红笔按钮的朱砂圆点提示与无障碍名称。 */
  function syncCount(count) {
    if (!topButton) return
    const n = Math.max(0, Number(count) || 0)
    topButton.classList?.toggle?.('has-annotations', n > 0)
    topButton.setAttribute?.('aria-label', n > 0 ? `红笔标注（当前 ${n} 条）` : '红笔标注')
  }

  function showTopLayer() {
    if (!supportsPopover) return
    try {
      if (!bar.matches?.(':popover-open')) bar.showPopover()
    } catch {}
  }

  function hideTopLayer() {
    if (!supportsPopover) return
    try {
      if (bar.matches?.(':popover-open')) bar.hidePopover()
    } catch {}
  }

  function hide() {
    if (pendingRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingRaf)
      pendingRaf = 0
    }
    activeRange = null
    if (!visible && bar.hidden) return
    visible = false
    hideTopLayer()
    bar.hidden = true
  }

  function place(rect) {
    const vw = window.innerWidth || document.documentElement?.clientWidth || 1280
    const vh = window.innerHeight || document.documentElement?.clientHeight || 800
    const width = bar.offsetWidth || 164
    const height = bar.offsetHeight || 34
    const centerX = (rect.left + rect.right) / 2
    const left = Math.max(VIEWPORT_MARGIN, Math.min(vw - width - VIEWPORT_MARGIN, Math.round(centerX - width / 2)))
    const aboveTop = Math.round(rect.top - height - TOOLBAR_GAP)
    const belowTop = Math.round(rect.bottom + TOOLBAR_GAP)
    const placeAbove = aboveTop >= TITLEBAR_CLEARANCE || belowTop + height + VIEWPORT_MARGIN > vh
    const top = placeAbove
      ? Math.max(VIEWPORT_MARGIN, aboveTop)
      : Math.min(vh - height - VIEWPORT_MARGIN, belowTop)

    bar.style.left = `${left}px`
    bar.style.top = `${top}px`
    bar.dataset.placement = placeAbove ? 'top' : 'bottom'
  }

  /** 读取当前编辑区或阅读页选区，若满足 1–2000 字符且无弹窗/菜单遮挡则定位显示浮条。 */
  function refresh() {
    const doc = workspace?.active
    if (!doc || document.querySelector?.('dialog[open], .menu')) {
      hide()
      return false
    }
    let range = null
    let rect = null
    if (doc.reading) {
      range = content?.getReaderSelectionRange?.(doc) ?? null
      rect = range ? content?.getReaderSelectionRect?.() ?? null : null
    } else {
      const sel = editor?.getSelection?.()
      if (sel && !sel.empty) {
        range = { from: sel.from, to: sel.to, text: sel.text }
        rect = editor?.getSelectionAnchorRect?.() ?? null
      }
    }
    const len = range ? range.to - range.from : 0
    if (
      !range ||
      !rect ||
      len < MIN_SELECTION_CHARS ||
      len > MAX_SELECTION_CHARS ||
      !String(range.text ?? '').trim() ||
      !Number.isFinite(rect.top) ||
      !Number.isFinite(rect.left)
    ) {
      hide()
      return false
    }

    activeRange = range
    syncTooltips()
    bar.hidden = false
    visible = true
    showTopLayer()
    place(rect)
    return true
  }

  const isInContentHost = (target) =>
    Boolean(target && ((editorHost && editorHost.contains?.(target)) || (readerHost && readerHost.contains?.(target))))

  function scheduleRefresh() {
    if (typeof requestAnimationFrame !== 'function') {
      refresh()
      return
    }
    if (pendingRaf) cancelAnimationFrame(pendingRaf)
    pendingRaf = requestAnimationFrame(() => {
      pendingRaf = 0
      refresh()
    })
  }

  const onPointerUp = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    if (bar.contains?.(event.target)) return
    if (!isInContentHost(event.target)) {
      hide()
      return
    }
    scheduleRefresh()
  }

  const onKeyUp = (event) => {
    if (!event.shiftKey && event.key !== 'Shift') return
    if (!isInContentHost(event.target)) return
    scheduleRefresh()
  }

  const onKeyDown = (event) => {
    if (!visible) return
    if (event.key === 'Escape') {
      if (bar.contains?.(document.activeElement)) {
        event.preventDefault()
        event.stopPropagation()
      }
      hide()
    }
  }

  const onPointerDown = (event) => {
    if (!visible) return
    if (!bar.contains?.(event.target)) hide()
  }

  const onScroll = () => {
    if (visible) hide()
  }

  const onInput = () => {
    if (visible) hide()
  }

  const onSelectionChange = () => {
    if (!visible) return
    const doc = workspace?.active
    if (!doc) return hide()
    if (doc.reading) {
      if (!content?.getReaderSelectionRange?.(doc)) hide()
    } else if (editor?.getSelection?.()?.empty) {
      hide()
    }
  }

  document.addEventListener?.('pointerup', onPointerUp, true)
  document.addEventListener?.('keyup', onKeyUp, true)
  document.addEventListener?.('keydown', onKeyDown, true)
  document.addEventListener?.('pointerdown', onPointerDown, true)
  document.addEventListener?.('scroll', onScroll, true)
  document.addEventListener?.('input', onInput, true)
  document.addEventListener?.('selectionchange', onSelectionChange)
  window.addEventListener?.('resize', hide)
  window.addEventListener?.('blur', hide)

  workspace?.on?.('activate', hide)
  workspace?.on?.('remove', hide)
  workspace?.on?.('change', (_doc, changed) => {
    if ('reading' in changed || 'content' in changed) hide()
  })

  function destroy() {
    hide()
    document.removeEventListener?.('pointerup', onPointerUp, true)
    document.removeEventListener?.('keyup', onKeyUp, true)
    document.removeEventListener?.('keydown', onKeyDown, true)
    document.removeEventListener?.('pointerdown', onPointerDown, true)
    document.removeEventListener?.('scroll', onScroll, true)
    document.removeEventListener?.('input', onInput, true)
    document.removeEventListener?.('selectionchange', onSelectionChange)
    window.removeEventListener?.('resize', hide)
    window.removeEventListener?.('blur', hide)
    bar.remove?.()
  }

  return { element: bar, refresh, hide, syncTooltips, syncCount, destroy }
}
