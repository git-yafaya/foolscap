// 本模块封装 CodeMirror：每个文档一份编辑状态，全部共用一个编辑区；外部不直接接触 CodeMirror。
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from '@codemirror/commands'
import { bracketMatching, indentOnInput, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { closeSearchPanel, findNext, findPrevious, highlightSelectionMatches, selectNextOccurrence } from '@codemirror/search'
import { Compartment, EditorState } from '@codemirror/state'
import {
  EditorView, drawSelection, dropCursor, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { highlightStyle } from '../core/highlight.js'
import { findLanguage } from '../core/languages.js'
import { fencedCode } from './fences.js'
import { markdownDecorations } from './markdown-decorations.js'
import { openSearch, searchPanel } from './search.js'
import { smartInput, smartPairing } from './smart-input.js'

const MAX_INDENT_SCAN_LINES = 200
export const MAX_HIGHLIGHT_LENGTH = 2_000_000

/** 超过 2 MB 的大文件关闭语法解析，避免打开 10 MB / 50 MB 文件时卡住界面。 */
export const shouldHighlight = (doc) => Boolean(doc.language) && doc.content.length <= MAX_HIGHLIGHT_LENGTH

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
    const indent = /^(\t| {2,8})\S/.exec(line)
    if (indent) return indent[1]
  }
  return '    '
}

/**
 * 编辑状态（光标、撤销记录、滚动位置）都留在本模块里，文档数据里不放。
 * copy(text) 写入剪贴板；onCursor 在光标或内容变化后收到位置和字数。
 */
export function createEditor(parent, { workspace, copy, onCursor, onError }) {
  const languageSlot = new Compartment()
  const wrapSlot = new Compartment()
  const gutterSlot = new Compartment()
  const pairSlot = new Compartment()
  const sessions = new Map()
  let current = null
  let preferences = {}

  const extensions = [
    languageSlot.of([]),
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
    bracketMatching(),
    smartInput(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    syntaxHighlighting(highlightStyle),
    searchPanel(),
    fencedCode(copy),
    markdownDecorations(),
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
      sessions.get(current).state = update.state
      if (update.docChanged) workspace.update(current, { content: update.state.doc })
      if (update.docChanged || update.selectionSet) reportCursor()
    }),
  ]

  const view = new EditorView({ parent })

  const preferenceEffects = () => [
    wrapSlot.reconfigure(preferences.wrap ? EditorView.lineWrapping : []),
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
    const state = EditorState.create({
      doc: doc.content,
      extensions: [extensions, indentUnit.of(detectIndent(doc.content)), EditorState.readOnly.of(doc.lossy)],
    })
    sessions.set(doc, { state, scroll: null })
  }

  function show(doc) {
    if (current && current !== doc) sessions.get(current).scroll = view.scrollSnapshot()
    current = doc
    const { state, scroll } = sessions.get(doc)
    view.setState(state)
    view.dispatch({ effects: [...preferenceEffects(), ...(scroll ? [scroll] : [])] })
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
  workspace.on('remove', (doc) => sessions.delete(doc))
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

    /** 当前滚动到了全文的几成，取值 0 到 1。 */
    scrollProgress() {
      const { scrollTop, scrollHeight, clientHeight } = view.scrollDOM
      return scrollTop / Math.max(1, scrollHeight - clientHeight)
    },

    setPreferences(next) {
      preferences = next
      if (current) view.dispatch({ effects: preferenceEffects() })
      view.requestMeasure()
    },
  }
}
