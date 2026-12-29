// 本模块负责文件字节与文本的互转：识别编码和换行符，保存时按原样写回。

export const ENCODINGS = [
  { id: 'utf-8', label: 'UTF-8' },
  { id: 'utf-8-bom', label: 'UTF-8 BOM' },
  { id: 'utf-16le', label: 'UTF-16 LE' },
  { id: 'utf-16be', label: 'UTF-16 BE' },
  { id: 'gbk', label: 'GBK' },
  { id: 'big5', label: 'Big5' },
  { id: 'shift_jis', label: 'Shift_JIS' },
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

const PREFLIGHT_THRESHOLD = 131_072
const PREFLIGHT_BYTES = 65_536

const startsWith = (bytes, prefix) => prefix.every((byte, i) => bytes[i] === byte)

const isSingleCodePoint = (text) => text.length === 1 || (text.length === 2 && text.codePointAt(0) > 0xffff)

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

/** 严格解码候选旧编码；超大缓冲先流式抽检前 64 KB，失败时毫秒内淘汰避免浪费百兆内存。 */
function tryFatalDecode(bytes, encoding) {
  try {
    if (bytes.length > PREFLIGHT_THRESHOLD) {
      new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(0, PREFLIGHT_BYTES), { stream: true })
    }
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
    return { text, encoding, lossy: false }
  } catch {
    return null
  }
}

/** 识别编码并解码：先看 BOM，再用原生 NUL 检出与快速淘汰依次尝试 UTF-8、GBK、Big5 与 Shift_JIS。 */
export function detectAndDecode(bytes) {
  const marked = Object.keys(BOMS).find((id) => startsWith(bytes, BOMS[id]))
  if (marked) return decode(bytes, marked)
  // 直接在 Uint8Array 上扫描 0x00（C++ memchr，零分配），避免对二进制或无 BOM UTF-16 做多余尝试。
  if (bytes.includes(0)) {
    return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8', lossy: true }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { text, encoding: 'utf-8', lossy: false }
  } catch {
    // 非法 UTF-8 继续探测东亚旧编码。
  }
  for (const encoding of ['gbk', 'big5', 'shift_jis']) {
    const candidate = tryFatalDecode(bytes, encoding)
    if (candidate) return candidate
  }
  return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8', lossy: true }
}

/** 找出占多数的换行符；基于 indexOf 零正则零分配扫描，百兆文件毫秒级完成，没有换行时默认 CRLF。 */
export function detectLineEnding(text) {
  let nextCR = text.indexOf('\r')
  let nextLF = text.indexOf('\n')
  if (nextCR === -1) {
    return { eol: nextLF === -1 ? '\r\n' : '\n', mixed: false }
  }
  if (nextLF === -1) {
    return { eol: '\r', mixed: false }
  }
  let crlf = 0
  let lf = 0
  let cr = 0
  while (nextCR !== -1 && nextLF !== -1) {
    if (nextCR < nextLF) {
      if (nextCR + 1 === nextLF) {
        crlf++
        const pos = nextLF + 1
        nextCR = text.indexOf('\r', pos)
        nextLF = text.indexOf('\n', pos)
      } else {
        cr++
        nextCR = text.indexOf('\r', nextCR + 1)
      }
    } else {
      lf++
      nextLF = text.indexOf('\n', nextLF + 1)
    }
  }
  while (nextCR !== -1) {
    cr++
    nextCR = text.indexOf('\r', nextCR + 1)
  }
  while (nextLF !== -1) {
    lf++
    nextLF = text.indexOf('\n', nextLF + 1)
  }
  const used = [
    ['\r\n', crlf],
    ['\n', lf],
    ['\r', cr],
  ].filter(([, count]) => count > 0)
  used.sort((a, b) => b[1] - a[1])
  return { eol: used[0]?.[0] ?? '\r\n', mixed: used.length > 1 }
}

const LEGACY_SPECS = {
  gbk: {
    singleRanges: [],
    leadRanges: [[0x81, 0xfe]],
    trailRanges: [[0x40, 0xfe]],
    extras: [],
  },
  big5: {
    singleRanges: [],
    // 优先扫描标准 Big5 主区（0xa1..0xfe），再补 HKSCS 扩展区（0x81..0xa0），确保常用繁体字落到规范字节对。
    leadRanges: [[0xa1, 0xfe], [0x81, 0xa0]],
    trailRanges: [[0x40, 0x7e], [0xa1, 0xfe]],
    extras: [],
  },
  shift_jis: {
    // 0xa1..0xdf 为单字节半角片假名；¥ 与 ‾ 按 WHATWG Shift_JIS 规范映射到 0x5c / 0x7e。
    singleRanges: [[0xa1, 0xdf]],
    leadRanges: [[0x81, 0x9f], [0xe0, 0xfc]],
    trailRanges: [[0x40, 0x7e], [0x80, 0xfc]],
    extras: [
      ['\u00a5', [0x5c]],
      ['\u203e', [0x7e]],
    ],
  },
}

const MAX_MISSING_PREVIEW = 5
const legacyTables = new Map()

/** 浏览器只内置旧版东亚编码的解码器，这里按需反推出编码表并缓存（BMP 走定长数组，星面字符走 Map）。 */
function getLegacyTable(encoding) {
  let table = legacyTables.get(encoding)
  if (table) return table
  const { singleRanges, leadRanges, trailRanges, extras } = LEGACY_SPECS[encoding]
  const bmp = new Uint16Array(0x10000)
  const astral = new Map()
  const decoder = new TextDecoder(encoding)

  const register = (char, bytes) => {
    const code = char.codePointAt(0)
    if (code < 0x10000) {
      if (bmp[code]) return
      bmp[code] = bytes.length === 1 ? bytes[0] : (bytes[0] << 8) | bytes[1]
    } else if (!astral.has(code)) {
      astral.set(code, bytes)
    }
  }

  for (const [char, bytes] of extras) register(char, bytes)

  const singleBuf = new Uint8Array(1)
  for (const [start, end] of singleRanges) {
    for (let byte = start; byte <= end; byte++) {
      singleBuf[0] = byte
      const char = decoder.decode(singleBuf)
      if (isSingleCodePoint(char) && char !== '\ufffd') register(char, [byte])
    }
  }
  const pairBuf = new Uint8Array(2)
  for (const [leadStart, leadEnd] of leadRanges) {
    for (let lead = leadStart; lead <= leadEnd; lead++) {
      pairBuf[0] = lead
      for (const [trailStart, trailEnd] of trailRanges) {
        for (let trail = trailStart; trail <= trailEnd; trail++) {
          pairBuf[1] = trail
          const char = decoder.decode(pairBuf)
          if (isSingleCodePoint(char) && char !== '\ufffd') register(char, [lead, trail])
        }
      }
    }
  }

  table = { bmp, astral }
  legacyTables.set(encoding, table)
  return table
}

/** 按反推码表编码单/双字节旧编码，遇到无法表示的字符立即中止并报错。 */
function encodeLegacy(text, encoding) {
  const { bmp, astral } = getLegacyTable(encoding)
  const bytes = new Uint8Array(text.length * 2)
  const missing = new Set()
  let length = 0
  for (let i = 0, len = text.length; i < len; i++) {
    const unit = text.charCodeAt(i)
    if (unit < 0x80) {
      bytes[length++] = unit
      continue
    }
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < len) {
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000
        const mapped = astral.get(cp)
        if (mapped) {
          for (const byte of mapped) bytes[length++] = byte
        } else {
          missing.add(text.slice(i, i + 2))
          if (missing.size >= MAX_MISSING_PREVIEW) break
        }
        i++
        continue
      }
    }
    const packed = bmp[unit]
    if (!packed) {
      missing.add(text[i])
      if (missing.size >= MAX_MISSING_PREVIEW) break
      continue
    }
    if (packed > 0xff) {
      bytes[length++] = packed >> 8
      bytes[length++] = packed & 0xff
    } else {
      bytes[length++] = packed
    }
  }
  if (missing.size) {
    throw new Error(`${labelOf(ENCODINGS, encoding)} 无法表示「${[...missing].join('')}」，请改用 UTF-8 保存。`)
  }
  return length === bytes.length ? bytes : bytes.slice(0, length)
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
  if (encoding in LEGACY_SPECS) body = encodeLegacy(content, encoding)
  else if (encoding.startsWith('utf-16')) body = encodeUtf16(content, encoding === 'utf-16le')
  else body = new TextEncoder().encode(content)
  const bom = BOMS[encoding] ?? []
  if (!bom.length) return body
  const bytes = new Uint8Array(bom.length + body.length)
  bytes.set(bom)
  bytes.set(body, bom.length)
  return bytes
}
