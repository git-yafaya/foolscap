// 本模块负责单个文档的数据：打开、是否有改动、转成字节、存成草稿。
import { Text } from '@codemirror/state'
import { decode, detectAndDecode, detectLineEnding, encode } from './encoding.js'
import { matchLanguage } from './languages.js'

const toText = (string) => Text.of(string.split(/\r\n?|\n/))

/** saved 记录磁盘上的样子，为 null 表示这份草稿从未存盘或已被改过。 */
function createDocument({ name, path = null, bytes = null, content, encoding, eol, lossy = false, language }) {
  return {
    name,
    path,
    bytes,
    encoding,
    eol,
    lossy,
    language: language === undefined ? matchLanguage(name)?.name ?? null : language,
    languagePinned: false,
    reading: false,
    content,
    saved: { content, encoding, eol },
  }
}

// 新文档没有后缀可判断，按最适合随手记的 Markdown 上色。
const BLANK_LANGUAGE = 'Markdown'

export const createBlank = (name) =>
  createDocument({ name, content: Text.empty, encoding: 'utf-8', eol: '\r\n', language: BLANK_LANGUAGE })

/** 从文件字节建文档；mixedEol 表示原文件混用了多种换行符。 */
export function openDocument({ name, path, bytes }) {
  const { text, encoding, lossy } = detectAndDecode(bytes)
  const { eol, mixed } = detectLineEnding(text)
  return { doc: createDocument({ name, path, bytes, content: toText(text), encoding, eol, lossy }), mixedEol: mixed }
}

/** 换一种编码重新读取原始字节，用于识别错误时手动纠正。 */
export function reopenWithEncoding(doc, encoding) {
  const { text, lossy } = decode(doc.bytes, encoding)
  const content = toText(text)
  const { eol } = detectLineEnding(text)
  Object.assign(doc, { content, encoding, eol, lossy, saved: { content, encoding, eol } })
}

export function isDirty({ content, encoding, eol, saved }) {
  return !saved || encoding !== saved.encoding || eol !== saved.eol || !content.eq(saved.content)
}

export const isPristine = (doc) => !doc.path && !doc.bytes && !doc.content.length && !isDirty(doc)

/** 生成当前内容的快照；保存成功后交给 markSaved，保存期间的新输入仍算未保存。 */
export function snapshot({ content, encoding, eol }) {
  return { saved: { content, encoding, eol }, bytes: encode(content.toString(), encoding, eol) }
}

export function markSaved(doc, { saved, bytes }, { name, path }) {
  Object.assign(doc, { saved, bytes, name, path })
  // 存成 .txt 这类认不出的后缀时保留当前高亮，避免一保存颜色就消失。
  if (!doc.languagePinned) doc.language = matchLanguage(name)?.name ?? doc.language
}

export function toDraft(doc) {
  const { name, path, encoding, eol, language, languagePinned, reading } = doc
  return { name, path, encoding, eol, language, languagePinned, reading, text: doc.content.toString(), dirty: isDirty(doc) }
}

export function fromDraft({ text, dirty, languagePinned, reading = false, ...fields }) {
  const doc = createDocument({ ...fields, content: toText(text) })
  Object.assign(doc, { languagePinned, reading })
  if (dirty) doc.saved = null
  return doc
}
