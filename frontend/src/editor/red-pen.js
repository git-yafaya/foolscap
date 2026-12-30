// 本模块负责编辑区的红笔校对渲染（划线 / 更改 / 备注）、行内角标、编辑实时偏移映射、撤销恢复及右键菜单。
import { invertedEffects } from '@codemirror/commands'
import { StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import { MAX_QUOTE_LENGTH, detachString, findAnnotationAt, sanitizeAnnotation } from '../core/annotations.js'
import { openMenu } from '../ui/menu.js'

export { findAnnotationAt }

const CONTEXT_SLICE = 24
const MAX_REPLACE_BADGE_CHARS = 18

export const setAnnotationsEffect = StateEffect.define()
export const removeAnnotationEffect = StateEffect.define()
export const restoreAnnotationsEffect = StateEffect.define()

const markLine = Decoration.mark({ class: 'cm-redpen cm-redpen-mark' })
const markReplace = Decoration.mark({ class: 'cm-redpen cm-redpen-replace' })
const markNote = Decoration.mark({ class: 'cm-redpen cm-redpen-note cm-redpen-has-note' })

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

/** 截断行内“建议改为”预览文字并压平换行，避免撑破编辑区单行高度。 */
function formatReplacementPreview(replacement) {
  const flat = String(replacement ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return flat.length > MAX_REPLACE_BADGE_CHARS ? `${flat.slice(0, MAX_REPLACE_BADGE_CHARS - 1)}…` : flat
}

/** 追踪当前文档红笔标注的 StateField，编辑正文时自动重算偏移，并通过增量 invertedEffects 接入撤销与重做栈。 */
export const redPenState = StateField.define({
  create: () => [],
  update(value, tr) {
    // 撤销/重做增量合并：先将当前列表随本次文本变更映射，再按序应用各条事务的局部恢复/移除/偏移还原，
    // 保留之后新增的标注、保留所有存活标注的最新备注/建议，且绝不复活用户手动删掉的标注。
    const restoreDeltas = []
    for (const effect of tr.effects) {
      if (effect.is(restoreAnnotationsEffect) && effect.value) {
        restoreDeltas.push(effect.value)
      }
    }
    if (restoreDeltas.length) {
      const { doc } = tr.state
      const len = doc.length
      const byId = new Map()

      for (const item of value) {
        if (!tr.docChanged) {
          byId.set(item.id, item)
          continue
        }
        const nextFrom = tr.changes.mapPos(item.from, 1)
        const nextTo = tr.changes.mapPos(item.to, -1)
        if (nextTo <= nextFrom || nextFrom >= len) continue
        const clampedTo = Math.min(len, nextTo, nextFrom + MAX_QUOTE_LENGTH)
        const nextQuote = doc.sliceString(nextFrom, clampedTo)
        if (!nextQuote.trim()) continue
        byId.set(item.id, {
          ...item,
          from: nextFrom,
          to: clampedTo,
          quote: detachString(nextQuote),
          prefix: detachString(doc.sliceString(Math.max(0, nextFrom - CONTEXT_SLICE), nextFrom)),
          suffix: detachString(doc.sliceString(clampedTo, Math.min(len, clampedTo + CONTEXT_SLICE))),
        })
      }

      for (const delta of restoreDeltas) {
        if (Array.isArray(delta)) {
          return normalizeList(doc, delta)
        }
        if (Array.isArray(delta.removeIds)) {
          for (const id of delta.removeIds) byId.delete(id)
        }
        if (Array.isArray(delta.restore)) {
          for (const raw of delta.restore) {
            const clean = sanitizeAnnotation(raw)
            if (clean && !byId.has(clean.id)) byId.set(clean.id, clean)
          }
        }
        if (Array.isArray(delta.positions)) {
          for (const pos of delta.positions) {
            const existing = byId.get(pos.id)
            if (!existing) continue
            byId.set(pos.id, { ...existing, from: pos.from, to: pos.to })
          }
        }
      }

      const merged = []
      for (const item of byId.values()) {
        const from = Math.max(0, Math.min(len, Math.trunc(Number(item.from) || 0)))
        const to = Math.max(0, Math.min(len, Math.trunc(Number(item.to) || 0), from + MAX_QUOTE_LENGTH))
        if (to <= from) continue
        const quote = doc.sliceString(from, to)
        if (!quote.trim()) continue
        const clean = sanitizeAnnotation({
          ...item,
          from,
          to,
          quote: detachString(quote),
          prefix: detachString(doc.sliceString(Math.max(0, from - CONTEXT_SLICE), from)),
          suffix: detachString(doc.sliceString(to, Math.min(len, to + CONTEXT_SLICE))),
        })
        if (clean) merged.push(clean)
      }
      merged.sort((a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt)
      return merged
    }

    let setList = null
    for (const effect of tr.effects) {
      if (effect.is(setAnnotationsEffect)) setList = effect.value
    }
    if (setList !== null) {
      return normalizeList(tr.state.doc, setList)
    }

    let removedIds = null
    for (const effect of tr.effects) {
      if (effect.is(removeAnnotationEffect) && effect.value) {
        if (!removedIds) removedIds = new Set()
        removedIds.add(effect.value)
      }
    }

    let base = value
    let changed = false
    if (removedIds && value.length) {
      base = value.filter((item) => !removedIds.has(item.id))
      if (base.length !== value.length) changed = true
    }

    if (!tr.docChanged) {
      return changed ? base : value
    }
    if (!base.length) return changed ? [] : value

    const { doc } = tr.state
    const len = doc.length
    const mapped = []

    for (const item of base) {
      const nextFrom = tr.changes.mapPos(item.from, 1)
      const nextTo = tr.changes.mapPos(item.to, -1)
      if (nextTo <= nextFrom || nextFrom >= len) {
        changed = true
        continue
      }
      const clampedTo = Math.min(len, nextTo, nextFrom + MAX_QUOTE_LENGTH)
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
  provide: () =>
    invertedEffects.of((tr) => {
      const prev = tr.startState.field(redPenState, false)
      const next = tr.state.field(redPenState, false)
      if (!prev || !next || prev === next) return []
      const tracked =
        tr.docChanged ||
        tr.effects.some((effect) => effect.is(removeAnnotationEffect) || effect.is(restoreAnnotationsEffect))
      if (!tracked) return []

      const prevById = new Map(prev.map((item) => [item.id, item]))
      const nextById = new Map(next.map((item) => [item.id, item]))
      const restore = []
      const positions = []
      const removeIds = []

      for (const item of prev) {
        const after = nextById.get(item.id)
        if (!after) {
          restore.push({ ...item })
        } else if (after.from !== item.from || after.to !== item.to) {
          positions.push({ id: item.id, from: item.from, to: item.to })
        }
      }
      for (const item of next) {
        if (!prevById.has(item.id)) removeIds.push(item.id)
      }

      if (!restore.length && !positions.length && !removeIds.length) return []
      return [restoreAnnotationsEffect.of({ restore, positions, removeIds })]
    }),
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
    button.title = this.annotation.note ? `查看或编辑备注：${this.annotation.note}` : '查看或编辑备注'
    button.setAttribute('aria-label', '查看或编辑备注')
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

class ReplaceBadgeWidget extends WidgetType {
  constructor(annotation, onAnnotationAction) {
    super()
    this.annotation = annotation
    this.onAnnotationAction = onAnnotationAction
  }

  eq(other) {
    return (
      other.annotation.id === this.annotation.id &&
      other.annotation.replacement === this.annotation.replacement &&
      other.annotation.note === this.annotation.note
    )
  }

  toDOM() {
    const preview = formatReplacementPreview(this.annotation.replacement)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-redpen-replace-badge'
    button.textContent = `→ ${preview}`
    button.tabIndex = -1
    button.dataset.annotationId = this.annotation.id
    button.title = this.annotation.note
      ? `建议改为：${this.annotation.replacement}（备注：${this.annotation.note}）`
      : `建议改为：${this.annotation.replacement}`
    button.setAttribute('aria-label', `查看或采纳更改：${this.annotation.replacement}`)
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

/** 从红笔列表生成 CodeMirror 装饰集合（划线 / 更改波浪线+改字徽标 / 备注+✎角标）。 */
export function buildRedPenDecorations(list, onAnnotationAction) {
  if (!list.length) return Decoration.none
  const ranges = []
  for (const item of list) {
    const kind = item.kind || (item.replacement ? 'replace' : item.note ? 'note' : 'mark')
    if (kind === 'replace') {
      ranges.push(markReplace.range(item.from, item.to))
      if (formatReplacementPreview(item.replacement)) {
        ranges.push(
          Decoration.widget({ widget: new ReplaceBadgeWidget(item, onAnnotationAction), side: 1 }).range(item.to),
        )
      } else if (item.note) {
        ranges.push(
          Decoration.widget({ widget: new NoteBadgeWidget(item, onAnnotationAction), side: 1 }).range(item.to),
        )
      }
      continue
    }
    if (kind === 'note' || item.note) {
      ranges.push(markNote.range(item.from, item.to))
      ranges.push(
        Decoration.widget({ widget: new NoteBadgeWidget(item, onAnnotationAction), side: 1 }).range(item.to),
      )
      continue
    }
    ranges.push(markLine.range(item.from, item.to))
  }
  return Decoration.set(ranges, true)
}

/** 创建红笔标注扩展：渲染三种校对装饰与角标，并在选区或既有红笔上提供右键快捷菜单。 */
export function redPenExtension({ copy, onAnnotationAction, getShortcutHint } = {}) {
  const decorations = EditorView.decorations.compute([redPenState], (state) =>
    buildRedPenDecorations(state.field(redPenState), onAnnotationAction),
  )

  const contextMenu = EditorView.domEventHandlers({
    contextmenu(event, view) {
      if (!onAnnotationAction) return false
      const list = view.state.field(redPenState, false) ?? []
      const sel = view.state.selection.main

      // 优先识别右键点击的行内角标（✎ 或 → 改字），其次识别选区或点击位置所在红笔。
      const badge = event.target?.closest?.('.cm-redpen-badge, .cm-redpen-replace-badge')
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
            label: '红笔划线',
            hint: getShortcutHint ? getShortcutHint('redPenMark') : 'Ctrl+R',
            run: () => onAnnotationAction({ action: 'mark', kind: 'mark', range: { from: sel.from, to: sel.to } }),
          },
          {
            label: '红笔更改…',
            run: () => onAnnotationAction({ action: 'replace', kind: 'replace', range: { from: sel.from, to: sel.to } }),
          },
          {
            label: '红笔备注…',
            hint: getShortcutHint ? getShortcutHint('redPenNote') : 'Ctrl+Shift+R',
            run: () => onAnnotationAction({ action: 'note', kind: 'note', range: { from: sel.from, to: sel.to } }),
          },
        )
      }
      if (hit) {
        if (items.length) items.push('separator')
        if (hit.kind === 'replace' && hit.replacement && !view.state.readOnly) {
          items.push({
            label: '采纳更改',
            run: () => onAnnotationAction({ action: 'apply', annotation: hit }),
          })
        }
        items.push(
          {
            label: '编辑标注…',
            run: () => onAnnotationAction({ action: 'edit', annotation: hit }),
          },
          {
            label: '删除红笔标注',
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
