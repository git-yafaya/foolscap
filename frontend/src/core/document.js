// 本模块负责单个文档的数据和规则，不涉及界面；修改文档一律经过 workspace.update。
import { Text } from '@codemirror/state'
import { sanitizeAnnotation } from './annotations.js'
import { ENCODINGS, decode, detectAndDecode, detectLineEnding, encode } from './encoding.js'
import { MARKDOWN, matchLanguage } from './languages.js'

const SMALL_LF_SPLIT_LIMIT = 1_000_000
const TEXT_BATCH_LINES = 32_768
const KNOWN_ENCODING_IDS = new Set(ENCODINGS.map((item) => item.id))
const BOM_PREFIXES = [
  [0xef, 0xbb, 0xbf],
  [0xff, 0xfe],
  [0xfe, 0xff],
]

const hasBom = (bytes) =>
  Boolean(bytes?.length) && BOM_PREFIXES.some((prefix) => bytes.length >= prefix.length && prefix.every((b, i) => bytes[i] === b))

const nonNegativeInt = (value) => {
  const n = Math.trunc(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

const nonNegativeScroll = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

const sanitizeDraftAnnotations = (list) =>
  Array.isArray(list) ? list.map(sanitizeAnnotation).filter(Boolean) : []

/**
 * 零正则分块构造 CodeMirror Text 树，兼容 LF / CRLF / CR 与百兆大文件。
 * Text.append 不会在两批之间自动插换行，因此每批在消费掉换行后补一个空串以保留换行边界。
 */
export function toText(string, batchSize = TEXT_BATCH_LINES) {
  if (!string) return Text.empty
  const hasCR = string.indexOf('\r') !== -1
  if (!hasCR && string.length <= SMALL_LF_SPLIT_LIMIT && batchSize >= TEXT_BATCH_LINES) {
    return Text.of(string.split('\n'))
  }

  let doc = null
  let batch = []
  let pos = 0

  const flushWithNewline = () => {
    batch.push('')
    const chunk = Text.of(batch)
    doc = doc ? doc.append(chunk) : chunk
    batch = []
  }

  if (!hasCR) {
    for (;;) {
      const nl = string.indexOf('\n', pos)
      if (nl === -1) break
      batch.push(string.slice(pos, nl))
      pos = nl + 1
      if (batch.length >= batchSize) flushWithNewline()
    }
  } else {
    let nextCR = string.indexOf('\r', pos)
    let nextLF = string.indexOf('\n', pos)
    while (nextCR !== -1 || nextLF !== -1) {
      if (nextCR !== -1 && (nextLF === -1 || nextCR < nextLF)) {
        batch.push(string.slice(pos, nextCR))
        if (nextCR + 1 === nextLF) {
          pos = nextCR + 2
          nextCR = string.indexOf('\r', pos)
          nextLF = string.indexOf('\n', pos)
        } else {
          pos = nextCR + 1
          nextCR = string.indexOf('\r', pos)
        }
      } else {
        batch.push(string.slice(pos, nextLF))
        pos = nextLF + 1
        nextLF = string.indexOf('\n', pos)
      }
      if (batch.length >= batchSize) flushWithNewline()
    }
  }

  batch.push(string.slice(pos))
  const tail = Text.of(batch)
  return doc ? doc.append(tail) : tail
}

/** saved 记录磁盘上的样子，为 null 表示这份草稿从未存盘或已被改过。 */
function createDocument({
  name,
  path = null,
  bytes = null,
  modTime = null,
  content,
  encoding,
  encodingPinned = false,
  eol,
  lossy = false,
  language,
  draftAnnotations = [],
  cursor = 0,
  scrollTop = 0,
  readerPage = 0,
}) {
  return {
    name,
    path,
    bytes,
    modTime,
    encoding,
    encodingPinned: Boolean(encodingPinned),
    eol,
    lossy,
    language: language === undefined ? matchLanguage(name)?.name ?? null : language,
    languagePinned: false,
    // 记录用户选择“保持原名”时的语言（undefined 表示尚未拒绝，null 可区分“拒绝改为纯文本 .txt”）。
    renameDeclinedLanguage: undefined,
    // 记录窗口失焦切回时已询问过的外部修改时间戳，避免每次切回窗口重复弹窗。
    promptedExternalModTime: null,
    // 标记磁盘原文件已被外部移动或删除，用于防重复提示与文件恢复后的状态还原。
    externalDeleted: false,
    // 标记同路径文件已被另一标签页另存为/改名覆盖，保存前必须显式询问覆盖确认。
    overwrittenByOtherTab: false,
    // 标记最近一次路径变化类型（'saveAs' | 'rename' | null），供红笔标注区分复制与移动。
    lastPathChangeKind: null,
    reading: false,
    draftAnnotations: sanitizeDraftAnnotations(draftAnnotations),
    cursor: nonNegativeInt(cursor),
    scrollTop: nonNegativeScroll(scrollTop),
    readerPage: nonNegativeInt(readerPage),
    content,
    saved: { content, encoding, eol },
  }
}

/** 新文档没有后缀可判断，按最适合随手记的 Markdown 上色。 */
export const createBlank = (name) =>
  createDocument({ name, content: Text.empty, encoding: 'utf-8', eol: '\r\n', language: MARKDOWN })

/** 从文件字节建文档；支持优先沿用用户手动指定的编码（带 BOM 时始终以 BOM 为准，无法无损解码则回退自动识别）。 */
export function openDocument({ name, path, bytes, modTime = null }, { preferredEncoding = null } = {}) {
  let decoded = null
  let encodingPinned = false
  const canTryPreferred =
    typeof preferredEncoding === 'string' &&
    KNOWN_ENCODING_IDS.has(preferredEncoding) &&
    preferredEncoding !== 'utf-8-bom' &&
    !hasBom(bytes)
  if (canTryPreferred) {
    const attempt = decode(bytes, preferredEncoding)
    if (!attempt.lossy) {
      decoded = attempt
      encodingPinned = true
    }
  }
  if (!decoded) decoded = detectAndDecode(bytes)
  const { text, encoding, lossy } = decoded
  const { eol, mixed } = detectLineEnding(text)
  return {
    doc: createDocument({ name, path, bytes, modTime, content: toText(text), encoding, encodingPinned, eol, lossy }),
    mixedEol: mixed,
  }
}

/** 所有文档均可进入阅读模式（Markdown 排版、代码高亮或纯文本居中阅读）。 */
export const canRead = (doc) => Boolean(doc)

export function isDirty({ content, encoding, eol, saved }) {
  return !saved || encoding !== saved.encoding || eol !== saved.eol || !content.eq(saved.content)
}

export const isPristine = (doc) =>
  !doc.path && !doc.bytes && !doc.content.length && !doc.draftAnnotations?.length && !isDirty(doc)

/** 写入改动并维持文档规则，返回真正变化的字段。 */
export function applyChange(doc, change) {
  const before = { ...doc }
  Object.assign(doc, change)
  // 切换语言或另存/重命名后清除“保持原名”记忆，后续再切语言可重新提示一次。
  if (
    !('renameDeclinedLanguage' in change) &&
    (('language' in change && doc.language !== before.language) ||
      ('path' in change && doc.path !== before.path) ||
      ('name' in change && doc.name !== before.name))
  ) {
    doc.renameDeclinedLanguage = undefined
  }
  if (!('overwrittenByOtherTab' in change) && 'path' in change && doc.path !== before.path) {
    doc.overwrittenByOtherTab = false
  }
  return Object.fromEntries(Object.entries(doc).filter(([key, value]) => value !== before[key]))
}

/** 换一种编码重新读取原始字节，返回需要写入的改动并标记编码已由用户手动固定。 */
export function decodeAgain(doc, encoding) {
  const { text, lossy } = decode(doc.bytes, encoding)
  const content = toText(text)
  const { eol } = detectLineEnding(text)
  return {
    content,
    encoding,
    encodingPinned: true,
    eol,
    lossy,
    externalDeleted: false,
    overwrittenByOtherTab: false,
    saved: { content, encoding, eol },
  }
}

/** 生成替换文档正文的改动对象，便于视图层脱离 CodeMirror 直接更新内容。 */
export const replaceContent = (text) => ({ content: toText(String(text ?? '')) })

/** 生成当前内容的快照；保存成功后交给 savedChange，保存期间的新输入仍算未保存。 */
export function snapshot({ content, encoding, eol }) {
  return { saved: { content, encoding, eol }, bytes: encode(content.toString(), encoding, eol) }
}

/** 保存成功后需要写入的改动。 */
export function savedChange(doc, { saved, bytes }, { name, path, modTime = null }, { pathChangeKind = null } = {}) {
  // 存成 .txt 这类认不出的后缀时保留当前高亮，避免一保存颜色就消失。
  const language = doc.languagePinned ? doc.language : matchLanguage(name)?.name ?? doc.language
  return {
    saved,
    bytes,
    name,
    path,
    modTime: modTime ?? null,
    language,
    promptedExternalModTime: null,
    externalDeleted: false,
    overwrittenByOtherTab: false,
    lastPathChangeKind: pathChangeKind,
  }
}

export function toDraft(doc, { omitCleanText = false } = {}) {
  const { name, path, modTime, encoding, encodingPinned, eol, language, languagePinned, reading, overwrittenByOtherTab } = doc
  const dirty = isDirty(doc)
  const text = omitCleanText && !dirty && path ? '' : doc.content.toString()
  const draft = {
    name,
    path,
    modTime,
    encoding,
    encodingPinned: Boolean(encodingPinned),
    eol,
    language,
    languagePinned,
    reading,
    text,
    dirty,
    cursor: nonNegativeInt(doc.cursor),
    scrollTop: nonNegativeScroll(doc.scrollTop),
    readerPage: nonNegativeInt(doc.readerPage),
    ...(overwrittenByOtherTab ? { overwrittenByOtherTab: true } : {}),
  }
  // 未存盘草稿的红笔标注随草稿一起持久化；有路径文件由 annotations.json 独立管理，不混入 drafts。
  if (!path && Array.isArray(doc.draftAnnotations) && doc.draftAnnotations.length > 0) {
    const cleanAnnotations = sanitizeDraftAnnotations(doc.draftAnnotations)
    if (cleanAnnotations.length) draft.annotations = cleanAnnotations
  }
  return draft
}

export function fromDraft({
  text = '',
  dirty = false,
  encodingPinned = false,
  languagePinned = false,
  reading = false,
  overwrittenByOtherTab = false,
  cursor = 0,
  scrollTop = 0,
  readerPage = 0,
  annotations,
  ...fields
}) {
  const draftAnnotations = !fields.path ? sanitizeDraftAnnotations(annotations) : []
  const doc = createDocument({
    ...fields,
    encodingPinned,
    content: toText(text),
    draftAnnotations,
    cursor,
    scrollTop,
    readerPage,
  })
  Object.assign(doc, {
    languagePinned,
    reading: Boolean(reading) && canRead(doc),
    overwrittenByOtherTab: Boolean(overwrittenByOtherTab),
  })
  if (dirty) doc.saved = null
  return doc
}
