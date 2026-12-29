// 本模块负责非侵入式红笔校对（划线 / 更改 / 备注）的协调、多窗口增量落盘、草稿持久化迁移与控制器封装。
import {
  ANNOTATION_KINDS,
  createAnnotationFromText,
  findAnnotationAt,
  lineOfOffset,
  normalizeAnnotationPath,
  reanchorAnnotations,
  sanitizeAnnotation,
} from '../core/annotations.js'
import { replaceContent } from '../core/document.js'

const SAVE_DELAY = 400
const MAX_QUOTE_LENGTH = 2000
const MAX_REPLACEMENT_LENGTH = 2000
const MAX_NOTE_LENGTH = 4000
const VALID_KINDS = new Set(ANNOTATION_KINDS)

const cloneList = (list) => list.map((item) => ({ ...item }))

const listsEqual = (a, b) => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x.id !== y.id ||
      x.kind !== y.kind ||
      x.from !== y.from ||
      x.to !== y.to ||
      x.quote !== y.quote ||
      x.replacement !== y.replacement ||
      x.note !== y.note
    ) {
      return false
    }
  }
  return true
}

const sortMarks = (list) => [...list].sort((a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt)

/** 按校对类型规整 kind、replacement 与 note，确保三者语义始终一致。 */
function normalizePayload({ kind, replacement = '', note = '' } = {}) {
  const cleanReplacement = String(replacement ?? '').trim().slice(0, MAX_REPLACEMENT_LENGTH)
  const cleanNote = String(note ?? '').trim().slice(0, MAX_NOTE_LENGTH)
  const rawKind = VALID_KINDS.has(kind) ? kind : cleanReplacement ? 'replace' : cleanNote ? 'note' : 'mark'
  if (rawKind === 'mark') return { kind: 'mark', replacement: '', note: '' }
  if (rawKind === 'replace') {
    if (cleanReplacement) return { kind: 'replace', replacement: cleanReplacement, note: cleanNote }
    return cleanNote ? { kind: 'note', replacement: '', note: cleanNote } : { kind: 'mark', replacement: '', note: '' }
  }
  return cleanNote ? { kind: 'note', replacement: '', note: cleanNote } : { kind: 'mark', replacement: '', note: '' }
}

/** 创建红笔标注协调器；系统存储和提示由外部注入，保持 app 层不碰界面。 */
export function createAnnotations({ workspace, platform, notify } = {}) {
  const storedFiles = new Map()
  const dirtyUpdates = new Map()
  const dirtyDeletes = new Set()
  const byDoc = new WeakMap()
  const pathByDoc = new WeakMap()
  const syncingDraftDocs = new WeakSet()
  const listeners = new Set()
  let saveTimer = null
  let initialized = false
  let readFailed = false
  let recoverPromise = null

  const emit = (doc) => {
    const snapshot = forDoc(doc)
    for (const listener of listeners) listener(doc, snapshot)
  }

  /** 将指定磁盘路径的标注变更记入增量队列，不触及未修改的其他文件路径。 */
  function markPathDirty(key, list) {
    if (!key) return
    if (list.length) {
      const cloned = cloneList(list)
      storedFiles.set(key, cloned)
      dirtyUpdates.set(key, cloned)
      dirtyDeletes.delete(key)
    } else {
      storedFiles.delete(key)
      dirtyUpdates.delete(key)
      dirtyDeletes.add(key)
    }
  }

  /** 同步未存盘草稿的红笔列表到 doc.draftAnnotations，供草稿跨重启持久化（#15）。 */
  function syncDraftAnnotations(doc, list) {
    if (!workspace || !doc || doc.path) return
    const current = Array.isArray(doc.draftAnnotations) ? doc.draftAnnotations : []
    if (listsEqual(current, list)) return
    syncingDraftDocs.add(doc)
    try {
      workspace.update(doc, { draftAnnotations: cloneList(list) })
    } finally {
      syncingDraftDocs.delete(doc)
    }
  }

  /** 从平台读取标注存储；保留进行中的内存脏变更，读取失败时暂停写入保护原文件。 */
  async function loadStore({ preserveDirty = false, reportFailure = true } = {}) {
    try {
      let res
      if (typeof platform?.loadAnnotationsStore === 'function') {
        res = await platform.loadAnnotationsStore()
      } else {
        const saved = await platform?.load?.('annotations')
        const files = saved && typeof saved === 'object' && saved.files && typeof saved.files === 'object' ? saved.files : {}
        res = { status: saved ? 'ok' : 'missing', backupPath: '', files }
      }
      readFailed = false
      storedFiles.clear()
      const files = res?.files && typeof res.files === 'object' ? res.files : {}
      for (const [rawKey, list] of Object.entries(files)) {
        const key = normalizeAnnotationPath(rawKey)
        if (!key || !Array.isArray(list)) continue
        const clean = sortMarks(list.map(sanitizeAnnotation).filter(Boolean))
        if (clean.length) storedFiles.set(key, clean)
      }
      if (preserveDirty) {
        for (const key of dirtyDeletes) storedFiles.delete(key)
        for (const [key, list] of dirtyUpdates.entries()) storedFiles.set(key, cloneList(list))
      }
      if (res?.status === 'corrupt_backed_up') {
        notify?.(`红笔标注文件已损坏，原文件已备份至 ${res.backupPath}。`)
      }
      return true
    } catch (error) {
      console.error(error)
      readFailed = true
      if (reportFailure) notify?.('无法读取红笔标注文件，为保护原有标注已暂停保存。')
      return false
    }
  }

  /** 读失败状态下，在下一次用户主动编辑前重试一次读取，避免短暂锁定导致整次会话永远不可写。 */
  function retryLoadOnUserEdit() {
    if (!readFailed || recoverPromise) return
    recoverPromise = loadStore({ preserveDirty: true, reportFailure: false })
      .then((ok) => {
        if (!ok) return false
        for (const doc of workspace?.docs ?? []) {
          const key = normalizeAnnotationPath(doc.path)
          if (key && !dirtyUpdates.has(key) && !dirtyDeletes.has(key) && storedFiles.has(key)) {
            attachDoc(doc)
          }
        }
        if (dirtyUpdates.size || dirtyDeletes.size) scheduleSave()
        return true
      })
      .finally(() => {
        recoverPromise = null
      })
  }

  /** 将当前窗口改动的路径增量落盘；无改动或读失败保护状态下绝对不碰磁盘。 */
  async function flush() {
    clearTimeout(saveTimer)
    saveTimer = null
    if (recoverPromise) await recoverPromise
    if (!dirtyUpdates.size && !dirtyDeletes.size) return
    if (readFailed) return

    const sentUpdates = new Map(dirtyUpdates)
    const sentDeletes = new Set(dirtyDeletes)
    const updates = {}
    for (const [key, list] of sentUpdates.entries()) updates[key] = cloneList(list)
    const deletes = [...sentDeletes]

    try {
      if (typeof platform?.patchAnnotationsStore === 'function') {
        await platform.patchAnnotationsStore({ updates, deletes })
      } else if (typeof platform?.store === 'function') {
        const files = {}
        for (const [key, list] of storedFiles.entries()) {
          if (list.length) files[key] = cloneList(list)
        }
        await platform.store('annotations', { version: 1, files })
      }
      for (const [key, ref] of sentUpdates.entries()) {
        if (dirtyUpdates.get(key) === ref) dirtyUpdates.delete(key)
      }
      for (const key of sentDeletes) {
        if (!dirtyUpdates.has(key)) dirtyDeletes.delete(key)
      }
    } catch (error) {
      console.error(error)
      notify?.('红笔标注保存失败，请检查本地数据目录写入权限。')
    }
  }

  function scheduleSave() {
    if (readFailed) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flush()
    }, SAVE_DELAY)
    saveTimer?.unref?.()
  }

  /** 更新内存与目标持久化通道（有路径走 annotations 增量合并，无路径随草稿保存）并通知订阅者。 */
  function commitDoc(doc, list, { persist = true, userEdit = false } = {}) {
    const sorted = sortMarks(list)
    byDoc.set(doc, sorted)
    const key = normalizeAnnotationPath(doc?.path)
    pathByDoc.set(doc, key)
    if (key) {
      markPathDirty(key, sorted)
      if (persist) {
        if (readFailed) {
          if (userEdit) retryLoadOnUserEdit()
        } else {
          scheduleSave()
        }
      }
    } else {
      syncDraftAnnotations(doc, sorted)
    }
    emit(doc)
    return cloneList(sorted)
  }

  /** 将某个已打开文档与持久化的红笔标注对齐（必要时自动重新锚定）。 */
  function attachDoc(doc) {
    if (!doc) return
    const key = normalizeAnnotationPath(doc.path)
    pathByDoc.set(doc, key)
    if (!key) {
      const fromDraftList = Array.isArray(doc.draftAnnotations) && doc.draftAnnotations.length
        ? reanchorAnnotations(doc.content, doc.draftAnnotations)
        : (byDoc.get(doc) ?? [])
      byDoc.set(doc, fromDraftList)
      if (Array.isArray(doc.draftAnnotations) && !listsEqual(fromDraftList, doc.draftAnnotations)) {
        syncDraftAnnotations(doc, fromDraftList)
      }
      emit(doc)
      return
    }
    const stored = storedFiles.get(key)
    if (!stored?.length) {
      byDoc.set(doc, [])
      emit(doc)
      return
    }
    const anchored = reanchorAnnotations(doc.content, stored)
    byDoc.set(doc, anchored)
    if (!listsEqual(anchored, stored)) {
      markPathDirty(key, anchored)
      scheduleSave()
    }
    emit(doc)
  }

  function forDoc(doc) {
    if (!doc) return []
    return cloneList(byDoc.get(doc) ?? [])
  }

  /** 添加或更新选区红笔标注（划线 / 更改 / 备注）；完全相同范围时合并保留或升级。 */
  function addMark(doc, range, { kind, replacement = '', note = '' } = {}) {
    if (!doc || !range) return null
    const hasExplicitKind = VALID_KINDS.has(kind)
    const cleanReplacement = String(replacement ?? '').trim().slice(0, MAX_REPLACEMENT_LENGTH)
    const cleanNote = String(note ?? '').trim().slice(0, MAX_NOTE_LENGTH)
    const payload = normalizePayload({
      kind: hasExplicitKind ? kind : cleanReplacement ? 'replace' : cleanNote ? 'note' : 'mark',
      replacement: cleanReplacement,
      note: cleanNote,
    })
    const candidate = createAnnotationFromText(doc.content, {
      from: range.from,
      to: range.to,
      ...payload,
    })
    if (!candidate) return null
    const current = byDoc.get(doc) ?? []
    const existingIndex = current.findIndex((item) => item.from === candidate.from && item.to === candidate.to)
    let savedItem = candidate
    let next
    if (existingIndex >= 0) {
      const existing = current[existingIndex]
      const keepExisting = !hasExplicitKind && !cleanReplacement && !cleanNote
      const merged = keepExisting
        ? { kind: existing.kind, replacement: existing.replacement, note: existing.note }
        : normalizePayload({
            kind: hasExplicitKind ? kind : cleanReplacement ? 'replace' : cleanNote ? (existing.replacement ? 'replace' : 'note') : existing.kind,
            replacement: cleanReplacement || (kind === 'replace' ? existing.replacement : hasExplicitKind ? '' : existing.replacement),
            note: cleanNote || (kind === 'mark' ? '' : existing.note),
          })
      savedItem = {
        ...existing,
        quote: candidate.quote,
        prefix: candidate.prefix,
        suffix: candidate.suffix,
        ...merged,
      }
      next = [...current]
      next[existingIndex] = savedItem
    } else {
      next = [...current, candidate]
    }
    commitDoc(doc, next, { persist: true, userEdit: true })
    return { ...savedItem }
  }

  /** 更新已有红笔标注的类型、建议改字与备注说明。 */
  function updateAnnotation(doc, id, { kind, replacement = '', note = '' } = {}) {
    if (!doc || !id) return null
    const current = byDoc.get(doc) ?? []
    const index = current.findIndex((item) => item.id === id)
    if (index < 0) return null
    const normalized = normalizePayload({ kind, replacement, note })
    const updated = { ...current[index], ...normalized }
    const next = [...current]
    next[index] = updated
    commitDoc(doc, next, { persist: true, userEdit: true })
    return { ...updated }
  }

  /** 兼容旧调用：仅更新已有标注的备注文字（清空备注且无改字建议时退回纯红笔划线）。 */
  function updateNote(doc, id, note) {
    if (!doc || !id) return null
    const existing = (byDoc.get(doc) ?? []).find((item) => item.id === id)
    if (!existing) return null
    const cleanNote = String(note ?? '').trim().slice(0, MAX_NOTE_LENGTH)
    const nextKind = existing.replacement ? 'replace' : cleanNote ? 'note' : 'mark'
    return updateAnnotation(doc, id, { kind: nextKind, replacement: existing.replacement, note: cleanNote })
  }

  /** 删除单条红笔标注。 */
  function remove(doc, id) {
    if (!doc || !id) return false
    const current = byDoc.get(doc) ?? []
    const next = current.filter((item) => item.id !== id)
    if (next.length === current.length) return false
    commitDoc(doc, next, { persist: true, userEdit: true })
    return true
  }

  /** 清空指定文档的全部红笔标注。 */
  function clearDoc(doc) {
    if (!doc) return false
    const current = byDoc.get(doc) ?? []
    if (!current.length) return false
    commitDoc(doc, [], { persist: true, userEdit: true })
    return true
  }

  /** 接收编辑器文档改动后增量映射得到的最新标注坐标列表，变更时防抖落盘。 */
  function syncMapped(doc, mappedList) {
    if (!doc || !Array.isArray(mappedList)) return
    const clean = sortMarks(mappedList.map(sanitizeAnnotation).filter(Boolean))
    const current = byDoc.get(doc) ?? []
    if (listsEqual(clean, current)) return
    commitDoc(doc, clean, { persist: true, userEdit: false })
  }

  /** 读取持久化标注并绑定工作区生命周期事件（首次保存/另存/改名自动迁移标注）。 */
  async function init() {
    dirtyUpdates.clear()
    dirtyDeletes.clear()
    await loadStore({ preserveDirty: false, reportFailure: true })

    if (!initialized && workspace) {
      initialized = true
      workspace.on('add', (doc) => attachDoc(doc))
      workspace.on('change', (doc, changed) => {
        if ('path' in changed) {
          const prevKey = pathByDoc.get(doc) ?? ''
          const nextKey = normalizeAnnotationPath(doc.path)
          if (nextKey !== prevKey) {
            const current = byDoc.get(doc) ?? []
            pathByDoc.set(doc, nextKey)
            if (current.length) {
              if (prevKey && !workspace.docs.some((other) => other !== doc && normalizeAnnotationPath(other.path) === prevKey)) {
                markPathDirty(prevKey, [])
              }
              if (nextKey) {
                markPathDirty(nextKey, current)
                // 未存盘草稿首次保存后，把 draftAnnotations 迁移到 annotations.json 并清空草稿内冗余副本。
                if (doc.draftAnnotations?.length) {
                  syncingDraftDocs.add(doc)
                  try {
                    workspace.update(doc, { draftAnnotations: [] })
                  } finally {
                    syncingDraftDocs.delete(doc)
                  }
                }
                if (readFailed) retryLoadOnUserEdit()
                else void flush()
              }
              emit(doc)
            } else if (nextKey && storedFiles.has(nextKey)) {
              attachDoc(doc)
            } else if (nextKey && doc.draftAnnotations?.length) {
              syncingDraftDocs.add(doc)
              try {
                workspace.update(doc, { draftAnnotations: [] })
              } finally {
                syncingDraftDocs.delete(doc)
              }
            }
          }
        }
        // 外部重载、重解编码或阅读模式勾选修改正文时，重新锚定现有标注（普通编辑打字由 editor StateField 增量映射）。
        if ('content' in changed && ('bytes' in changed || 'saved' in changed || doc.reading)) {
          const current = byDoc.get(doc) ?? []
          if (current.length) {
            const anchored = reanchorAnnotations(doc.content, current)
            if (!listsEqual(anchored, current)) commitDoc(doc, anchored, { persist: true, userEdit: false })
          }
        }
      })
    }

    for (const doc of workspace?.docs ?? []) attachDoc(doc)
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return {
    init,
    flush,
    forDoc,
    addMark,
    updateAnnotation,
    updateNote,
    remove,
    clearDoc,
    syncMapped,
    subscribe,
    isReadFailed: () => readFailed,
  }
}

/** 封装全部红笔校对业务动作（划线 / 更改 / 备注 / 一键采纳 / 列表 / 顶部入口），避免 main.js 堆积业务逻辑。 */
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

  /** 获取当前模式下的非空文本选区范围。 */
  function getActiveSelection(doc = workspace.active) {
    if (!doc) return null
    if (doc.reading) return content?.getReaderSelectionRange?.(doc) ?? null
    const sel = editor?.getSelection?.()
    if (!sel || sel.empty) return null
    return { from: sel.from, to: sel.to, text: sel.text }
  }

  /** 将指定红笔“更改”建议一键采纳回原文（经 CodeMirror 事务支持 Ctrl+Z 撤销），并移除对应标注。 */
  function applyReplacement(doc, item, replacementOverride) {
    if (!doc || !item) return false
    if (doc.lossy) {
      notify?.('当前文件为只读，无法采纳更改。请先在右下角更换编码。')
      return false
    }
    const nextText = String(replacementOverride ?? item.replacement ?? '').trim().slice(0, MAX_REPLACEMENT_LENGTH)
    if (!nextText) {
      notify?.('请先填写建议改为的文字。')
      return false
    }

    let from = item.from
    let to = item.to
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

    if (item.id) annotations.remove(doc, item.id)
    if (typeof editor?.replaceRange === 'function') {
      const replaced = editor.replaceRange(from, to, nextText)
      if (!replaced) {
        notify?.('当前文件为只读，无法采纳更改。')
        return false
      }
    } else if (typeof doc.content?.replace === 'function') {
      workspace.update(doc, { content: doc.content.replace(from, to, replaceContent(nextText).content) })
    }
    notify?.('已采纳红笔更改（可按 Ctrl+Z 撤销）。')
    return true
  }

  /** 打开已有红笔标注的统一编辑框（支持切换类型、修改内容、一键采纳与删除）。 */
  function editAnnotation(doc, existing, { initialKind } = {}) {
    if (!doc || !existing) return
    const currentKind = initialKind && VALID_KINDS.has(initialKind) ? initialKind : existing.kind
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
      onApply: !doc.lossy ? (replacement) => applyReplacement(doc, existing, replacement) : null,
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
    if (range && range.to > range.from) {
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

  /** 打开新建或编辑红笔更改/备注弹窗。 */
  function openCompose({ kind = 'note', range: rangeOverride } = {}) {
    const doc = workspace.active
    if (!doc) return
    const range = rangeOverride ?? getActiveSelection(doc)
    if (range && range.to > range.from) {
      const exact = annotations.forDoc(doc).find((item) => item.from === range.from && item.to === range.to)
      if (exact) {
        editAnnotation(doc, exact, { initialKind: kind })
        return
      }
      const quote = doc.content.sliceString(range.from, Math.min(range.to, range.from + MAX_QUOTE_LENGTH))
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

  /** 打开当前文档的红笔标注列表弹窗，支持跳转、采纳更改、编辑、单条删除与一键清空。 */
  function openList() {
    const doc = workspace.active
    if (!doc) return
    const items = annotations.forDoc(doc).map((item) => ({
      ...item,
      line: lineOfOffset(doc.content, item.from),
    }))
    void openListDialog?.({
      docName: doc.name,
      items,
      readOnly: Boolean(doc.lossy),
      onJump: async (item) => {
        if (doc.reading && (await content?.scrollToAnnotation?.(item.id, item.from))) return
        if (doc.reading) workspace.update(doc, { reading: false })
        editor?.selectRange?.(item.from, item.to)
      },
      onEdit: (item) => editAnnotation(doc, item),
      onApply: !doc.lossy ? (item) => applyReplacement(doc, item) : null,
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
    const target = annotation ?? (id ? annotations.forDoc(doc).find((item) => item.id === id) : null)
    if (action === 'mark') return markSelection(range)
    if (action === 'replace') return openCompose({ kind: 'replace', range })
    if (action === 'note') return openCompose({ kind: 'note', range })
    if (action === 'apply') return target ? applyReplacement(doc, target) : false
    if (action === 'edit') return target ? editAnnotation(doc, target) : undefined
    if (action === 'delete') {
      if (target && annotations.remove(doc, target.id)) notify?.('已清除红笔标注。')
    }
  }

  /** 响应顶部标题栏红笔按钮：有选区时展开快捷校对菜单，无选区时直接打开标注列表。 */
  function handleTopButton(anchor) {
    const doc = workspace.active
    if (!doc) return
    const selection = getActiveSelection(doc)
    if (selection && selection.to > selection.from && openTopMenu) {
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
