// 本模块封装全部红笔校对交互动作（划线 / 更改 / 备注 / 一键采纳 / 列表 / 顶部入口），只通过 annotations 接口读写数据。
import {
  ANNOTATION_KINDS,
  MAX_QUOTE_LENGTH,
  findAnnotationAt,
  lineOfOffset,
  reanchorAnnotations,
} from '../core/annotations.js'
import { replaceContent } from '../core/document.js'

const VALID_KINDS = new Set(ANNOTATION_KINDS)
const OVERSIZED_SELECTION_NOTICE = '单次红笔标注最多支持 2000 个字符，请缩小选区后再试。'
const AMBIGUOUS_SELECTION_NOTICE = '当前选中内容在文中重复出现，无法唯一定位，请切换到编辑模式操作。'

/** 创建红笔校对交互控制器，协调编辑器、阅读视图、校对弹窗与标注数据层。 */
export function createRedPenController({
  workspace,
  annotations,
  editor,
  content,
  openDialog,
  openListDialog,
  openTopMenu,
  getShortcutHint,
  notify,
} = {}) {
  const hintOf = (id, fallback) => (typeof getShortcutHint === 'function' ? getShortcutHint(id) : fallback)

  /** 获取当前模式下的非空文本选区范围（阅读模式无法唯一定位时携带 ambiguous 标记）。 */
  function getActiveSelection(doc = workspace.active) {
    if (!doc) return null
    if (doc.reading) return content?.getReaderSelectionRange?.(doc) ?? null
    const sel = editor?.getSelection?.()
    if (!sel || sel.empty) return null
    return { from: sel.from, to: sel.to, text: sel.text }
  }

  /** 将指定红笔“更改”建议一键采纳回原文（同一次 CodeMirror 事务替换正文并移除标注，支持 Ctrl+Z 同步撤销）。 */
  function applyReplacement(doc, item, replacementOverride) {
    if (!doc || !item) return false
    if (doc.lossy) {
      notify?.('当前文件为只读，无法采纳更改。请先在右下角更换编码。')
      return false
    }
    const rawText = replacementOverride !== undefined ? replacementOverride : (item.replacement ?? '')
    const nextText = String(rawText ?? '')
    if (nextText.length === 0) {
      notify?.('请先填写建议改为的文字。')
      return false
    }

    let from = item.from
    let to = item.to
    if (to - from > MAX_QUOTE_LENGTH) {
      notify?.(OVERSIZED_SELECTION_NOTICE)
      return false
    }

    const len = doc.content?.length ?? 0
    const exactMatch = from >= 0 && to <= len && to > from && doc.content.sliceString(from, to) === item.quote
    if (!exactMatch) {
      const anchored = reanchorAnnotations(doc.content, [item])[0]
      if (!anchored) {
        notify?.('原文已变更，无法定位要替换的文字。')
        return false
      }
      from = anchored.from
      to = anchored.to
    }

    if (typeof editor?.replaceRange === 'function') {
      const options = item.id ? { removeAnnotationId: item.id, focus: !doc.reading } : { focus: !doc.reading }
      const replaced = editor.replaceRange(from, to, nextText, options)
      if (!replaced) {
        notify?.('当前文件为只读，无法采纳更改。')
        return false
      }
      // 兼容未在单次事务中同步移除标注的精简测试桩或外部实现。
      if (item.id && annotations.forDoc(doc).some((entry) => entry.id === item.id)) {
        annotations.remove(doc, item.id)
      }
    } else if (typeof doc.content?.replace === 'function') {
      if (item.id) annotations.remove(doc, item.id)
      workspace.update(doc, { content: doc.content.replace(from, to, replaceContent(nextText).content) })
    }
    notify?.('已采纳红笔更改（可按 Ctrl+Z 撤销）。')
    return true
  }

  /** 打开已有红笔标注的统一编辑框（支持切换类型、修改内容、一键采纳与删除）。 */
  function editAnnotation(doc, existing, { initialKind } = {}) {
    if (!doc || !existing) return
    const currentKind = initialKind && VALID_KINDS.has(initialKind) ? initialKind : existing.kind
    const canApply = !doc.lossy && !existing.dormant
    void openDialog?.({
      quote: existing.quote,
      kind: currentKind,
      replacement: existing.replacement ?? '',
      note: existing.note ?? '',
      isNew: false,
      readOnly: Boolean(doc.lossy),
      onSave: ({ kind, replacement, note }) => {
        annotations.updateAnnotation(doc, existing.id, { kind, replacement, note })
        notify?.('已更新红笔标注。')
      },
      onApply: canApply ? (replacement) => applyReplacement(doc, existing, replacement) : null,
      onDelete: () => {
        annotations.remove(doc, existing.id)
        notify?.('已清除红笔标注。')
      },
    })
  }

  /** 立即为当前选区添加红笔划线；无选区但光标落在已有红笔上时直接打开编辑框。 */
  function markSelection(rangeOverride) {
    const doc = workspace.active
    if (!doc) return null
    const range = rangeOverride ?? getActiveSelection(doc)
    if (range?.ambiguous) {
      notify?.(AMBIGUOUS_SELECTION_NOTICE)
      return null
    }
    if (range && range.to > range.from) {
      if (range.to - range.from > MAX_QUOTE_LENGTH) {
        notify?.(OVERSIZED_SELECTION_NOTICE)
        return null
      }
      const saved = annotations.addMark(doc, range, { kind: 'mark' })
      notify?.(saved ? '已添加红笔划线。' : '请先选中要标注的文字。')
      return saved
    }
    if (!doc.reading) {
      const sel = editor?.getSelection?.()
      const existing = sel ? findAnnotationAt(annotations.forDoc(doc), sel.from, sel.to) : null
      if (existing) {
        editAnnotation(doc, existing)
        return existing
      }
    }
    notify?.('请先选中要标注的文字。')
    return null
  }

  /** 打开新建或编辑红笔更改/备注弹窗；超长选区或无法唯一定位时明确提示且不改正文。 */
  function openCompose({ kind = 'note', range: rangeOverride } = {}) {
    const doc = workspace.active
    if (!doc) return
    const range = rangeOverride ?? getActiveSelection(doc)
    if (range?.ambiguous) {
      notify?.(AMBIGUOUS_SELECTION_NOTICE)
      return
    }
    if (range && range.to > range.from) {
      if (range.to - range.from > MAX_QUOTE_LENGTH) {
        notify?.(OVERSIZED_SELECTION_NOTICE)
        return
      }
      const exact = annotations.forDoc(doc).find((item) => item.from === range.from && item.to === range.to)
      if (exact) {
        editAnnotation(doc, exact, { initialKind: kind })
        return
      }
      const quote = doc.content.sliceString(range.from, range.to)
      if (!quote.trim()) {
        notify?.('请先选中非空白文字。')
        return
      }
      void openDialog?.({
        quote,
        kind,
        replacement: '',
        note: '',
        isNew: true,
        readOnly: Boolean(doc.lossy),
        onSave: ({ kind: nextKind, replacement, note }) => {
          const saved = annotations.addMark(doc, range, { kind: nextKind, replacement, note })
          if (!saved) return
          if (saved.kind === 'replace') notify?.('已添加红笔更改建议。')
          else if (saved.kind === 'note') notify?.('已添加红笔备注。')
          else notify?.('已添加红笔划线。')
        },
        onApply: !doc.lossy
          ? (replacement) => applyReplacement(doc, { from: range.from, to: range.to, quote, replacement }, replacement)
          : null,
      })
      return
    }
    if (!doc.reading) {
      const sel = editor?.getSelection?.()
      const existing = sel ? findAnnotationAt(annotations.forDoc(doc), sel.from, sel.to) : null
      if (existing) {
        editAnnotation(doc, existing, { initialKind: kind === 'replace' ? 'replace' : undefined })
        return
      }
    }
    notify?.('请先选中要标注的文字。')
  }

  /** 打开当前文档的红笔标注列表弹窗（包含已定位与未定位条目），支持跳转、采纳更改、编辑、删除与清空。 */
  function openList() {
    const doc = workspace.active
    if (!doc) return
    const anchoredItems = annotations.forDoc(doc).map((item) => ({
      ...item,
      line: lineOfOffset(doc.content, item.from),
      dormant: false,
    }))
    const dormantItems = (annotations.dormantForDoc?.(doc) ?? []).map((item) => ({
      ...item,
      line: null,
      dormant: true,
    }))
    void openListDialog?.({
      docName: doc.name,
      items: [...anchoredItems, ...dormantItems],
      readOnly: Boolean(doc.lossy),
      markShortcut: hintOf('redPenMark', 'Ctrl+R'),
      onJump: async (item) => {
        if (item.dormant) return
        if (doc.reading && (await content?.scrollToAnnotation?.(item.id, item.from))) return
        if (doc.reading) workspace.update(doc, { reading: false })
        editor?.selectRange?.(item.from, item.to)
      },
      onEdit: (item) => editAnnotation(doc, item),
      onApply: !doc.lossy ? (item) => (item.dormant ? false : applyReplacement(doc, item)) : null,
      onDelete: (item) => annotations.remove(doc, item.id),
      onClearAll: () => {
        annotations.clearDoc(doc)
        notify?.('已清空当前文档的红笔标注。')
      },
    })
  }

  /** 统一响应编辑区、阅读页与划词浮条发来的红笔动作。 */
  function handleAction({ action, range, id, annotation } = {}) {
    const doc = workspace.active
    if (!doc) return
    const target =
      annotation ??
      (id
        ? annotations.forDoc(doc).find((item) => item.id === id) ??
          annotations.dormantForDoc?.(doc)?.find((item) => item.id === id) ??
          null
        : null)
    if (action === 'mark') return markSelection(range)
    if (action === 'replace') return openCompose({ kind: 'replace', range })
    if (action === 'note') return openCompose({ kind: 'note', range })
    if (action === 'apply') return target && !target.dormant ? applyReplacement(doc, target) : false
    if (action === 'edit') return target ? editAnnotation(doc, target) : undefined
    if (action === 'delete') {
      if (target && annotations.remove(doc, target.id)) notify?.('已清除红笔标注。')
    }
  }

  /** 响应顶部标题栏红笔按钮：有有效选区时展开快捷校对菜单，无选区时直接打开标注列表。 */
  function handleTopButton(anchor) {
    const doc = workspace.active
    if (!doc) return
    const selection = getActiveSelection(doc)
    if (selection && !selection.ambiguous && selection.to > selection.from && openTopMenu) {
      openTopMenu(anchor, [
        { label: '红笔划线', hint: hintOf('redPenMark', 'Ctrl+R'), run: () => markSelection(selection) },
        { label: '红笔更改…', run: () => openCompose({ kind: 'replace', range: selection }) },
        { label: '红笔备注…', hint: hintOf('redPenNote', 'Ctrl+Shift+R'), run: () => openCompose({ kind: 'note', range: selection }) },
        'separator',
        { label: '红笔标注列表…', hint: hintOf('redPenList', ''), run: () => openList() },
      ])
      return
    }
    openList()
  }

  return {
    markSelection,
    openCompose,
    editAnnotation,
    applyReplacement,
    openList,
    handleAction,
    handleTopButton,
  }
}
