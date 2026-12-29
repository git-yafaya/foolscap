// 本模块负责编辑模式下的 Markdown 静态微渲染装饰：保留全部语法符号，同时按视口为各级标题、粗体、斜体、删除线、任务清单、引用、代码、图片与表格补充排版层次。
import { language, syntaxTree } from '@codemirror/language'
import { Decoration, ViewPlugin } from '@codemirror/view'

const MARKDOWN_LANGUAGE = 'markdown'
const CHECKED_TASK = /^\[[xX]\]$/
const HEADING_LEVEL = /^(?:ATX|Setext)Heading([1-6])$/

// 跳过嵌套代码与块级 HTML 子树，既节省遍历开销，也避免误命中子语言节点。
const SKIP_SUBTREES = new Set(['CodeText', 'HTMLBlock'])

const MARK_DECORATIONS = {
  InlineCode: Decoration.mark({ class: 'cm-md-inline-code' }),
  EmphasisMark: Decoration.mark({ class: 'cm-md-mark' }),
  StrikethroughMark: Decoration.mark({ class: 'cm-md-mark' }),
  SuperscriptMark: Decoration.mark({ class: 'cm-md-mark' }),
  SubscriptMark: Decoration.mark({ class: 'cm-md-mark' }),
  Superscript: Decoration.mark({ class: 'cm-md-sup' }),
  Subscript: Decoration.mark({ class: 'cm-md-sub' }),
  CodeMark: Decoration.mark({ class: 'cm-md-code-mark' }),
  CodeInfo: Decoration.mark({ class: 'cm-md-code-info' }),
  QuoteMark: Decoration.mark({ class: 'cm-md-quote-mark' }),
  ListMark: Decoration.mark({ class: 'cm-md-list-mark' }),
  LinkLabel: Decoration.mark({ class: 'cm-md-link-label' }),
  LinkTitle: Decoration.mark({ class: 'cm-md-link-title' }),
  TableDelimiter: Decoration.mark({ class: 'cm-md-table-delimiter' }),
}

const HEADING_MARKS = Object.fromEntries(
  [1, 2, 3, 4, 5, 6].map((level) => [
    String(level),
    Decoration.mark({ class: `cm-md-heading-mark cm-md-heading-mark-${level}` }),
  ]),
)
const HEADING_LINES = Object.fromEntries(
  [1, 2, 3, 4, 5, 6].map((level) => [
    String(level),
    Decoration.line({ class: `cm-md-h${level}-line` }),
  ]),
)

const strongMark = Decoration.mark({ class: 'cm-md-strong' })
const emphasisMark = Decoration.mark({ class: 'cm-md-emphasis' })
const strikeMark = Decoration.mark({ class: 'cm-md-strike' })
const htmlTagMark = Decoration.mark({ class: 'cm-md-html-tag' })
const quoteLine = Decoration.line({ class: 'cm-md-quote-line' })
const hrLine = Decoration.line({ class: 'cm-md-hr-line' })
const hrMark = Decoration.mark({ class: 'cm-md-hr' })
const tableHeaderLine = Decoration.line({ class: 'cm-md-table-header' })
const linkMark = Decoration.mark({ class: 'cm-md-link-mark' })
const imageMark = Decoration.mark({ class: 'cm-md-image' })
const imagePrefixMark = Decoration.mark({ class: 'cm-md-image-mark' })
const imageAltMark = Decoration.mark({ class: 'cm-md-image-alt' })
const taskTodoMark = Decoration.mark({ class: 'cm-md-task-todo' })
const taskDoneMark = Decoration.mark({ class: 'cm-md-task-done' })
const taskDoneTextMark = Decoration.mark({ class: 'cm-md-task-done-text' })

/** 取出包裹型行内语法（粗体/斜体/删除线）除去两端界定符后的正文区间，避免删除线或描边渗到符号上。 */
function innerRangeBetween(node, markName) {
  const marks = node.getChildren(markName)
  if (marks.length < 2) return null
  const start = marks[0].to
  const end = marks[marks.length - 1].from
  return start < end ? [start, end] : null
}

/** 为可见范围内的 Markdown 语法节点生成装饰集合，非 Markdown 或未解析的大文件直接返回空集。 */
export function buildMarkdownDecorations(state, visibleRanges, tree = syntaxTree(state)) {
  if (state.facet(language)?.name !== MARKDOWN_LANGUAGE || tree.length === 0) {
    return Decoration.none
  }

  const { doc } = state
  // 用 Map 去重，避免跨可见分段的节点重复挂载装饰。
  const ranges = new Map()
  const addMark = (key, deco, from, to) => {
    if (from < to) ranges.set(`${key}:${from}:${to}`, deco.range(from, to))
  }
  const addLine = (key, deco, lineFrom) => {
    ranges.set(`${key}:${lineFrom}`, deco.range(lineFrom))
  }

  for (const visible of visibleRanges) {
    if (visible.from >= visible.to) continue
    tree.iterate({
      from: visible.from,
      to: visible.to,
      enter: ({ name, from, to, node }) => {
        if (SKIP_SUBTREES.has(name)) return false

        // 行内 HTML 标签包一层极轻的半透明底色，内部标签/属性/引号交由 HTML 语法高亮着墨。
        if (name === 'HTMLTag') {
          addMark('html-tag', htmlTagMark, from, to)
          return false
        }

        const simpleMark = MARK_DECORATIONS[name]
        if (simpleMark) {
          addMark(name, simpleMark, from, to)
          return
        }

        const headingMatch = HEADING_LEVEL.exec(name)
        if (headingMatch) {
          const level = headingMatch[1]
          const lineDeco = HEADING_LINES[level]
          if (lineDeco) {
            // Setext 标题横跨两行，底线挂在末行避免把文字与下划线切开。
            const anchorPos = name.startsWith('Setext') ? Math.max(from, to - 1) : from
            addLine(`heading-line-${level}`, lineDeco, doc.lineAt(anchorPos).from)
          }
          return
        }

        if (name === 'HeaderMark') {
          const level = HEADING_LEVEL.exec(node.parent?.name ?? '')?.[1] ?? '1'
          addMark(`heading-mark-${level}`, HEADING_MARKS[level], from, to)
          return
        }

        if (name === 'StrongEmphasis') {
          const inner = innerRangeBetween(node, 'EmphasisMark')
          if (inner) addMark('strong', strongMark, inner[0], inner[1])
          return
        }

        if (name === 'Emphasis') {
          const inner = innerRangeBetween(node, 'EmphasisMark')
          if (inner) addMark('emphasis', emphasisMark, inner[0], inner[1])
          return
        }

        if (name === 'Strikethrough') {
          const inner = innerRangeBetween(node, 'StrikethroughMark')
          if (inner) addMark('strike', strikeMark, inner[0], inner[1])
          return
        }

        if (name === 'Blockquote') {
          const clampedFrom = Math.max(from, visible.from)
          const clampedTo = Math.min(to, visible.to)
          const endPos = clampedTo > clampedFrom && doc.lineAt(clampedTo).from === clampedTo ? clampedTo - 1 : clampedTo
          const first = doc.lineAt(clampedFrom).number
          const last = doc.lineAt(Math.max(clampedFrom, endPos)).number
          for (let lineNumber = first; lineNumber <= last; lineNumber++) {
            addLine('quote-line', quoteLine, doc.line(lineNumber).from)
          }
          return
        }

        if (name === 'HorizontalRule') {
          addLine('hr-line', hrLine, doc.lineAt(from).from)
          addMark('hr-mark', hrMark, from, to)
          return
        }

        if (name === 'TableHeader') {
          addLine('table-header', tableHeaderLine, doc.lineAt(from).from)
          return
        }

        if (name === 'Task') {
          const marker = node.getChild('TaskMarker')
          if (marker && CHECKED_TASK.test(state.sliceDoc(marker.from, marker.to)) && marker.to < to) {
            addMark('task-done-text', taskDoneTextMark, marker.to, to)
          }
          return
        }

        if (name === 'TaskMarker') {
          const marker = state.sliceDoc(from, to)
          const done = CHECKED_TASK.test(marker)
          addMark(done ? 'task-done' : 'task-todo', done ? taskDoneMark : taskTodoMark, from, to)
          return
        }

        if (name === 'Image') {
          addMark('image', imageMark, from, to)
          const marks = node.getChildren('LinkMark')
          const openMark = marks[0]
          const closeMark = marks[1]
          if (openMark) addMark('image-prefix', imagePrefixMark, openMark.from, openMark.to)
          if (openMark && closeMark && closeMark.from > openMark.to) {
            addMark('image-alt', imageAltMark, openMark.to, closeMark.from)
          }
          return
        }

        if (name === 'LinkMark') {
          // 图片起始标记 `![` 已单独突出显示，其余括号交由链接符号样式弱化。
          if (node.parent?.name === 'Image' && from === node.parent.from) return
          addMark('link-mark', linkMark, from, to)
        }
      },
    })
  }

  return ranges.size ? Decoration.set([...ranges.values()], true) : Decoration.none
}

/** 创建仅扫描可见视口的 Markdown 装饰插件。 */
export function markdownDecorations() {
  return ViewPlugin.define(
    (view) => ({
      decorations: buildMarkdownDecorations(view.state, view.visibleRanges),
      update(update) {
        if (
          update.docChanged ||
          update.viewportChanged ||
          syntaxTree(update.state) !== syntaxTree(update.startState)
        ) {
          this.decorations = buildMarkdownDecorations(update.state, update.view.visibleRanges)
        }
      },
    }),
    { decorations: (plugin) => plugin.decorations },
  )
}
