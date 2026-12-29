// 本模块负责非侵入式红笔标注（划线 / 更改 / 备注）的数据清洗、上下文摘录、定位查询、外部修改重锚与行号换算。
import { normalizePathKey } from './paths.js'

export const ANNOTATION_KINDS = ['mark', 'replace', 'note']
const ANNOTATION_KIND_SET = new Set(ANNOTATION_KINDS)

export const MAX_QUOTE_LENGTH = 2000
export const MAX_REPLACEMENT_LENGTH = 2000
const CONTEXT_SLICE_LENGTH = 24
const MAX_CONTEXT_LENGTH = 32
const MAX_NOTE_LENGTH = 4000
const LOCAL_REANCHOR_WINDOW = 8192
const FULL_SEARCH_LIMIT = 5_000_000
const DETACH_CHUNK = 4096

const generateId = () => `rp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

/** 将短文本拷贝为独立平铺字符串，防止 V8 SlicedString 反向钉住已关闭百兆文档的整块父缓冲。 */
export function detachString(text) {
  if (typeof text !== 'string' || !text.length) return ''
  if (text.length <= DETACH_CHUNK) {
    const codes = new Uint16Array(text.length)
    for (let i = 0; i < text.length; i++) codes[i] = text.charCodeAt(i)
    return String.fromCharCode(...codes)
  }
  let out = ''
  for (let start = 0; start < text.length; start += DETACH_CHUNK) {
    const end = Math.min(text.length, start + DETACH_CHUNK)
    const codes = new Uint16Array(end - start)
    for (let i = start; i < end; i++) codes[i - start] = text.charCodeAt(i)
    out += String.fromCharCode(...codes)
  }
  return out
}

const readerLength = (reader) => (typeof reader === 'string' || typeof reader?.sliceString === 'function' ? reader.length : 0)

const sliceReader = (reader, from, to) => {
  if (to <= from) return ''
  if (typeof reader === 'string') return reader.slice(from, to)
  if (typeof reader?.sliceString === 'function') return reader.sliceString(from, to)
  return ''
}

/** 规范化文件路径作为批注存储键，复用 core/paths 单一真源。 */
export const normalizeAnnotationPath = normalizePathKey

/** 校验并清洗单条红笔标注数据（兼容旧版无 kind/replacement 字段），不合法时返回 null。 */
export function sanitizeAnnotation(raw) {
  if (!raw || typeof raw !== 'object') return null
  const from = Math.trunc(Number(raw.from))
  const to = Math.trunc(Number(raw.to))
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) return null

  const quote = typeof raw.quote === 'string' ? detachString(raw.quote.slice(0, MAX_QUOTE_LENGTH)) : ''
  if (!quote || !quote.trim()) return null

  const id = typeof raw.id === 'string' && raw.id.trim() ? detachString(raw.id.trim()) : generateId()
  const prefix = typeof raw.prefix === 'string' ? detachString(raw.prefix.slice(-MAX_CONTEXT_LENGTH)) : ''
  const suffix = typeof raw.suffix === 'string' ? detachString(raw.suffix.slice(0, MAX_CONTEXT_LENGTH)) : ''
  const replacement =
    typeof raw.replacement === 'string' ? detachString(raw.replacement.slice(0, MAX_REPLACEMENT_LENGTH)) : ''
  const note = typeof raw.note === 'string' ? detachString(raw.note.trim().slice(0, MAX_NOTE_LENGTH)) : ''
  const kind = ANNOTATION_KIND_SET.has(raw.kind) ? raw.kind : replacement ? 'replace' : note ? 'note' : 'mark'
  const rawCreated = Number(raw.createdAt)
  const createdAt = Number.isFinite(rawCreated) && rawCreated > 0 ? Math.trunc(rawCreated) : Date.now()

  return { id, kind, from, to, quote, prefix, suffix, replacement, note, createdAt }
}

/** 根据 CodeMirror Text 或普通字符串中的选区范围创建一条带上下文锚点的红笔标注；超出上限时拒绝而非截断。 */
export function createAnnotationFromText(
  reader,
  { from, to, kind, replacement = '', note = '', id, createdAt } = {},
) {
  const len = readerLength(reader)
  if (!len) return null
  const start = Math.max(0, Math.min(len, Math.trunc(Number(from))))
  const end = Math.max(0, Math.min(len, Math.trunc(Number(to))))
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  if (end - start > MAX_QUOTE_LENGTH) return null

  const quote = sliceReader(reader, start, end)
  if (!quote.trim()) return null

  const prefix = sliceReader(reader, Math.max(0, start - CONTEXT_SLICE_LENGTH), start)
  const suffix = sliceReader(reader, end, Math.min(len, end + CONTEXT_SLICE_LENGTH))
  return sanitizeAnnotation({
    id: id || generateId(),
    kind,
    from: start,
    to: end,
    quote,
    prefix,
    suffix,
    replacement,
    note,
    createdAt: createdAt ?? Date.now(),
  })
}

/** 找出覆盖指定光标或与选区重叠的第一条红笔标注（编辑区与协调层共享，避免重复实现）。 */
export function findAnnotationAt(list, from, to = from) {
  if (!Array.isArray(list) || !list.length) return null
  if (from === to) {
    return list.find((item) => from >= item.from && from <= item.to) ?? null
  }
  return list.find((item) => item.from < to && item.to > from) ?? null
}

/** 在指定文本切片内寻找与原位置最近、且优先命中前后文的匹配偏移。 */
function findBestMatch(haystack, baseOffset, reader, len, item) {
  const { quote, prefix, suffix, from } = item
  let bestFrom = -1
  let bestScore = -1
  let bestDist = Infinity

  let searchAt = 0
  while (searchAt <= haystack.length - quote.length) {
    const idx = haystack.indexOf(quote, searchAt)
    if (idx === -1) break
    const absFrom = baseOffset + idx
    const absTo = absFrom + quote.length
    let score = 0
    if (prefix && sliceReader(reader, Math.max(0, absFrom - prefix.length), absFrom) === prefix) score += 2
    if (suffix && sliceReader(reader, absTo, Math.min(len, absTo + suffix.length)) === suffix) score += 2
    const dist = Math.abs(absFrom - from)
    if (score > bestScore || (score === bestScore && dist < bestDist)) {
      bestFrom = absFrom
      bestScore = score
      bestDist = dist
    }
    searchAt = idx + 1
  }

  return bestFrom
}

/**
 * 文档重新打开或外部修改后重新锚定全部红笔标注，并拆分为已定位（anchored）与暂未定位（dormant）两组：
 * 1) 先验原偏移；2) 再扫 ±8 KB 局部窗口；3) 5 MB 以内再扫全文；绝不对超大 Text 调 toString()，也不永久丢弃暂时未命中的标注。
 */
export function reanchorAnnotationsPartitioned(reader, list) {
  if (!Array.isArray(list) || !list.length) return { anchored: [], dormant: [] }
  const len = readerLength(reader)
  const sortByPos = (a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt

  if (!len) {
    const dormant = list.map(sanitizeAnnotation).filter(Boolean).sort(sortByPos)
    return { anchored: [], dormant }
  }

  let fullText = null
  const getFullText = () => {
    if (fullText !== null) return fullText
    fullText = typeof reader === 'string' ? reader : reader.toString()
    return fullText
  }

  const anchored = []
  const dormant = []
  for (const raw of list) {
    const item = sanitizeAnnotation(raw)
    if (!item) continue

    // 1. 原区间精确命中
    if (item.to <= len && sliceReader(reader, item.from, item.to) === item.quote) {
      anchored.push(item)
      continue
    }

    // 2. 局部 ±8 KB 窗口就近重锚
    const winStart = Math.max(0, item.from - LOCAL_REANCHOR_WINDOW)
    const winEnd = Math.min(len, item.to + LOCAL_REANCHOR_WINDOW)
    const windowSlice = sliceReader(reader, winStart, winEnd)
    let hitFrom = findBestMatch(windowSlice, winStart, reader, len, item)

    // 3. 中小文件（<= 5 MB）回退全文查找：先精确搜 prefix + quote + suffix，再搜最近 quote。
    if (hitFrom === -1 && len <= FULL_SEARCH_LIMIT) {
      const full = getFullText()
      if (item.prefix || item.suffix) {
        const composite = `${item.prefix}${item.quote}${item.suffix}`
        let bestDist = Infinity
        let at = 0
        while (at <= full.length - composite.length) {
          const found = full.indexOf(composite, at)
          if (found === -1) break
          const candidate = found + item.prefix.length
          const dist = Math.abs(candidate - item.from)
          if (dist < bestDist) {
            bestDist = dist
            hitFrom = candidate
          }
          at = found + 1
        }
      }
      if (hitFrom === -1) hitFrom = findBestMatch(full, 0, reader, len, item)
    }

    if (hitFrom === -1) {
      dormant.push(item)
      continue
    }
    const hitTo = hitFrom + item.quote.length
    anchored.push({
      ...item,
      from: hitFrom,
      to: hitTo,
      prefix: detachString(sliceReader(reader, Math.max(0, hitFrom - CONTEXT_SLICE_LENGTH), hitFrom)),
      suffix: detachString(sliceReader(reader, hitTo, Math.min(len, hitTo + CONTEXT_SLICE_LENGTH))),
    })
  }

  anchored.sort(sortByPos)
  dormant.sort(sortByPos)
  return { anchored, dormant }
}

/** 兼容旧接口：仅返回成功重新锚定的红笔标注列表。 */
export function reanchorAnnotations(reader, list) {
  return reanchorAnnotationsPartitioned(reader, list).anchored
}

/** 计算文档内指定字符偏移对应的 1-based 行号（兼容 CodeMirror Text 与纯字符串）。 */
export function lineOfOffset(content, offset) {
  const len = readerLength(content)
  const clamped = Math.max(0, Math.min(len, Math.trunc(Number(offset) || 0)))
  if (typeof content?.lineAt === 'function') return content.lineAt(clamped).number
  if (typeof content !== 'string') return 1
  let line = 1
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) line++
  }
  return line
}
