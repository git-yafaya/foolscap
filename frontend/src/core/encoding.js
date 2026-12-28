// 本模块负责文件字节与文本的互转：识别编码和换行符，保存时按原样写回。

export const ENCODINGS = [
  { id: 'utf-8', label: 'UTF-8' },
  { id: 'utf-8-bom', label: 'UTF-8 BOM' },
  { id: 'utf-16le', label: 'UTF-16 LE' },
  { id: 'utf-16be', label: 'UTF-16 BE' },
  { id: 'gbk', label: 'GBK' },
]

export const LINE_ENDINGS = [
  { id: '\r\n', label: 'CRLF', hint: 'Windows' },
  { id: '\n', label: 'LF', hint: 'macOS / Linux' },
  { id: '\r', label: 'CR', hint: '旧版 Mac' },
]

/** 取编码或换行符的显示名称。 */
export const labelOf = (list, id) => list.find((item) => item.id === id).label

const BOMS = {
  'utf-8-bom': [0xef, 0xbb, 0xbf],
  'utf-16le': [0xff, 0xfe],
  'utf-16be': [0xfe, 0xff],
}

const startsWith = (bytes, prefix) => prefix.every((byte, i) => bytes[i] === byte)

/** 用指定编码解码。lossy 表示内容无法无损还原，不能写回原文件。 */
export function decode(bytes, encoding) {
  const label = encoding === 'utf-8-bom' ? 'utf-8' : encoding
  try {
    const text = new TextDecoder(label, { fatal: true }).decode(bytes)
    // 出现 NUL 说明是二进制文件，或缺少 BOM 的 UTF-16。
    return { text, encoding, lossy: text.includes('\0') }
  } catch {
    return { text: new TextDecoder(label).decode(bytes), encoding, lossy: true }
  }
}

/** 识别编码并解码：先看 BOM，再依次尝试 UTF-8 和 GBK。 */
export function detectAndDecode(bytes) {
  const marked = Object.keys(BOMS).find((id) => startsWith(bytes, BOMS[id]))
  if (marked) return decode(bytes, marked)
  const utf8 = decode(bytes, 'utf-8')
  if (!utf8.lossy || utf8.text.includes('\0')) return utf8
  const gbk = decode(bytes, 'gbk')
  return gbk.lossy ? utf8 : gbk
}

/** 找出占多数的换行符；没有换行时用 Windows 默认的 CRLF。 */
export function detectLineEnding(text) {
  const counts = { '\r\n': 0, '\n': 0, '\r': 0 }
  for (const [ending] of text.matchAll(/\r\n|\n|\r/g)) counts[ending]++
  const used = Object.keys(counts).filter((id) => counts[id] > 0)
  used.sort((a, b) => counts[b] - counts[a])
  return { eol: used[0] ?? '\r\n', mixed: used.length > 1 }
}

let gbkTable

/** 浏览器只能解码 GBK，这里用解码器反推出编码表。 */
function getGbkTable() {
  if (gbkTable) return gbkTable
  gbkTable = new Map()
  const decoder = new TextDecoder('gbk')
  for (let lead = 0x81; lead <= 0xfe; lead++) {
    for (let trail = 0x40; trail <= 0xfe; trail++) {
      const char = decoder.decode(Uint8Array.of(lead, trail))
      if (char.length === 1 && char !== '\ufffd' && !gbkTable.has(char)) gbkTable.set(char, [lead, trail])
    }
  }
  return gbkTable
}

function encodeGbk(text) {
  const table = getGbkTable()
  const bytes = new Uint8Array(text.length * 2)
  const missing = new Set()
  let length = 0
  for (const char of text) {
    const code = char.codePointAt(0)
    if (code < 0x80) {
      bytes[length++] = code
      continue
    }
    const pair = table.get(char)
    if (!pair) {
      missing.add(char)
      continue
    }
    bytes[length++] = pair[0]
    bytes[length++] = pair[1]
  }
  if (missing.size) {
    throw new Error(`GBK 无法表示「${[...missing].slice(0, 5).join('')}」，请改用 UTF-8 保存。`)
  }
  return bytes.slice(0, length)
}

function encodeUtf16(text, littleEndian) {
  const view = new DataView(new ArrayBuffer(text.length * 2))
  for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), littleEndian)
  return new Uint8Array(view.buffer)
}

/** 把以 \n 换行的文本编码成文件字节；有字符存不下时抛错，绝不写出问号。 */
export function encode(text, encoding, eol) {
  const content = eol === '\n' ? text : text.replaceAll('\n', eol)
  let body
  if (encoding === 'gbk') body = encodeGbk(content)
  else if (encoding.startsWith('utf-16')) body = encodeUtf16(content, encoding === 'utf-16le')
  else body = new TextEncoder().encode(content)
  const bom = BOMS[encoding] ?? []
  const bytes = new Uint8Array(bom.length + body.length)
  bytes.set(bom)
  bytes.set(body, bom.length)
  return bytes
}
