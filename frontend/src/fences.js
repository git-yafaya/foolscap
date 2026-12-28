// 本模块负责编辑模式下 Markdown 代码块的复制按钮，放在代码块首行的最右侧。
import { syntaxTree } from '@codemirror/language'
import { Decoration, ViewPlugin, WidgetType } from '@codemirror/view'
import { copyButton } from './ui.js'

/** 取出 pos 处代码块的代码，不含围栏和引用符号；不在代码块里时返回 null。 */
export function fencedCodeAt(state, pos, tree = syntaxTree(state)) {
  let node = tree.resolveInner(pos, 1)
  while (node && node.name !== 'FencedCode') node = node.parent
  return node && node.getChildren('CodeText').map(({ from, to }) => state.sliceDoc(from, to)).join('')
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
    const button = copyButton(() => fencedCodeAt(view.state, view.state.doc.lineAt(view.posAtDOM(button)).to - 1) ?? '', this.copy)
    button.tabIndex = -1
    // 保住编辑区的光标和选区。
    button.onmousedown = (event) => event.preventDefault()
    return button
  }

  ignoreEvent() {
    return true
  }
}

export function fenceCopyButtons(copy) {
  const button = Decoration.widget({ widget: new CopyWidget(copy), side: 1 })

  const build = (view) => {
    const positions = new Set()
    for (const { from, to } of view.visibleRanges) {
      syntaxTree(view.state).iterate({
        from,
        to,
        enter: (node) => {
          if (node.name === 'FencedCode') positions.add(view.state.doc.lineAt(node.from).to)
        },
      })
    }
    return Decoration.set([...positions].map((pos) => button.range(pos)), true)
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
