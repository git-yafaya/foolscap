// 本模块负责非侵入式红笔标注与批注的协调和持久化：独立写入本地 annotations 存储，绝不修改原文件字节。
import {
  createAnnotationFromText,
  normalizeAnnotationPath,
  reanchorAnnotations,
  sanitizeAnnotation,
} from '../core/annotations.js'

const SAVE_DELAY = 400
const MAX_NOTE_LENGTH = 4000

const cloneList = (list) => list.map((item) => ({ ...item }))

const listsEqual = (a, b) => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.id !== y.id || x.from !== y.from || x.to !== y.to || x.quote !== y.quote || x.note !== y.note) {
      return false
    }
  }
  return true
}

const sortMarks = (list) => [...list].sort((a, b) => a.from - b.from || a.to - b.to)

/** 创建红笔标注协调器；系统存储和提示由外部注入，保持 app 层不碰界面。 */
export function createAnnotations({ workspace, platform, notify } = {}) {
  const storedFiles = new Map()
  const byDoc = new WeakMap()
  const pathByDoc = new WeakMap()
  const listeners = new Set()
  let saveTimer = null
  let initialized = false

  const emit = (doc) => {
    const snapshot = forDoc(doc)
    for (const listener of listeners) listener(doc, snapshot)
  }

  /** 将当前所有文件的标注序列化落盘。 */
  async function flush() {
    clearTimeout(saveTimer)
    saveTimer = null
    const files = {}
    for (const [key, list] of storedFiles.entries()) {
      if (list.length) files[key] = cloneList(list)
    }
    try {
      await platform.store('annotations', { version: 1, files })
    } catch (error) {
      console.error(error)
      notify?.('红笔标注保存失败，请检查本地数据目录写入权限。')
    }
  }

  function scheduleSave() {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flush()
    }, SAVE_DELAY)
    saveTimer?.unref?.()
  }

  /** 更新内存与磁盘映射并通知订阅者。 */
  function commitDoc(doc, list, { persist = true } = {}) {
    const sorted = sortMarks(list)
    byDoc.set(doc, sorted)
    const key = normalizeAnnotationPath(doc?.path)
    pathByDoc.set(doc, key)
    if (key) {
      if (sorted.length) storedFiles.set(key, cloneList(sorted))
      else storedFiles.delete(key)
      if (persist) scheduleSave()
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
      if (!byDoc.has(doc)) byDoc.set(doc, [])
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
      if (anchored.length) storedFiles.set(key, cloneList(anchored))
      else storedFiles.delete(key)
      scheduleSave()
    }
    emit(doc)
  }

  function forDoc(doc) {
    if (!doc) return []
    return cloneList(byDoc.get(doc) ?? [])
  }

  /** 添加或更新选区红笔标注；完全相同范围时合并保留或更新批注。 */
  function addMark(doc, range, { note = '' } = {}) {
    if (!doc || !range) return null
    const candidate = createAnnotationFromText(doc.content, { from: range.from, to: range.to, note })
    if (!candidate) return null
    const current = byDoc.get(doc) ?? []
    const existingIndex = current.findIndex((item) => item.from === candidate.from && item.to === candidate.to)
    let savedItem = candidate
    let next
    if (existingIndex >= 0) {
      const existing = current[existingIndex]
      const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, MAX_NOTE_LENGTH) : existing.note
      savedItem = {
        ...existing,
        quote: candidate.quote,
        prefix: candidate.prefix,
        suffix: candidate.suffix,
        note: cleanNote,
      }
      next = [...current]
      next[existingIndex] = savedItem
    } else {
      next = [...current, candidate]
    }
    commitDoc(doc, next)
    return { ...savedItem }
  }

  /** 更新已有红笔标注的批注文字（允许清空为纯红笔划线）。 */
  function updateNote(doc, id, note) {
    if (!doc || !id) return null
    const current = byDoc.get(doc) ?? []
    const index = current.findIndex((item) => item.id === id)
    if (index < 0) return null
    const updated = {
      ...current[index],
      note: String(note ?? '').trim().slice(0, MAX_NOTE_LENGTH),
    }
    const next = [...current]
    next[index] = updated
    commitDoc(doc, next)
    return { ...updated }
  }

  /** 删除单条红笔标注。 */
  function remove(doc, id) {
    if (!doc || !id) return false
    const current = byDoc.get(doc) ?? []
    const next = current.filter((item) => item.id !== id)
    if (next.length === current.length) return false
    commitDoc(doc, next)
    return true
  }

  /** 清空指定文档的全部红笔标注。 */
  function clearDoc(doc) {
    if (!doc) return false
    const current = byDoc.get(doc) ?? []
    if (!current.length) return false
    commitDoc(doc, [])
    return true
  }

  /** 接收编辑器文档改动后增量映射得到的最新标注坐标列表，变更时防抖落盘。 */
  function syncMapped(doc, mappedList) {
    if (!doc || !Array.isArray(mappedList)) return
    const clean = sortMarks(mappedList.map(sanitizeAnnotation).filter(Boolean))
    const current = byDoc.get(doc) ?? []
    if (listsEqual(clean, current)) return
    commitDoc(doc, clean)
  }

  /** 读取持久化标注并绑定工作区生命周期事件（首次保存/另存/改名自动迁移标注）。 */
  async function init() {
    storedFiles.clear()
    try {
      const saved = await platform.load?.('annotations')
      const files = saved && typeof saved === 'object' && saved.files && typeof saved.files === 'object' ? saved.files : null
      if (files) {
        for (const [rawKey, list] of Object.entries(files)) {
          const key = normalizeAnnotationPath(rawKey)
          if (!key || !Array.isArray(list)) continue
          const clean = sortMarks(list.map(sanitizeAnnotation).filter(Boolean))
          if (clean.length) storedFiles.set(key, clean)
        }
      }
    } catch (error) {
      console.error(error)
    }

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
                storedFiles.delete(prevKey)
              }
              if (nextKey) storedFiles.set(nextKey, cloneList(current))
              scheduleSave()
              emit(doc)
            } else if (nextKey && storedFiles.has(nextKey)) {
              attachDoc(doc)
            }
          }
        }
        // 外部重载、重解编码或阅读模式勾选修改正文时，重新锚定现有标注（普通编辑打字由 editor StateField 增量映射）。
        if ('content' in changed && ('bytes' in changed || 'saved' in changed || doc.reading)) {
          const current = byDoc.get(doc) ?? []
          if (current.length) {
            const anchored = reanchorAnnotations(doc.content, current)
            if (!listsEqual(anchored, current)) commitDoc(doc, anchored)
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
    updateNote,
    remove,
    clearDoc,
    syncMapped,
    subscribe,
  }
}
