// 本模块负责编辑区的红笔划线渲染、批注角标、文本编辑实时偏移映射及右键快捷菜单。
import { StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import { detachString, sanitizeAnnotation } from '../core/annotations.js'
import { openMenu } from '../ui/menu.js'

const MAX_MAPPED_QUOTE = 2000
const CONTEXT_SLICE = 24

export const setAnnotationsEffect = StateEffect.define()

const markPlain = Decoration.mark({ class: 'cm-redpen' })
const markWithNote = Decoration.mark({ class: 'cm-redpen cm-redpen-has-note' })

/** 规范化并按起始位置排序，保证列表与当前文档边界一致。 */
function normalizeList(doc, rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return []
  const len = doc.length
  const next = []
  for (const raw of rawList) {
    const item = sanitizeAnnotation(raw)
    if (!item || item.from >= len) continue
    const to = Math.min(len, item.to)
    if (to <= item.from) continue
    next.push(to === item.to ? item : { ...item, to })
  }
  next.sort((a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt)
  return next
}

/** 追踪当前文档红笔标注的 StateField，编辑正文时自动重算偏移并丢弃已被完全删空的标注。 */
export const redPenState = StateField.define({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setAnnotationsEffect)) {
        return normalizeList(tr.state.doc, effect.value)
      }
    }
    if (!tr.docChanged || !value.length) return value

    const { doc } = tr.state
    const len = doc.length
    let changed = false
    const mapped = []

    for (const item of value) {
      const nextFrom = tr.changes.mapPos(item.from, 1)
      const nextTo = tr.changes.mapPos(item.to, -1)
      if (nextTo <= nextFrom || nextFrom >= len) {
        changed = true
        continue
      }
      const clampedTo = Math.min(len, nextTo, nextFrom + MAX_MAPPED_QUOTE)
      const nextQuote = doc.sliceString(nextFrom, clampedTo)
      if (!nextQuote.trim()) {
        changed = true
        continue
      }
      if (nextFrom !== item.from || clampedTo !== item.to || nextQuote !== item.quote) {
        changed = true
        mapped.push({
          ...item,
          from: nextFrom,
          to: clampedTo,
          quote: detachString(nextQuote),
          prefix: detachString(doc.sliceString(Math.max(0, nextFrom - CONTEXT_SLICE), nextFrom)),
          suffix: detachString(doc.sliceString(clampedTo, Math.min(len, clampedTo + CONTEXT_SLICE))),
        })
      } else {
        mapped.push(item)
      }
    }

    if (!changed) return value
    mapped.sort((a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt)
    return mapped
  },
})

class NoteBadgeWidget extends WidgetType {
  constructor(annotation, onAnnotationAction) {
    super()
    this.annotation = annotation
    this.onAnnotationAction = onAnnotationAction
  }

  eq(other) {
    return other.annotation.id === this.annotation.id && other.annotation.note === this.annotation.note
  }

  toDOM() {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-redpen-badge'
    button.textContent = '✎'
    button.tabIndex = -1
    button.dataset.annotationId = this.annotation.id
    button.title = `查看或编辑批注：${this.annotation.note}`
    button.setAttribute('aria-label', '查看或编辑批注')
    button.onmousedown = (event) => event.preventDefault()
    button.onclick = (event) => {
      event.preventDefault()
      event.stopPropagation()
      this.onAnnotationAction?.({ action: 'edit', annotation: this.annotation })
    }
    return button
  }

  ignoreEvent() {
    return true
  }
}

/** 找出覆盖指定光标或与选区重叠的第一条红笔标注。 */
export function findAnnotationAt(list, from, to = from) {
  if (!Array.isArray(list) || !list.length) return null
  if (from === to) {
    return list.find((item) => from >= item.from && from <= item.to) ?? null
  }
  return list.find((item) => item.from < to && item.to > from) ?? null
}

/** 从红笔列表生成 CodeMirror 装饰集合（行内朱砂底色/下划线 + 批注角标）。 */
export function buildRedPenDecorations(list, onAnnotationAction) {
  if (!list.length) return Decoration.none
  const ranges = []
  for (const item of list) {
    const deco = item.note ? markWithNote : markPlain
    ranges.push(deco.range(item.from, item.to))
    if (item.note) {
      ranges.push(Decoration.widget({ widget: new NoteBadgeWidget(item, onAnnotationAction), side: 1 }).range(item.to))
    }
  }
  return Decoration.set(ranges, true)
}

/** 创建红笔标注扩展：渲染划线与角标，并在选中文本或既有红笔上提供右键快捷菜单。 */
export function redPenExtension({ copy, onAnnotationAction } = {}) {
  const decorations = EditorView.decorations.compute([redPenState], (state) =>
    buildRedPenDecorations(state.field(redPenState), onAnnotationAction),
  )

  const contextMenu = EditorView.domEventHandlers({
    contextmenu(event, view) {
      if (!onAnnotationAction) return false
      const list = view.state.field(redPenState, false) ?? []
      const sel = view.state.selection.main

      // 优先识别右键点击的批注角标，其次识别点击坐标所在红笔或当前非空选区。
      const badge = event.target?.closest?.('.cm-redpen-badge')
      let hit = badge?.dataset?.annotationId
        ? list.find((item) => item.id === badge.dataset.annotationId) ?? null
        : null

      if (!hit) {
        const clickPos = view.posAtCoords({ x: event.clientX, y: event.clientY })
        if (!sel.empty) {
          hit = findAnnotationAt(list, sel.from, sel.to)
        } else if (clickPos != null) {
          hit = findAnnotationAt(list, clickPos, clickPos)
        }
      }

      if (sel.empty && !hit) return false

      const items = []
      if (!sel.empty) {
        const selectedText = view.state.sliceDoc(sel.from, sel.to)
        if (copy) items.push({ label: '复制', hint: 'Ctrl+C', run: () => copy(selectedText) }, 'separator')
        items.push(
          {
            label: '红笔标注',
            hint: 'Ctrl+Shift+M',
            run: () => onAnnotationAction({ action: 'mark', range: { from: sel.from, to: sel.to } }),
          },
          {
            label: '红笔批注…',
            hint: 'Ctrl+Alt+M',
            run: () => onAnnotationAction({ action: 'note', range: { from: sel.from, to: sel.to } }),
          },
        )
      }
      if (hit) {
        if (items.length) items.push('separator')
        items.push(
          {
            label: hit.note ? '编辑批注…' : '添加批注…',
            hint: 'Ctrl+Alt+M',
            run: () => onAnnotationAction({ action: 'edit', annotation: hit }),
          },
          {
            label: '清除红笔标注',
            run: () => onAnnotationAction({ action: 'delete', annotation: hit }),
          },
        )
      }

      event.preventDefault()
      openMenu(view.dom, items, { point: { x: event.clientX, y: event.clientY } })
      return true
    },
  })

  return [redPenState, decorations, contextMenu]
}
