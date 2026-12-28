// 本模块负责编辑模式下的 Markdown 代码块：铺一层底色，并在首行最右侧放复制按钮。
import { syntaxTree } from '@codemirror/language'
import { Decoration, ViewPlugin, WidgetType } from '@codemirror/view'
import { copyButton } from '../ui/copy-button.js'

/** 找出范围内写完整的代码块，code 不含围栏和引用符号。 */
export function findFences(state, from, to, tree = syntaxTree(state)) {
  const fences = []
  tree.iterate({
    from,
    to,
    enter: ({ name, node }) => {
      // 还没写结尾围栏时，后面全文都会算进代码块，所以先不处理。
      if (name !== 'FencedCode' || node.getChildren('CodeMark').length < 2) return
      const code = node.getChildren('CodeText').map((part) => state.sliceDoc(part.from, part.to)).join('')
      fences.push({ from: node.from, to: node.to, code })
    },
  })
  return fences
}

class CopyWidget extends WidgetType {
  constructor(copy) {
    super()
    this.copy = copy
  }

  eq() {
    return true
  }

  toDOM(view) {
    // 点击时再定位，上方增删内容后仍能找到对应的代码块。
    const button = copyButton(() => {
      const line = view.state.doc.lineAt(view.posAtDOM(button))
      return findFences(view.state, line.from, line.to).at(-1)?.code
    }, this.copy)
    button.tabIndex = -1
    // 保住编辑区的光标和选区。
    button.onmousedown = (event) => event.preventDefault()
    return button
  }

  ignoreEvent() {
    return true
  }
}

const codeLine = Decoration.line({ class: 'code-line' })

export function fencedCode(copy) {
  const button = Decoration.widget({ widget: new CopyWidget(copy), side: 1 })

  const build = (view) => {
    const { doc } = view.state
    // 用 Map 去重：同一代码块可能跨越多个可见范围。
    const ranges = new Map()
    for (const visible of view.visibleRanges) {
      for (const fence of findFences(view.state, visible.from, visible.to)) {
        const first = doc.lineAt(fence.from)
        if (fence.code.trim()) ranges.set(`button ${first.to}`, button.range(first.to))
        const last = doc.lineAt(Math.min(fence.to, visible.to)).number
        for (let n = doc.lineAt(Math.max(fence.from, visible.from)).number; n <= last; n++) {
          const { from } = doc.line(n)
          ranges.set(`line ${from}`, codeLine.range(from))
        }
      }
    }
    return Decoration.set([...ranges.values()], true)
  }

  return ViewPlugin.define(
    (view) => ({
      decorations: build(view),
      update(update) {
        if (update.docChanged || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) {
          this.decorations = build(update.view)
        }
      },
    }),
    { decorations: (plugin) => plugin.decorations },
  )
}
