// 本模块封装 CodeMirror：每个文档一份编辑状态，全部共用一个编辑区。
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from '@codemirror/commands'
import {
  HighlightStyle, bracketMatching, indentOnInput, indentUnit, syntaxHighlighting,
} from '@codemirror/language'
import { closeSearchPanel, findNext, findPrevious, highlightSelectionMatches, selectNextOccurrence } from '@codemirror/search'
import { Compartment, EditorState } from '@codemirror/state'
import {
  EditorView, drawSelection, dropCursor, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { fenceCopyButtons } from './fences.js'
import { findLanguage } from './languages.js'
import { searchPanel } from './search.js'

export const highlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: 'var(--syntax-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.monospace], color: 'var(--syntax-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.escape], color: 'var(--syntax-number)' },
  { tag: [tags.function(tags.variableName), tags.propertyName, tags.labelName, tags.attributeName], color: 'var(--syntax-function)' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName, tags.special(tags.variableName)], color: 'var(--syntax-type)' },
  { tag: [tags.comment, tags.meta], color: 'var(--syntax-comment)' },
  { tag: tags.heading, color: 'var(--syntax-keyword)', fontWeight: '600' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: 'var(--syntax-function)', textDecoration: 'underline' },
  { tag: tags.invalid, color: 'var(--danger)' },
])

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

/** 沿用文件里第一处缩进的写法，没有缩进时用 4 个空格。 */
function detectIndent(content) {
  for (const line of content.iterLines()) {
    const indent = /^(\t| {2,8})\S/.exec(line)
    if (indent) return indent[1]
  }
  return '    '
}

/** onUpdate(doc) 在内容或光标变化后调用，copy(text) 写入剪贴板；编辑状态存放在 doc.state。 */
export function createEditor(parent, { onUpdate, copy }) {
  const languageSlot = new Compartment()
  const wrapSlot = new Compartment()
  const gutterSlot = new Compartment()
  let current = null
  let preferences = {}

  const preferenceEffects = () => [
    wrapSlot.reconfigure(preferences.wrap ? EditorView.lineWrapping : []),
    gutterSlot.reconfigure(preferences.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
  ]

  const extensions = [
    languageSlot.of([]),
    wrapSlot.of([]),
    gutterSlot.of([]),
    history(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    EditorState.allowMultipleSelections.of(true),
    EditorState.phrases.of(phrases),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    syntaxHighlighting(highlightStyle),
    searchPanel(),
    fenceCopyButtons(copy),
    EditorView.contentAttributes.of({ 'aria-label': '正文' }),
    keymap.of([
      { key: 'Tab', run: insertIndent, shift: indentLess },
      { key: 'F3', run: findNext, shift: findPrevious, scope: 'editor search-panel', preventDefault: true },
      { key: 'Mod-d', run: selectNextOccurrence, preventDefault: true },
      { key: 'Escape', run: closeSearchPanel, scope: 'editor search-panel' },
      ...closeBracketsKeymap,
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    EditorView.updateListener.of((update) => {
      current.state = update.state
      current.content = update.state.doc
      if (update.docChanged || update.selectionSet) onUpdate(current)
    }),
  ]

  const view = new EditorView({ parent })

  const apply = (doc, effects) => {
    if (doc === current) view.dispatch({ effects })
    else doc.state = doc.state.update({ effects }).state
  }

  return {
    view,

    /** 按文档现有内容新建编辑状态，撤销记录从这里开始。 */
    load(doc) {
      doc.state = EditorState.create({
        doc: doc.content,
        extensions: [extensions, indentUnit.of(detectIndent(doc.content)), EditorState.readOnly.of(doc.lossy)],
      })
      doc.scroll = null
      if (doc === current) this.show(doc)
    },

    show(doc) {
      if (current && current !== doc) current.scroll = view.scrollSnapshot()
      current = doc
      view.setState(doc.state)
      view.dispatch({ effects: [...preferenceEffects(), ...(doc.scroll ? [doc.scroll] : [])] })
    },

    setPreferences(next) {
      preferences = next
      if (current) view.dispatch({ effects: preferenceEffects() })
    },

    /** 语言包按需下载，加载完成时文档可能已换语言，以最后一次为准。 */
    async setLanguage(doc, name) {
      doc.language = name
      const support = name ? await findLanguage(name).load() : []
      if (doc.language === name) apply(doc, languageSlot.reconfigure(support))
    },
  }
}
