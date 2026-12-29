// 本模块封装 CodeMirror：每个文档一份编辑状态，全部共用一个编辑区；外部不直接接触 CodeMirror。
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from '@codemirror/commands'
import { bracketMatching, indentOnInput, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { closeSearchPanel, findNext, findPrevious, highlightSelectionMatches, selectNextOccurrence } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState } from '@codemirror/state'
import {
  EditorView, drawSelection, dropCursor, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { highlightStyle } from '../core/highlight.js'
import { findLanguage } from '../core/languages.js'
import { fencedCode } from './fences.js'
import { markdownDecorations } from './markdown-decorations.js'
import { redPenExtension, redPenState, setAnnotationsEffect } from './red-pen.js'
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
export function createEditor(parent, { workspace, copy, onCursor, onError, onAnnotationAction, onAnnotationsMapped }) {
  const languageSlot = new Compartment()
  const heavySlot = new Compartment()
  const wrapSlot = new Compartment()
  const gutterSlot = new Compartment()
  const pairSlot = new Compartment()
  const sessions = new Map()
  let current = null
  let preferences = {}

  const heavyExtensions = [
    bracketMatching(),
    highlightSelectionMatches(),
    fencedCode(copy),
    markdownDecorations(),
  ]

  const extensions = [
    languageSlot.of([]),
    heavySlot.of([]),
    wrapSlot.of([]),
    gutterSlot.of([]),
    pairSlot.of([]),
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
    redPenExtension({ copy, onAnnotationAction }),
    EditorView.contentAttributes.of({ 'aria-label': '正文' }),
    keymap.of([
      { key: 'Tab', run: insertIndent, shift: indentLess },
      { key: 'F3', run: findNext, shift: findPrevious, scope: 'editor search-panel', preventDefault: true },
      { key: 'Mod-d', run: selectNextOccurrence, preventDefault: true },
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

  const preferenceEffects = (doc = current) => [
    heavySlot.reconfigure(doc && doc.content.length <= MAX_HIGHLIGHT_LENGTH ? heavyExtensions : []),
    wrapSlot.reconfigure(preferences.wrap && !isMegaSingleLine(doc) ? EditorView.lineWrapping : []),
    gutterSlot.reconfigure(preferences.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
    pairSlot.reconfigure(preferences.autoPair !== false ? [smartPairing(), closeBrackets(), keymap.of(closeBracketsKeymap)] : []),
  ]

  function reportCursor() {
    const { doc, selection } = view.state
    const { head } = selection.main
    const line = doc.lineAt(head)
    const selected = selection.ranges.reduce((sum, range) => sum + range.to - range.from, 0)
    onCursor({ line: line.number, column: head - line.from + 1, selected, total: doc.length })
  }

  /** 按文档现有内容新建编辑状态，撤销记录从这里开始。 */
  function openSession(doc) {
    const prevAnnotations = sessions.get(doc)?.annotations ?? []
    let state = EditorState.create({
      doc: doc.content,
      extensions: [extensions, indentUnit.of(detectIndent(doc.content)), EditorState.readOnly.of(doc.lossy)],
    })
    if (prevAnnotations.length) {
      state = state.update({ effects: setAnnotationsEffect.of(prevAnnotations) }).state
    }
    sessions.set(doc, { state, scroll: null, annotations: state.field(redPenState, false) ?? [] })
  }

  function show(doc) {
    if (current && current !== doc) {
      const prev = sessions.get(current)
      if (prev) prev.scroll = view.scrollSnapshot()
    }
    current = doc
    const { state, scroll } = sessions.get(doc)
    view.setState(state)
    view.dispatch({ effects: [...preferenceEffects(doc), ...(scroll ? [scroll] : [])] })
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
    openSearch: (withReplace) => openSearch(view, withReplace),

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
      const effects = setAnnotationsEffect.of(Array.isArray(list) ? list : [])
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

    /** 当前滚动到了全文的几成，取值 0 到 1。 */
    scrollProgress() {
      const { scrollTop, scrollHeight, clientHeight } = view.scrollDOM
      return scrollTop / Math.max(1, scrollHeight - clientHeight)
    },

    setPreferences(next) {
      preferences = next
      if (current) view.dispatch({ effects: preferenceEffects(current) })
      view.requestMeasure()
    },
  }
}
