import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decode, detectAndDecode, detectLineEnding, encode, ENCODINGS } from '../src/core/encoding.js'

const SAMPLE = '稿纸 Foolscap\n第二行，€ ①\n'

test('每种编码和换行符写出后都能识别并原样读回', () => {
  for (const { id } of ENCODINGS) {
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

test('GBK 字节与标准一致', () => {
  assert.deepEqual([...encode('中文', 'gbk', '\n')], [0xd6, 0xd0, 0xce, 0xc4])
})

test('GBK 存不下的字符会报错，不会写成问号', () => {
  assert.throws(() => encode('好😀', 'gbk', '\n'), /😀/)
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
  assert.deepEqual(detectLineEnding('a\nb\nc\r\n'), { eol: '\n', mixed: true })
})
