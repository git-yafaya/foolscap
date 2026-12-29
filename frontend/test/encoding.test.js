import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decode, detectAndDecode, detectLineEnding, encode, ENCODINGS, labelOf } from '../src/core/encoding.js'

const SAMPLE = '稿纸 Foolscap\n第二行，€ ①\n'
const AUTO_DETECTED = ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be', 'gbk']

test('每种编码和换行符写出后都能识别并原样读回', () => {
  for (const id of AUTO_DETECTED) {
    for (const eol of ['\r\n', '\n', '\r']) {
      const bytes = encode(SAMPLE, id, eol)
      const opened = detectAndDecode(bytes)
      assert.deepEqual([opened.encoding, opened.lossy], [id, false])
      assert.deepEqual(detectLineEnding(opened.text), { eol, mixed: false })
      assert.equal(opened.text, SAMPLE.replaceAll('\n', eol))
      assert.deepEqual(encode(opened.text.replaceAll(eol, '\n'), id, eol), bytes)
    }
  }
})

test('ENCODINGS 列出 Big5 与 Shift_JIS 且标签正确', () => {
  assert.equal(labelOf(ENCODINGS, 'big5'), 'Big5')
  assert.equal(labelOf(ENCODINGS, 'shift_jis'), 'Shift_JIS')
})

test('GBK 字节与标准一致', () => {
  assert.deepEqual([...encode('中文', 'gbk', '\n')], [0xd6, 0xd0, 0xce, 0xc4])
})

test('GBK 存不下的字符会报错，不会写成问号', () => {
  assert.throws(() => encode('好😀', 'gbk', '\n'), /GBK 无法表示「😀」/)
})

test('Big5 无损往返、字节规范且拒绝无法表示的字符', () => {
  assert.deepEqual([...encode('中文', 'big5', '\n')], [0xa4, 0xa4, 0xa4, 0xe5])
  const sample = '繁體中文稿紙測試\n第二行，€\n'
  for (const eol of ['\r\n', '\n', '\r']) {
    const bytes = encode(sample, 'big5', eol)
    const opened = decode(bytes, 'big5')
    assert.deepEqual([opened.encoding, opened.lossy], ['big5', false])
    assert.deepEqual(detectLineEnding(opened.text), { eol, mixed: false })
    assert.equal(opened.text, sample.replaceAll('\n', eol))
    assert.deepEqual(encode(opened.text.replaceAll(eol, '\n'), 'big5', eol), bytes)
  }
  assert.throws(() => encode('繁體😀', 'big5', '\n'), /Big5 无法表示「😀」/)
  assert.throws(() => encode('简体纸', 'big5', '\n'), /Big5 无法表示「简纸」/)
})

test('Shift_JIS 无损往返、支持半角片假名与 ¥/‾ 映射、自动识别并拒绝无法表示的字符', () => {
  assert.deepEqual([...encode('日ｶ¥‾', 'shift_jis', '\n')], [0x93, 0xfa, 0xb6, 0x5c, 0x7e])
  const sample = '日本語テスト・ｶﾀｶﾅ 123\n第二行\n'
  for (const eol of ['\r\n', '\n', '\r']) {
    const bytes = encode(sample, 'shift_jis', eol)
    const opened = decode(bytes, 'shift_jis')
    assert.deepEqual([opened.encoding, opened.lossy], ['shift_jis', false])
    assert.deepEqual(detectLineEnding(opened.text), { eol, mixed: false })
    assert.equal(opened.text, sample.replaceAll('\n', eol))
    assert.deepEqual(encode(opened.text.replaceAll(eol, '\n'), 'shift_jis', eol), bytes)
  }
  // 单字节半角片假名紧跟空格在 UTF-8 / GBK / Big5 下均非法，应回退识别为 Shift_JIS。
  const sjisOnly = encode('ｶ 123\n', 'shift_jis', '\n')
  assert.deepEqual(detectAndDecode(sjisOnly), { text: 'ｶ 123\n', encoding: 'shift_jis', lossy: false })
  assert.throws(() => encode('日本語😀', 'shift_jis', '\n'), /Shift_JIS 无法表示「😀」/)
  assert.throws(() => encode('日本語€', 'shift_jis', '\n'), /Shift_JIS 无法表示「€」/)
})

test('二进制和缺少 BOM 的 UTF-16 标记为不可写回', () => {
  assert.equal(detectAndDecode(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xff)).lossy, true)
  const withoutBom = encode('abc', 'utf-16le', '\n').slice(2)
  assert.equal(detectAndDecode(withoutBom).lossy, true)
  assert.deepEqual(decode(withoutBom, 'utf-16le'), { text: 'abc', encoding: 'utf-16le', lossy: false })
})

test('空文件和混用换行符', () => {
  assert.deepEqual(detectAndDecode(new Uint8Array()), { text: '', encoding: 'utf-8', lossy: false })
  assert.deepEqual(detectLineEnding(''), { eol: '\r\n', mixed: false })
  assert.deepEqual(detectLineEnding('纯单行没有换行'), { eol: '\r\n', mixed: false })
  assert.deepEqual(detectLineEnding('a\nb\nc\r\n'), { eol: '\n', mixed: true })
  assert.deepEqual(detectLineEnding('a\rb\rc'), { eol: '\r', mixed: false })
  // 相邻混合换行与数量相同时的稳定优先级：\r\n > \n > \r
  assert.deepEqual(detectLineEnding('a\r\r\nb'), { eol: '\r\n', mixed: true })
  assert.deepEqual(detectLineEnding('a\n\r\nb'), { eol: '\r\n', mixed: true })
  assert.deepEqual(detectLineEnding('a\r\n\nb'), { eol: '\r\n', mixed: true })
  assert.deepEqual(detectLineEnding('a\r\n\rb'), { eol: '\r\n', mixed: true })
  assert.deepEqual(detectLineEnding('a\nb\rc'), { eol: '\n', mixed: true })
})

test('超大旧编码缓冲在 64 KB 流式预检边界跨双字节字符仍可无损识别，且 NUL 字节快速标为不可写回', () => {
  // 构造 > 131072 字节的 GBK / Shift_JIS，并特意把汉字起始字节放到 65535 以覆盖跨块边界。
  const gbkUnit = encode('汉', 'gbk', '\n')
  const gbkBytes = new Uint8Array(160_001)
  gbkBytes[0] = 0x41 // 'A' 让后续双字节字符正好跨过 65535/65536 边界
  for (let i = 1; i + 1 < gbkBytes.length; i += 2) {
    gbkBytes[i] = gbkUnit[0]
    gbkBytes[i + 1] = gbkUnit[1]
  }
  const gbkOpened = detectAndDecode(gbkBytes)
  assert.equal(gbkOpened.encoding, 'gbk')
  assert.equal(gbkOpened.lossy, false)
  assert.equal(gbkOpened.text.length, 1 + 80_000)

  // Shift_JIS 专属单字节半角片假名 + 空格，大于 131072 字节时 GBK/Big5 预检快速淘汰后准确落到 Shift_JIS。
  const sjisUnit = encode('ｶ 123\n', 'shift_jis', '\n')
  const sjisCount = Math.ceil(150_000 / sjisUnit.length)
  const sjisBytes = new Uint8Array(sjisCount * sjisUnit.length)
  for (let i = 0, off = 0; i < sjisCount; i++, off += sjisUnit.length) sjisBytes.set(sjisUnit, off)
  const sjisOpened = detectAndDecode(sjisBytes)
  assert.equal(sjisOpened.encoding, 'shift_jis')
  assert.equal(sjisOpened.lossy, false)

  // 含 NUL 字节的超大缓冲直接走原生 0x00 检测标记 lossy。
  const binBytes = new Uint8Array(150_000).fill(0x61)
  binBytes[binBytes.length - 1] = 0
  assert.equal(detectAndDecode(binBytes).lossy, true)

  // 无法表示的字符超过 5 个时报错只展示前 5 个唯一字符（含代理对 emoji）。
  assert.throws(() => encode('😀😁😂😃😄😅😆', 'gbk', '\n'), /GBK 无法表示「😀😁😂😃😄」/)
})
