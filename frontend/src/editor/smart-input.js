// 本模块负责编辑器的智能输入辅助：括号与反引号配对/选区包裹（含输入法防撞车与动态开关）、三反引号围栏补全、Markdown 粘贴链接两步撤销、以及任务列表回车续行。
import { isolateHistory } from '@codemirror/commands'
import { language, syntaxTree } from '@codemirror/language'
import { EditorSelection, MapMode, Prec, RangeSet, RangeValue, StateEffect, StateField, Transaction } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'

const MARKDOWN_LANGUAGE = 'markdown'
export const COMPOSITION_GRACE_MS = 30

const COMMON_WRAP_PAIRS = {
  '(': ')',
  '[': ']',
  '{': '}',
  '"': '"',
  "'": "'",
  '`': '`',
}

const MARKDOWN_WRAP_PAIRS = {
  '*': '*',
  '~': '~',
}

const FENCE_LINE_RE = /^(\s*(?:>\s*)*)(`{3,}|~{3,})(.*)$/
const TWO_BACKTICKS_PREFIX_RE = /^(\s*(?:>\s*)*)``$/
const URL_RE = /^(?:https?:\/\/|mailto:)[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*$/i
const SCHEME_URL_RE = /^(?:https?:\/\/|mailto:)/i
const ASCII_WORD_RE = /[A-Za-z0-9_]/
const NON_LINK_NODES = new Set(['FencedCode', 'InlineCode', 'CodeText', 'URL', 'Autolink', 'Link', 'Image'])

const TASK_EMPTY_RE = /^((?:[ \t]*>[ \t]?)+)?([ \t]*)([-*+]|\d+[.)])([ \t]+\[[ xX]\][ \t]*)$/
const TASK_ITEM_RE = /^(\s*(?:>\s*)*)([-*+]|(\d+)([.)]))(\s+)\[[ xX]\](\s+)(.*)$/
const LIST_EMPTY_RE = /^((?:[ \t]*>[ \t]?)+)?([ \t]*)([-*+]|\d+[.)])([ \t]+)$/
const LIST_PREFIX_RE = /^((?:[ \t]*>[ \t]?)+)?([ \t]*)(?:[-*+]|\d+[.)])[ \t]+/

const markBacktickEffect = StateEffect.define({
  map(pos, mapping) {
    const mapped = mapping.mapPos(pos, -1, MapMode.TrackAfter)
    return mapped == null ? undefined : mapped
  },
})

const backtickMarker = new (class extends RangeValue {})()
backtickMarker.startSide = 1
backtickMarker.endSide = -1

/** 追踪自动补全的闭合反引号位置，支持顺手越过闭合反引号与三反引号状态迁移。 */
const autoBacktickState = StateField.define({
  create: () => RangeSet.empty,
  update(value, tr) {
    value = value.map(tr.changes)
    if (tr.selection) {
      const line = tr.state.doc.lineAt(tr.selection.main.head)
      value = value.update({ filter: (from) => from >= line.from && from <= line.to })
    }
    for (const effect of tr.effects) {
      if (effect.is(markBacktickEffect)) {
        value = value.update({ add: [backtickMarker.range(effect.value, effect.value + 1)] })
      }
    }
    return value
  },
})

const isMarkdown = (state) => state.facet(language)?.name === MARKDOWN_LANGUAGE

/** 判断光标位置是否处于未声明代码括号规则的正文区（Markdown 正文或纯文本）。 */
const isProseContext = (state, pos) => state.languageDataAt('closeBrackets', pos).length === 0

function hasAutoBacktickAt(state, pos) {
  const field = state.field(autoBacktickState, false)
  if (!field) return false
  let found = false
  field.between(pos, pos + 1, (from) => {
    if (from === pos) found = true
  })
  return found
}

/** 扫描到目标行之前的围栏状态；返回非空对象表示当前正处于未闭合代码块内。 */
function openFenceBefore(doc, lineNumber) {
  let open = null
  for (let n = 1; n < lineNumber; n++) {
    const match = FENCE_LINE_RE.exec(doc.line(n).text)
    if (!match) continue
    const [, prefix, fence, rest] = match
    if (!open) {
      if (fence[0] === '`' && rest.includes('`')) continue
      open = { prefix: prefix.trimEnd(), char: fence[0], len: fence.length }
    } else if (
      prefix.trimEnd() === open.prefix &&
      fence[0] === open.char &&
      fence.length >= open.len &&
      rest.trim() === ''
    ) {
      open = null
    }
  }
  return open
}

/** 检查目标行下方是否存在孤立未配对的闭合围栏（避免在已有闭合围栏上方重复生成）。 */
function hasDanglingClosingFenceBelow(doc, lineNumber, prefix, fenceChar, fenceLen) {
  const normalizedPrefix = prefix.trimEnd()
  let open = null
  for (let n = lineNumber + 1; n <= doc.lines; n++) {
    const match = FENCE_LINE_RE.exec(doc.line(n).text)
    if (!match) continue
    const [, linePrefix, fence, rest] = match
    const samePrefix = linePrefix.trimEnd() === normalizedPrefix
    if (!open) {
      // 紧跟其后出现裸闭合围栏且未闭合，说明下方已有配对尾栏或残缺围栏。
      if (samePrefix && fence[0] === fenceChar && fence.length >= fenceLen && rest.trim() === '') {
        let closedBelow = false
        for (let k = n + 1; k <= doc.lines; k++) {
          const next = FENCE_LINE_RE.exec(doc.line(k).text)
          if (next && next[1].trimEnd() === normalizedPrefix && next[2][0] === fenceChar && next[2].length >= fence.length && next[3].trim() === '') {
            closedBelow = true
            break
          }
        }
        if (!closedBelow) return true
      }
      if (fence[0] === '`' && rest.includes('`')) continue
      open = { prefix: linePrefix.trimEnd(), char: fence[0], len: fence.length }
    } else if (
      linePrefix.trimEnd() === open.prefix &&
      fence[0] === open.char &&
      fence.length >= open.len &&
      rest.trim() === ''
    ) {
      open = null
    }
  }
  return false
}

/** 判断指定行本身是否为对应前缀和围栏字符的闭合围栏行。 */
function isClosingFenceLine(text, prefix, fenceChar, fenceLen) {
  const match = FENCE_LINE_RE.exec(text)
  if (!match) return false
  return (
    match[1].trimEnd() === prefix.trimEnd() &&
    match[2][0] === fenceChar &&
    match[2].length >= fenceLen &&
    match[3].trim() === ''
  )
}

/**
 * 检查下方是否存在属于当前开围栏的闭合围栏行：
 * 若先遇到另一段带语言名或其他开围栏，立即判定当前围栏未闭合；
 * 若下方仅为已成对闭合的无语言代码块，也不误将其首栏当成当前围栏结尾。
 */
function hasClosingFenceBelow(doc, lineNumber, prefix, fenceChar, fenceLen) {
  const normalizedPrefix = prefix.trimEnd()
  for (let n = lineNumber + 1; n <= doc.lines; n++) {
    const match = FENCE_LINE_RE.exec(doc.line(n).text)
    if (!match) continue
    const [, linePrefix, fence, rest] = match
    if (linePrefix.trimEnd() !== normalizedPrefix) continue
    if (fence[0] === '`' && rest.includes('`')) continue

    const isBareCloser = fence[0] === fenceChar && fence.length >= fenceLen && rest.trim() === ''
    if (!isBareCloser) return false

    // 确认该裸闭合围栏之后的围栏成对平衡，才视为当前围栏的对应结尾。
    let open = null
    for (let k = n + 1; k <= doc.lines; k++) {
      const next = FENCE_LINE_RE.exec(doc.line(k).text)
      if (!next) continue
      const [, nextPrefix, nextFence, nextRest] = next
      if (nextPrefix.trimEnd() !== normalizedPrefix) continue
      if (!open) {
        if (nextFence[0] === '`' && nextRest.includes('`')) continue
        open = { char: nextFence[0], len: nextFence.length }
      } else if (nextFence[0] === open.char && nextFence.length >= open.len && nextRest.trim() === '') {
        open = null
      }
    }
    return open === null
  }
  return false
}

/** 计算缩进空白对应的视觉列宽（制表符按 4 列对齐）。 */
function indentColumns(str) {
  let cols = 0
  for (let i = 0; i < str.length; i++) {
    cols += str[i] === '\t' ? 4 - (cols % 4) : 1
  }
  return cols
}

/** 计算空子列表项按回车回退一级后的缩进：优先对齐上方最近的浅一层列表项，否则回退一个缩进台阶。 */
function previousListIndent(doc, lineNumber, quotePrefix, indent) {
  const curCols = indentColumns(indent)
  const normQuote = quotePrefix.trimEnd()
  for (let n = lineNumber - 1; n >= 1; n--) {
    const text = doc.line(n).text
    if (!text.trim()) continue
    const m = LIST_PREFIX_RE.exec(text)
    if (!m) {
      const qm = /^((?:[ \t]*>[ \t]?)+)?([ \t]*)/.exec(text)
      if (qm && (qm[1] ?? '').trimEnd() === normQuote && indentColumns(qm[2]) < curCols) break
      continue
    }
    if ((m[1] ?? '').trimEnd() !== normQuote) continue
    if (indentColumns(m[2]) < curCols) return m[2]
  }
  if (indent.endsWith('\t')) return indent.slice(0, -1)
  const step = indent.length >= 4 && indent.length % 4 === 0 ? 4 : 2
  return indent.slice(0, Math.max(0, indent.length - step))
}

/** 判断指定行在 Markdown 语法树中是否确实处于列表项内，防止普通段落误删。 */
function isLineInList(state, line) {
  const tree = syntaxTree(state)
  if (tree.length < line.to) {
    if (line.number === 1) return true
    const prev = state.doc.line(line.number - 1).text
    return prev.trim() === '' || LIST_PREFIX_RE.test(prev)
  }
  for (let node = tree.resolveInner(line.to, -1); node; node = node.parent) {
    if (node.name === 'ListItem') return true
    if (node.name === 'Paragraph') return false
  }
  return false
}

/** 判断位置是否落在围栏代码块内（兼容尚未完全解析的语法树与直接行扫描）。 */
function isInsideFencedCode(state, pos) {
  const line = state.doc.lineAt(pos)
  if (openFenceBefore(state.doc, line.number)) return true
  for (let node = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
    if (node.name === 'FencedCode' || node.name === 'CodeText') return true
  }
  return false
}

/** 用指定开闭符号包裹所有非空选区，保持内部正文仍处于选中态以便连续按键叠加（如 * -> **）。 */
function wrapSelections(state, open, close) {
  const changes = state.changeByRange((range) => ({
    changes: [
      { from: range.from, insert: open },
      { from: range.to, insert: close },
    ],
    range: EditorSelection.range(range.anchor + open.length, range.head + open.length),
  }))
  return state.update(changes, { scrollIntoView: true, userEvent: 'input.type' })
}

/**
 * 处理单字符智能输入（选区包裹、Markdown/纯文本抑止单引号配对、反引号配对与三反引号围栏展开）。
 * 返回 Transaction 表示已接管；返回 null 则交由默认 closeBrackets 或浏览器输入处理。
 */
export function handleSmartInput(state, from, to, insert) {
  if (state.readOnly || insert.length !== 1) return null
  const { selection } = state
  const { main } = selection
  if (from !== main.from || to !== main.to) return null

  // 1. 非空选区包裹：所有文档支持括号/引号/反引号，Markdown 正文额外支持 * 与 ~。
  if (selection.ranges.every((range) => !range.empty)) {
    const commonClose = COMMON_WRAP_PAIRS[insert]
    if (commonClose) return wrapSelections(state, insert, commonClose)
    const mdClose = MARKDOWN_WRAP_PAIRS[insert]
    if (mdClose && isMarkdown(state) && selection.ranges.every((range) => !isInsideFencedCode(state, range.from))) {
      return wrapSelections(state, insert, mdClose)
    }
    return null
  }

  // 以下规则仅在单光标空选区且处于正文区（Markdown 正文或纯文本）生效。
  if (selection.ranges.length !== 1 || !main.empty) return null
  const pos = main.head
  if (!isProseContext(state, pos)) return null

  // 2. Markdown 与纯文本下禁止空光标自动补全单引号，避免 don't 变成 don''t。
  if (insert === "'") {
    return state.update(state.replaceSelection("'"), { scrollIntoView: true, userEvent: 'input.type' })
  }

  // 3. 反引号自动配对、顺手越过闭合反引号、以及行首三反引号围栏自动闭合。
  if (insert === '`') {
    const line = state.doc.lineAt(pos)
    const offset = pos - line.from
    const before = line.text.slice(0, offset)
    const after = line.text.slice(offset)
    const nextChar = after.charAt(0)
    const prevChar = before.slice(-1)

    // 3a. 行首已键入两个反引号 ``| 且后续为空白，键入第 3 个反引号时展开完整围栏代码块。
    const fencePrefixMatch = isMarkdown(state) ? TWO_BACKTICKS_PREFIX_RE.exec(before) : null
    if (
      fencePrefixMatch &&
      after.trim() === '' &&
      !openFenceBefore(state.doc, line.number) &&
      !hasDanglingClosingFenceBelow(state.doc, line.number, fencePrefixMatch[1], '`', 3)
    ) {
      const prefix = fencePrefixMatch[1]
      return state.update({
        changes: { from: pos, to: pos, insert: `\`\n${prefix}\`\`\`` },
        selection: EditorSelection.cursor(pos + 1),
        scrollIntoView: true,
        userEvent: 'input.type',
      })
    }

    // 3b. 光标紧邻自动生成的闭合反引号（含 `|` 键入第 2 个 ` 变 ``|，或 `code|` 越过闭合 `）。
    if (nextChar === '`' && (hasAutoBacktickAt(state, pos) || prevChar === '`')) {
      return state.update({
        changes: { from: pos, to: pos + 1, insert: '`' },
        selection: EditorSelection.cursor(pos + 1),
        scrollIntoView: true,
        userEvent: 'input.type',
      })
    }

    // 3c. 首枚反引号配对：允许紧跟中文或标点后配对，仅跳过英文单词内部或连续反引号后。
    if (prevChar !== '`' && !ASCII_WORD_RE.test(prevChar) && nextChar !== '`' && !ASCII_WORD_RE.test(nextChar)) {
      return state.update({
        changes: { from: pos, to: pos, insert: '``' },
        selection: EditorSelection.cursor(pos + 1),
        effects: markBacktickEffect.of(pos + 1),
        scrollIntoView: true,
        userEvent: 'input.type',
      })
    }
  }

  return null
}

/** 构造带输入法组字结束宽限期保护的 inputHandler（供 smartPairing 与单元测试共用）。 */
export function createPairingInputHandler({ getLastCompositionAt, now = () => performance.now() }) {
  return (view, from, to, insert) => {
    if (view.composing || view.compositionStarted || view.state.readOnly) return false
    // 输入法刚结束组字的 30ms 窗口内，跳过所有自动配对/选区包裹，并按原样落字以阻止后续 closeBrackets 重复补全。
    if (now() - getLastCompositionAt() < COMPOSITION_GRACE_MS) {
      if (insert.length === 1) {
        view.dispatch(view.state.update({
          changes: { from, to, insert },
          selection: EditorSelection.cursor(from + insert.length),
          scrollIntoView: true,
          userEvent: 'input.type',
        }))
        return true
      }
      return false
    }
    const tr = handleSmartInput(view.state, from, to, insert)
    if (!tr) return false
    view.dispatch(tr)
    return true
  }
}

/** 空光标位于一对反引号 `` `|` `` 中间时，按 Backspace 同步删除成对反引号。 */
export function handleBacktickBackspace(target) {
  if (!target || target.composing || target.compositionStarted) return false
  const { state, dispatch } = target
  if (state.readOnly) return false
  if (!state.selection.ranges.every((range) => range.empty)) return false
  const pos = state.selection.main.head
  if (!isProseContext(state, pos)) return false

  let matched = true
  const changes = state.changeByRange((range) => {
    const prev = state.sliceDoc(Math.max(0, range.head - 1), range.head)
    const next = state.sliceDoc(range.head, range.head + 1)
    const beforePrev = state.sliceDoc(Math.max(0, range.head - 2), Math.max(0, range.head - 1))
    if (prev === '`' && next === '`' && beforePrev !== '`') {
      return {
        changes: { from: range.head - 1, to: range.head + 1 },
        range: EditorSelection.cursor(range.head - 1),
      }
    }
    matched = false
    return { range }
  })
  if (!matched) return false
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'delete.backward' }))
  return true
}

/** 处理 Markdown 围栏首行末尾智能回车：下方已有闭合围栏则落到中间行，尚未闭合则顺手补全闭合围栏。 */
export function handleFenceEnter(target) {
  if (!target || target.composing || target.compositionStarted) return false
  const { state, dispatch } = target
  if (state.readOnly || !isMarkdown(state)) return false
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false

  const pos = state.selection.main.head
  const { doc } = state
  const line = doc.lineAt(pos)
  if (pos !== line.to) return false

  const fenceMatch = FENCE_LINE_RE.exec(line.text)
  if (!fenceMatch) return false
  const [, prefix, fence, info] = fenceMatch
  const isValidOpening = !(fence[0] === '`' && info.includes('`'))
  if (!isValidOpening || openFenceBefore(doc, line.number)) return false

  const nextLineText = line.number < doc.lines ? doc.line(line.number + 1).text : ''
  const hasNextClose = isClosingFenceLine(nextLineText, prefix, fence[0], fence.length)
  const hasAnyClose = hasNextClose || hasClosingFenceBelow(doc, line.number, prefix, fence[0], fence.length)
  const insert = hasAnyClose ? `\n${prefix}` : `\n${prefix}\n${prefix}${fence}`
  dispatch(state.update({
    changes: { from: pos, to: pos, insert },
    selection: EditorSelection.cursor(pos + 1 + prefix.length),
    scrollIntoView: true,
    userEvent: 'input',
  }))
  return true
}

/** 处理 Markdown 任务列表回车续行（重置勾选态与有序递增）以及空列表项逐级退格/退出。 */
export function handleListEnter(target) {
  if (!target || target.composing || target.compositionStarted) return false
  const { state, dispatch } = target
  if (state.readOnly || !isMarkdown(state)) return false
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false

  const pos = state.selection.main.head
  const line = state.doc.lineAt(pos)

  // 代码块内部交由默认缩进回车处理，不误触列表续行。
  if (isInsideFencedCode(state, pos)) return false

  const emptyTaskMatch = TASK_EMPTY_RE.exec(line.text)
  if (emptyTaskMatch && pos === line.to && isLineInList(state, line)) {
    const quotePrefix = emptyTaskMatch[1] ?? ''
    const [, , indent, marker, tail] = emptyTaskMatch
    const nextLine = indent
      ? `${quotePrefix}${previousListIndent(state.doc, line.number, quotePrefix, indent)}${marker}${tail}`
      : quotePrefix
    dispatch(state.update({
      changes: { from: line.from, to: line.to, insert: nextLine },
      selection: EditorSelection.cursor(line.from + nextLine.length),
      scrollIntoView: true,
      userEvent: 'input',
    }))
    return true
  }

  const taskMatch = TASK_ITEM_RE.exec(line.text)
  if (taskMatch) {
    const [full, prefix, marker, digits, punct, space1, , body] = taskMatch
    const markerEnd = line.from + full.length - body.length
    if (body.trim().length > 0 && pos >= markerEnd) {
      const nextMarker = digits ? `${Number(digits) + 1}${punct}` : marker
      const insert = `\n${prefix}${nextMarker}${space1}[ ] `
      dispatch(state.update({
        changes: { from: pos, to: pos, insert },
        selection: EditorSelection.cursor(pos + insert.length),
        scrollIntoView: true,
        userEvent: 'input',
      }))
      return true
    }
  }

  const emptyListMatch = LIST_EMPTY_RE.exec(line.text)
  if (emptyListMatch && pos === line.to && isLineInList(state, line)) {
    const quotePrefix = emptyListMatch[1] ?? ''
    const [, , indent, marker, space] = emptyListMatch
    const nextLine = indent
      ? `${quotePrefix}${previousListIndent(state.doc, line.number, quotePrefix, indent)}${marker}${space}`
      : quotePrefix
    dispatch(state.update({
      changes: { from: line.from, to: line.to, insert: nextLine },
      selection: EditorSelection.cursor(line.from + nextLine.length),
      scrollIntoView: true,
      userEvent: 'input',
    }))
    return true
  }

  return false
}

/** 合并围栏与列表智能回车，供测试与外部复用。 */
export function handleSmartEnter(target) {
  return handleFenceEnter(target) || handleListEnter(target)
}

/** 检查选区是否落在代码块、行内代码或已有链接/URL 节点内。 */
function rangeTouchesForbiddenNode(state, from, to) {
  const tree = syntaxTree(state)
  for (let node = tree.resolveInner(from, 1); node; node = node.parent) {
    if (NON_LINK_NODES.has(node.name)) return true
  }
  for (let node = tree.resolveInner(to, -1); node; node = node.parent) {
    if (NON_LINK_NODES.has(node.name)) return true
  }
  let blocked = false
  tree.iterate({
    from,
    to,
    enter: ({ name }) => {
      if (NON_LINK_NODES.has(name)) {
        blocked = true
        return false
      }
    },
  })
  return blocked
}

/**
 * 处理 Markdown 选中文本粘贴 URL 自动转为 [文本](URL)，并拆成两条独立撤销记录：
 * 首次 Ctrl+Z 退回裸链接，二次 Ctrl+Z 恢复原始选中文本。
 */
export function handleSmartPaste(view, event) {
  const { state } = view
  if (view.composing || state.readOnly || !isMarkdown(state)) return false
  if (!state.selection.ranges.every((range) => !range.empty)) return false

  const raw = event.clipboardData?.getData('text/plain')
  const pasted = raw?.trim() ?? ''
  if (!pasted || !URL_RE.test(pasted)) return false

  const selectedTexts = state.selection.ranges.map((range) => state.sliceDoc(range.from, range.to))
  const canWrap = state.selection.ranges.every((range, index) => {
    const text = selectedTexts[index]
    return (
      !text.includes('\n') &&
      !text.includes('\r') &&
      !SCHEME_URL_RE.test(text.trim()) &&
      !rangeTouchesForbiddenNode(state, range.from, range.to)
    )
  })

  event.preventDefault()

  // 不符合包裹条件（多行、已是 URL、位于代码块或行内代码内）时按普通文本替换，同时阻止内置 pasteURLAsLink 介入。
  if (!canWrap) {
    view.dispatch(state.replaceSelection(raw), { scrollIntoView: true, userEvent: 'input.paste' })
    return true
  }

  // 第 1 步（独立历史组）：将选区替换为裸 URL 并选中该 URL。
  const firstStep = state.changeByRange((range) => ({
    changes: { from: range.from, to: range.to, insert: pasted },
    range: EditorSelection.range(range.from, range.from + pasted.length),
  }))
  view.dispatch(state.update(firstStep, {
    scrollIntoView: true,
    annotations: [isolateHistory.of('full'), Transaction.userEvent.of('input.paste')],
  }))

  // 第 2 步（独立历史组）：把刚插入的 URL 包装为 [原文本](URL)，光标落在右括号之后。
  const midState = view.state
  let idx = 0
  const secondStep = midState.changeByRange((range) => {
    const wrapped = `[${selectedTexts[idx++]}](${pasted})`
    return {
      changes: { from: range.from, to: range.to, insert: wrapped },
      range: EditorSelection.cursor(range.from + wrapped.length),
    }
  })
  view.dispatch(midState.update(secondStep, {
    scrollIntoView: true,
    annotations: [isolateHistory.of('full'), Transaction.userEvent.of('input.paste')],
  }))
  return true
}

/** 创建可由 autoPair 偏好动态开关的括号/反引号/围栏自动配对扩展（含输入法防撞车保护）。 */
export function smartPairing() {
  let lastCompositionAt = -Infinity
  return [
    autoBacktickState,
    EditorView.domEventHandlers({
      compositionend() {
        lastCompositionAt = performance.now()
      },
    }),
    Prec.high(
      EditorView.inputHandler.of(
        createPairingInputHandler({ getLastCompositionAt: () => lastCompositionAt }),
      ),
    ),
    Prec.highest(
      keymap.of([
        { key: 'Enter', run: handleFenceEnter },
        { key: 'Backspace', run: handleBacktickBackspace },
      ]),
    ),
  ]
}

/** 创建常驻的 Markdown 智能辅助扩展（粘贴链接两步撤销与任务列表回车续行，不受 autoPair 开关影响）。 */
export function smartInput() {
  return [
    Prec.highest(
      keymap.of([
        { key: 'Enter', run: handleListEnter },
      ]),
    ),
    Prec.high(
      EditorView.domEventHandlers({
        paste: (event, view) => handleSmartPaste(view, event),
      }),
    ),
  ]
}
