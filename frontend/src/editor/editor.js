// 本模块封装 CodeMirror：每个文档一份编辑状态，全部共用一个编辑区；外部不直接接触 CodeMirror。
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentLess, indentMore, isolateHistory } from '@codemirror/commands'
import { bracketMatching, indentOnInput, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { closeSearchPanel, findNext, findPrevious, highlightSelectionMatches, selectNextOccurrence } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState } from '@codemirror/state'
import {
  EditorView, drawSelection, dropCursor, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { highlightStyle } from '../core/highlight.js'
import { MARKDOWN, findLanguage } from '../core/languages.js'
import { fencedCode } from './fences.js'
import { editorLinks } from './links.js'
import { markdownDecorations } from './markdown-decorations.js'
import {
  redPenExtension, redPenState, removeAnnotationEffect, restoreAnnotationsEffect, setAnnotationsEffect,
} from './red-pen.js'
import { openSearch, searchPanel } from './search.js'
import { smartInput, smartPairing } from './smart-input.js'

const MAX_INDENT_SCAN_LINES = 200
export const MAX_HIGHLIGHT_LENGTH = 2_000_000
const MEGA_WRAP_LENGTH = 5_000_000
const MEGA_WRAP_AVG_LINE = 20_000

/** 超过 2 MB 的大文件关闭语法解析与重型装饰，避免打开 10 MB / 100 MB 文件时卡住界面。 */
export const shouldHighlight = (doc) => Boolean(doc.language) && doc.content.length <= MAX_HIGHLIGHT_LENGTH

/** 极端单行超长巨文件（> 5 MB 且平均行长 > 2 万字）临时关闭软折行以防排版卡顿。 */
const isMegaSingleLine = (doc) =>
  Boolean(doc) && doc.content.length > MEGA_WRAP_LENGTH && doc.content.length / Math.max(1, doc.content.lines) > MEGA_WRAP_AVG_LINE

const phrases = {
  'current match': '当前匹配',
  'on line': '位于行',
  'replaced match on line $': '已替换第 $ 行的匹配项',
  'replaced $ matches': '已替换 $ 处',
  'Control character': '控制字符',
}

/** 没有选中文字时插入一级缩进，选中多行时整体缩进。 */
function insertIndent(view) {
  const { state } = view
  if (state.selection.ranges.some((range) => !range.empty)) return indentMore(view)
  view.dispatch(state.replaceSelection(state.facet(indentUnit)), { scrollIntoView: true, userEvent: 'input' })
  return true
}

/** 判断两份红笔标注列表是否完全一致，避免映射回传后重复派发无意义装饰刷新。 */
function sameAnnotationList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x.id !== y.id ||
      x.kind !== y.kind ||
      x.from !== y.from ||
      x.to !== y.to ||
      x.quote !== y.quote ||
      x.replacement !== y.replacement ||
      x.note !== y.note
    ) {
      return false
    }
  }
  return true
}

/** 沿用文件前部第一处缩进的写法，没有缩进时用 4 个空格。 */
function detectIndent(content) {
  let scanned = 0
  for (const line of content.iterLines()) {
    if (++scanned > MAX_INDENT_SCAN_LINES) break
    const indent = /^(\t| {2,8})\S/.exec(line.slice(0, 16))
    if (indent) return indent[1]
  }
  return '    '
}

/**
 * 编辑状态（光标、撤销记录、滚动位置）都留在本模块里，文档数据里不放。
 * copy(text) 写入剪贴板；onCursor 在光标或内容变化后收到位置和字数。
 */
export function createEditor(parent, { workspace, copy, onCursor, onError, onOpenLink, onAnnotationAction, onAnnotationsMapped, getShortcutHint }) {
  const languageSlot = new Compartment()
  const heavySlot = new Compartment()
  const wrapSlot = new Compartment()
  const gutterSlot = new Compartment()
  const pairSlot = new Compartment()
  const sessions = new Map()
  let current = null
  let preferences = {}
  let prefsVersion = 0
  let measureRaf = 0

  const heavyExtensions = [
    bracketMatching(),
    highlightSelectionMatches(),
    fencedCode(copy),
    markdownDecorations(),
  ]

  const heavyExtensionFor = (doc) => (doc && doc.content.length <= MAX_HIGHLIGHT_LENGTH ? heavyExtensions : [])
  const wrapExtensionFor = (doc) => (preferences.wrap && !isMegaSingleLine(doc) ? EditorView.lineWrapping : [])
  const gutterExtensionFor = () => (preferences.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [])
  const pairExtensionFor = () =>
    preferences.autoPair !== false ? [smartPairing(), closeBrackets(), keymap.of(closeBracketsKeymap)] : []

  const baseExtensions = [
    history(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    EditorState.allowMultipleSelections.of(true),
    EditorState.phrases.of(phrases),
    indentOnInput(),
    smartInput(),
    highlightActiveLine(),
    syntaxHighlighting(highlightStyle),
    searchPanel(),
    editorLinks({ onOpenLink, isMarkdown: () => current?.language === MARKDOWN }),
    redPenExtension({ copy, onAnnotationAction, getShortcutHint }),
    EditorView.contentAttributes.of({ 'aria-label': '正文' }),
    keymap.of([
      { key: 'Tab', run: insertIndent, shift: indentLess },
      { key: 'F3', run: findNext, shift: findPrevious, scope: 'editor search-panel', preventDefault: true },
      { key: 'Escape', run: closeSearchPanel, scope: 'editor search-panel' },
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    EditorView.updateListener.of((update) => {
      const session = sessions.get(current)
      if (!session) return
      session.state = update.state
      if (update.docChanged) {
        workspace.update(current, { content: update.state.doc })
      }
      const annotationTracked =
        update.docChanged ||
        update.transactions.some((tr) =>
          tr.effects.some((effect) => effect.is(removeAnnotationEffect) || effect.is(restoreAnnotationsEffect)),
        )
      if (annotationTracked) {
        const prevAnnotations = update.startState.field(redPenState, false)
        const nextAnnotations = update.state.field(redPenState, false)
        if (prevAnnotations !== nextAnnotations && nextAnnotations) {
          session.annotations = nextAnnotations
          onAnnotationsMapped?.(current, nextAnnotations)
        }
      }
      if (update.docChanged || update.selectionSet) reportCursor()
    }),
  ]

  const view = new EditorView({ parent })

  /** 在下一帧触发一次行高与行号槽重测，防止百兆文件软折行与字体就绪后行号错位重叠。 */
  const scheduleMeasure = () => {
    if (typeof requestAnimationFrame !== 'function') {
      view.requestMeasure()
      return
    }
    if (measureRaf) cancelAnimationFrame(measureRaf)
    measureRaf = requestAnimationFrame(() => {
      measureRaf = 0
      view.requestMeasure()
    })
  }

  if (typeof document !== 'undefined' && document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      if (current) scheduleMeasure()
    })
  }

  const preferenceEffects = (doc = current) => [
    heavySlot.reconfigure(heavyExtensionFor(doc)),
    wrapSlot.reconfigure(wrapExtensionFor(doc)),
    gutterSlot.reconfigure(gutterExtensionFor()),
    pairSlot.reconfigure(pairExtensionFor()),
  ]

  function reportCursor() {
    const { doc, selection } = view.state
    const { head } = selection.main
    const line = doc.lineAt(head)
    const selected = selection.ranges.reduce((sum, range) => sum + range.to - range.from, 0)
    onCursor({ line: line.number, column: head - line.from + 1, selected, total: doc.length })
  }

  /** 按文档现有内容与当前偏好直接建好编辑状态，避免挂载后再切折行/行号造成大文件行号槽错位。 */
  function openSession(doc) {
    const prev = sessions.get(doc)
    const prevAnnotations = prev?.annotations ?? []
    let state = EditorState.create({
      doc: doc.content,
      extensions: [
        languageSlot.of([]),
        heavySlot.of(heavyExtensionFor(doc)),
        wrapSlot.of(wrapExtensionFor(doc)),
        gutterSlot.of(gutterExtensionFor()),
        pairSlot.of(pairExtensionFor()),
        baseExtensions,
        indentUnit.of(detectIndent(doc.content)),
        EditorState.readOnly.of(doc.lossy),
      ],
    })
    if (prevAnnotations.length) {
      state = state.update({ effects: setAnnotationsEffect.of(prevAnnotations) }).state
    }
    sessions.set(doc, {
      state,
      scroll: null,
      scrollTop: 0,
      pendingScrollTop: null,
      pendingScrollCursor: null,
      prefsVersion,
      annotations: state.field(redPenState, false) ?? [],
    })
  }

  function show(doc) {
    if (current && current !== doc) {
      const prev = sessions.get(current)
      if (prev) {
        prev.scroll = view.scrollSnapshot()
        prev.scrollTop = view.scrollDOM.scrollTop
      }
    }
    current = doc
    const session = sessions.get(doc)
    const { state, scroll } = session
    view.setState(state)

    const effects = []
    if (session.prefsVersion !== prefsVersion) {
      effects.push(...preferenceEffects(doc))
      session.prefsVersion = prefsVersion
    }
    if (session.pendingScrollCursor != null) {
      effects.push(EditorView.scrollIntoView(session.pendingScrollCursor, { y: 'center' }))
      session.pendingScrollCursor = null
    } else if (scroll && session.pendingScrollTop == null) {
      effects.push(scroll)
    }
    if (effects.length) view.dispatch({ effects })

    if (session.pendingScrollTop != null) {
      const targetScroll = session.pendingScrollTop
      session.pendingScrollTop = null
      const applyScroll = () => {
        if (current !== doc) return
        view.scrollDOM.scrollTop = targetScroll
        view.requestMeasure()
      }
      applyScroll()
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(applyScroll)
    } else {
      scheduleMeasure()
    }
    reportCursor()
  }

  /** 语言包按需下载，加载完成时文档可能已关闭或换了语言，以最后一次为准。 */
  async function loadLanguage(doc) {
    const { language } = doc
    try {
      const support = shouldHighlight(doc) ? await findLanguage(language).load() : []
      const session = sessions.get(doc)
      if (!session || doc.language !== language) return
      const effects = languageSlot.reconfigure(support)
      if (doc === current) view.dispatch({ effects })
      else session.state = session.state.update({ effects }).state
    } catch (cause) {
      onError(new Error(`无法加载 ${language} 的语法高亮，已按纯文本显示。`, { cause }))
    }
  }

  workspace.on('add', (doc) => {
    openSession(doc)
    loadLanguage(doc)
  })
  workspace.on('activate', show)
  workspace.on('remove', (doc) => {
    const removed = sessions.get(doc)
    if (removed) {
      removed.state = null
      removed.scroll = null
      removed.annotations = null
    }
    sessions.delete(doc)
    // 立即清空 EditorView 当前引用，避免关闭百兆大文档后旧 EditorState 与撤销历史滞留内存。
    if (current === doc) {
      current = null
      view.setState(EditorState.create())
    }
  })
  workspace.on('change', (doc, changed) => {
    // 内容不是从编辑区改的（如换编码重新读取），需要重建编辑状态。
    if (changed.content && changed.content !== sessions.get(doc).state.doc) {
      openSession(doc)
      // 必须先显示再加载语言，否则加载时的刷新会用旧内容盖掉新状态。
      if (doc === current) show(doc)
      loadLanguage(doc)
    } else if ('language' in changed) loadLanguage(doc)
  })

  return {
    focus: () => view.focus(),
    /** 字体换好后重新测量字宽与光标位置。 */
    remeasure: scheduleMeasure,
    openSearch: (withReplace) => openSearch(view, withReplace),
    selectNextOccurrence: () => selectNextOccurrence(view),

    /** 当前文档总行数。 */
    lineCount: () => view.state.doc.lines || 1,

    /** 跳转到指定行与列（自动夹取到合法范围），居中滚动并聚焦编辑区。 */
    goToLine(lineNumber, column = 1) {
      const { doc } = view.state
      const targetLine = Math.min(doc.lines, Math.max(1, Math.trunc(Number(lineNumber) || 1)))
      const line = doc.line(targetLine)
      const targetColumn = Math.min(line.length + 1, Math.max(1, Math.trunc(Number(column) || 1)))
      const pos = line.from + targetColumn - 1
      view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: 'center' }),
      })
      view.focus()
    },

    /** 设置指定文档的红笔标注列表，活动文档立即刷新装饰。 */
    setAnnotations(doc, list) {
      const target = doc ?? current
      const session = sessions.get(target)
      if (!session) return
      const next = Array.isArray(list) ? list : []
      const state = target === current ? view.state : session.state
      const existing = state.field(redPenState, false) ?? []
      if (sameAnnotationList(existing, next)) return
      const effects = setAnnotationsEffect.of(next)
      if (target === current) {
        view.dispatch({ effects })
        session.annotations = view.state.field(redPenState, false) ?? []
      } else {
        session.state = session.state.update({ effects }).state
        session.annotations = session.state.field(redPenState, false) ?? []
      }
    },

    /** 读取指定文档（默认当前文档）的红笔标注列表。 */
    getAnnotations(doc = current) {
      const session = sessions.get(doc)
      if (!session) return []
      return session.state.field(redPenState, false) ?? session.annotations ?? []
    },

    /** 获取当前主选区范围与选中文本。 */
    getSelection() {
      const { main } = view.state.selection
      return {
        from: main.from,
        to: main.to,
        text: main.empty ? '' : view.state.sliceDoc(main.from, main.to),
        empty: main.empty,
      }
    },

    /** 获取非空主选区在视口内的锚定包围盒，供划词红笔浮条定位。 */
    getSelectionAnchorRect() {
      const { main } = view.state.selection
      if (main.empty) return null
      const startRect = view.coordsAtPos(main.from)
      const endRect = view.coordsAtPos(main.to)
      if (!startRect && !endRect) return null
      const a = startRect ?? endRect
      const b = endRect ?? startRect
      return {
        left: Math.min(a.left, b.left),
        right: Math.max(a.right, b.right),
        top: Math.min(a.top, b.top),
        bottom: Math.max(a.bottom, b.bottom),
      }
    },

    /** 选中并居中滚动到指定字符区间，用于红笔标注列表跳转。 */
    selectRange(from, to) {
      const len = view.state.doc.length
      const start = Math.max(0, Math.min(len, Math.trunc(Number(from) || 0)))
      const end = Math.max(start, Math.min(len, Math.trunc(Number(to) || start)))
      view.dispatch({
        selection: EditorSelection.range(start, end),
        effects: EditorView.scrollIntoView(start, { y: 'center' }),
      })
      view.focus()
    },

    /** 将指定区间正文替换为建议文本（可在同一次事务内原子移除标注并支持 Ctrl+Z/Y 撤销重做），用于红笔“采纳更改”。 */
    replaceRange(from, to, text, { removeAnnotationId = null, focus = true } = {}) {
      if (view.state.readOnly) return false
      const len = view.state.doc.length
      const start = Math.max(0, Math.min(len, Math.trunc(Number(from) || 0)))
      const end = Math.max(start, Math.min(len, Math.trunc(Number(to) || start)))
      const insert = String(text ?? '')
      const effects = removeAnnotationId ? [removeAnnotationEffect.of(removeAnnotationId)] : []
      view.dispatch({
        changes: { from: start, to: end, insert },
        selection: { anchor: start + insert.length },
        ...(effects.length ? { effects } : {}),
        annotations: isolateHistory.of('full'),
        scrollIntoView: true,
        userEvent: 'input.redpen',
      })
      if (focus && !current?.reading) view.focus()
      return true
    },

    /** 在既有编辑状态上直接提交局部改动（保留撤销栈、光标与滚动位置，绝不重建 session）。 */
    applyTextEdit(doc, { from, to, insert }, { userEvent = 'input.task', isolate = true } = {}) {
      const target = doc ?? current
      const session = sessions.get(target)
      if (!session) return false
      const state = target === current ? view.state : session.state
      if (!state || state.readOnly) return false
      const len = state.doc.length
      const start = Math.max(0, Math.min(len, Math.trunc(Number(from) || 0)))
      const end = Math.max(start, Math.min(len, Math.trunc(Number(to) || start)))
      const text = String(insert ?? '')
      const spec = {
        changes: { from: start, to: end, insert: text },
        ...(isolate ? { annotations: isolateHistory.of('full') } : {}),
        userEvent,
      }
      if (target === current) {
        view.dispatch(spec)
        return true
      }
      const tr = state.update(spec)
      session.state = tr.state
      workspace.update(target, { content: tr.state.doc })
      const prevAnnotations = state.field(redPenState, false)
      const nextAnnotations = tr.state.field(redPenState, false)
      if (prevAnnotations !== nextAnnotations && nextAnnotations) {
        session.annotations = nextAnnotations
        onAnnotationsMapped?.(target, nextAnnotations)
      }
      return true
    },

    /** 读取指定文档的光标偏移与滚动位置，用于会话持久化。 */
    getViewState(doc = current) {
      const target = doc ?? current
      const session = sessions.get(target)
      if (!session) return { cursor: 0, scrollTop: 0 }
      const state = target === current ? view.state : session.state
      const cursor = state?.selection?.main?.head ?? 0
      const rawScroll = target === current ? view.scrollDOM.scrollTop : (session.scrollTop ?? 0)
      return {
        cursor,
        scrollTop: Number.isFinite(rawScroll) && rawScroll > 0 ? Math.round(rawScroll) : 0,
      }
    },

    /** 恢复指定文档的光标偏移与滚动位置（自动夹取到文档边界）。 */
    restoreViewState(doc, { cursor = 0, scrollTop = 0 } = {}) {
      const target = doc ?? current
      const session = sessions.get(target)
      if (!session) return
      const state = target === current ? view.state : session.state
      if (!state) return
      const len = state.doc.length
      const clampedCursor = Math.max(0, Math.min(len, Math.trunc(Number(cursor) || 0)))
      const clampedScroll = Number.isFinite(Number(scrollTop)) && Number(scrollTop) > 0 ? Math.round(Number(scrollTop)) : 0
      session.scrollTop = clampedScroll
      session.scroll = null

      if (target === current) {
        const effects =
          clampedScroll <= 0 && clampedCursor > 0
            ? [EditorView.scrollIntoView(clampedCursor, { y: 'center' })]
            : []
        view.dispatch({
          selection: { anchor: clampedCursor },
          ...(effects.length ? { effects } : {}),
        })
        if (clampedScroll > 0) {
          const applyScroll = () => {
            if (current !== target) return
            view.scrollDOM.scrollTop = clampedScroll
            view.requestMeasure()
          }
          applyScroll()
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(applyScroll)
        }
        return
      }

      session.state = state.update({ selection: { anchor: clampedCursor } }).state
      session.pendingScrollTop = clampedScroll > 0 ? clampedScroll : null
      session.pendingScrollCursor = clampedScroll <= 0 && clampedCursor > 0 ? clampedCursor : null
    },

    /** 当前滚动到了全文的几成，取值 0 到 1。 */
    scrollProgress() {
      const { scrollTop, scrollHeight, clientHeight } = view.scrollDOM
      return scrollTop / Math.max(1, scrollHeight - clientHeight)
    },

    setPreferences(next) {
      preferences = next
      prefsVersion++
      if (current) {
        view.dispatch({ effects: preferenceEffects(current) })
        const session = sessions.get(current)
        if (session) session.prefsVersion = prefsVersion
      }
      view.requestMeasure()
      scheduleMeasure()
    },
  }
}
