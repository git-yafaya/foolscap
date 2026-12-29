// 验证百兆大文件极速打开（分块建树与编码预检）及非侵入式红笔标注核心与编辑器扩展。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { EditorState, Text } from '@codemirror/state'
import { openDocument, toText } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import {
  createAnnotationFromText,
  detachString,
  lineOfOffset,
  normalizeAnnotationPath,
  reanchorAnnotations,
  sanitizeAnnotation,
} from '../src/core/annotations.js'
import { MAX_HIGHLIGHT_LENGTH, shouldHighlight } from '../src/editor/editor.js'
import {
  buildRedPenDecorations,
  findAnnotationAt,
  redPenState,
  setAnnotationsEffect,
} from '../src/editor/red-pen.js'

const HUNDRED_MIB = 100 * 1024 * 1024

function repeatBytesToAtLeast(unitBytes, minBytes) {
  const count = Math.ceil(minBytes / unitBytes.length)
  const buffer = new Uint8Array(count * unitBytes.length)
  for (let i = 0, offset = 0; i < count; i++, offset += unitBytes.length) {
    buffer.set(unitBytes, offset)
  }
  return { buffer, count }
}

test('toText 多批分块建树与 Text.of(split) 在各类换行符下完全等价', () => {
  const cases = [
    '',
    'single line without eol',
    '\n',
    '\r',
    '\r\n',
    '\n\n\n',
    '\r\n\r\n\r\n',
    '\r\r\n\n\r',
    'a\nb\nc',
    'a\nb\nc\n',
    'a\r\nb\r\nc\r\n',
    'a\rb\rc\r',
    '\nleading newline',
    '\r\nleading crlf',
    'mixed\r\nline2\nline3\rline4\r\n\n中文与Emoji😀\r\n',
    Array.from({ length: 120 }, (_, i) => `第${i + 1}行 text`).join('\r\n') + '\r\n',
    Array.from({ length: 120 }, (_, i) => `第${i + 1}行 text`).join('\n'),
  ]

  for (const input of cases) {
    const expected = Text.of(input.split(/\r\n?|\n/))
    for (const batchSize of [1, 2, 3, 5, 32_768]) {
      const actual = toText(input, batchSize)
      assert.equal(actual.lines, expected.lines, `lines mismatch for batchSize=${batchSize}`)
      assert.equal(actual.length, expected.length, `length mismatch for batchSize=${batchSize}`)
      assert.equal(actual.toString(), expected.toString(), `content mismatch for batchSize=${batchSize}`)
      for (let lineNo = 1; lineNo <= expected.lines; lineNo++) {
        assert.equal(actual.line(lineNo).text, expected.line(lineNo).text)
      }
    }
  }
})

test('100 MiB UTF-8 与 GBK 文件 openDocument 均在 1 秒内无损完成', () => {
  const lineText = '第0001章 稿纸百兆大文件性能测试 Foolscap 100MiB benchmark line with 汉字标点。'
  const lineCRLF = `${lineText}\r\n`

  const utf8Unit = new TextEncoder().encode(lineCRLF)
  const { buffer: utf8Bytes, count: utf8Lines } = repeatBytesToAtLeast(utf8Unit, HUNDRED_MIB)
  const t0 = performance.now()
  const utf8Res = openDocument({ name: 'novel-utf8.txt', path: 'D:\\novel-utf8.txt', bytes: utf8Bytes })
  const utf8Ms = performance.now() - t0

  assert.equal(utf8Res.doc.encoding, 'utf-8')
  assert.equal(utf8Res.doc.lossy, false)
  assert.equal(utf8Res.doc.eol, '\r\n')
  assert.equal(utf8Res.mixedEol, false)
  assert.equal(utf8Res.doc.content.lines, utf8Lines + 1)
  assert.equal(utf8Res.doc.content.line(1).text, lineText)
  assert.equal(utf8Res.doc.content.line(utf8Lines).text, lineText)
  assert.equal(utf8Res.doc.content.line(utf8Lines + 1).text, '')
  assert.ok(utf8Ms < 1000, `100 MiB UTF-8 openDocument took ${utf8Ms.toFixed(1)} ms (>= 1000 ms)`)

  const gbkUnit = encode(`${lineText}\n`, 'gbk', '\r\n')
  const { buffer: gbkBytes, count: gbkLines } = repeatBytesToAtLeast(gbkUnit, HUNDRED_MIB)
  const t1 = performance.now()
  const gbkRes = openDocument({ name: 'novel-gbk.txt', path: 'D:\\novel-gbk.txt', bytes: gbkBytes })
  const gbkMs = performance.now() - t1

  assert.equal(gbkRes.doc.encoding, 'gbk')
  assert.equal(gbkRes.doc.lossy, false)
  assert.equal(gbkRes.doc.eol, '\r\n')
  assert.equal(gbkRes.mixedEol, false)
  assert.equal(gbkRes.doc.content.lines, gbkLines + 1)
  assert.equal(gbkRes.doc.content.line(1).text, lineText)
  assert.equal(gbkRes.doc.content.line(gbkLines).text, lineText)
  assert.ok(gbkMs < 1000, `100 MiB GBK openDocument took ${gbkMs.toFixed(1)} ms (>= 1000 ms)`)

  // 确认 2 MB 门槛对 100 MiB 文件关闭语法高亮。
  assert.equal(shouldHighlight({ language: 'Markdown', content: utf8Res.doc.content }), false)
  assert.equal(shouldHighlight({ language: 'Markdown', content: Text.of(['a'.repeat(MAX_HIGHLIGHT_LENGTH)]) }), true)

  // 极端病态单行 100 MiB 文件（1 行 × 104,857,600 字节）也应在 1 秒内瞬开。
  const singleLineBytes = new Uint8Array(HUNDRED_MIB).fill(0x61)
  const t2 = performance.now()
  const singleRes = openDocument({ name: 'single-100m.txt', path: 'D:\\single-100m.txt', bytes: singleLineBytes })
  const singleMs = performance.now() - t2
  assert.equal(singleRes.doc.content.lines, 1)
  assert.equal(singleRes.doc.content.length, HUNDRED_MIB)
  assert.equal(singleRes.doc.eol, '\r\n')
  assert.ok(singleMs < 1000, `100 MiB single-line openDocument took ${singleMs.toFixed(1)} ms (>= 1000 ms)`)
})

test('core/annotations: 路径归一化、数据清洗、摘录创建与行号换算', () => {
  assert.equal(normalizeAnnotationPath('D:/Docs/Notes/Draft.md'), 'd:\\docs\\notes\\draft.md')
  assert.equal(normalizeAnnotationPath('  C:\\Users\\Demo\\ReadMe.MD  '), 'c:\\users\\demo\\readme.md')
  assert.equal(normalizeAnnotationPath('/Users/Demo/File.md'), '/Users/Demo/File.md')
  assert.equal(normalizeAnnotationPath('   '), '')
  assert.equal(normalizeAnnotationPath(null), '')

  assert.equal(sanitizeAnnotation(null), null)
  assert.equal(sanitizeAnnotation({ from: 5, to: 5, quote: 'a' }), null)
  assert.equal(sanitizeAnnotation({ from: -1, to: 5, quote: 'a' }), null)
  assert.equal(sanitizeAnnotation({ from: 0, to: 3, quote: '   ' }), null)

  const cleaned = sanitizeAnnotation({
    from: 10.9,
    to: 15.2,
    quote: '核心句子',
    prefix: 'x'.repeat(50),
    suffix: 'y'.repeat(50),
    note: '  需要复核数据来源  ',
    createdAt: 1700000000000,
  })
  assert.equal(cleaned.from, 10)
  assert.equal(cleaned.to, 15)
  assert.equal(cleaned.prefix.length, 32)
  assert.equal(cleaned.suffix.length, 32)
  assert.equal(cleaned.note, '需要复核数据来源')
  assert.ok(cleaned.id.startsWith('rp_'))

  const text = '前文铺垫一二三四五六七八九十。\n这是需要红笔标记的关键句。\n后文收束说明。'
  const cmText = toText(text)
  const from = text.indexOf('关键句')
  const to = from + '关键句'.length

  const fromStr = createAnnotationFromText(text, { from, to, note: '重点' })
  const fromCm = createAnnotationFromText(cmText, { from, to, note: '重点' })
  assert.equal(fromStr.quote, '关键句')
  assert.equal(fromCm.quote, '关键句')
  assert.equal(fromStr.prefix, fromCm.prefix)
  assert.equal(fromStr.suffix, fromCm.suffix)
  assert.equal(createAnnotationFromText(cmText, { from: 0, to: 0 }), null)
  assert.equal(createAnnotationFromText('   \n  ', { from: 0, to: 5 }), null)

  // 超长选区自动截断至 2000 字符，detachString 兼容空串、代理对与超 4096 长串。
  assert.equal(detachString(''), '')
  assert.equal(detachString('稿纸😀测'), '稿纸😀测')
  const longDetached = detachString('甲'.repeat(5000))
  assert.equal(longDetached.length, 5000)
  const longText = '甲'.repeat(3000)
  const longAnn = createAnnotationFromText(longText, { from: 10, to: 2800 })
  assert.equal(longAnn.from, 10)
  assert.equal(longAnn.to, 2010)
  assert.equal(longAnn.quote.length, 2000)

  assert.equal(lineOfOffset(text, 0), 1)
  assert.equal(lineOfOffset(cmText, 0), 1)
  assert.equal(lineOfOffset(text, from), 2)
  assert.equal(lineOfOffset(cmText, from), 2)
  assert.equal(lineOfOffset(text, text.length + 100), 3)
  assert.equal(lineOfOffset(cmText, text.length + 100), 3)
})

test('core/annotations: reanchorAnnotations 精确命中、±8KB 上下文消歧、远距离全文重锚与超大文件零 toString 保护', () => {
  const base = '甲段开头：关键词。甲段结尾。\n' + '填充内容。'.repeat(20) + '\n乙段特殊前文：关键词。乙段特殊后文。\n'
  const origPos = base.indexOf('关键词', base.indexOf('乙段'))
  const ann = createAnnotationFromText(toText(base), {
    from: origPos,
    to: origPos + '关键词'.length,
    note: '核对乙段',
    id: 'rp_target',
  })

  // 1) 未变化时原位精确命中。
  const exact = reanchorAnnotations(toText(base), [ann])
  assert.equal(exact.length, 1)
  assert.equal(exact[0].from, origPos)

  // 2) ±8KB 局部偏移：插入前导文字后，即使前面存在更近的同名“关键词”，也优先匹配前后文一致的乙段。
  const shifted = '新增前导段落。\n'.repeat(15) + base
  const expectedShiftedPos = shifted.indexOf('关键词', shifted.indexOf('乙段'))
  const localHit = reanchorAnnotations(toText(shifted), [ann])
  assert.equal(localHit.length, 1)
  assert.equal(localHit[0].from, expectedShiftedPos)
  assert.equal(localHit[0].note, '核对乙段')

  // 3) 偏移超过 ±8KB（+16KB），中小文件走全文重锚成功找回。
  const farShifted = '远距离新增内容。'.repeat(2200) + base
  const expectedFarPos = farShifted.indexOf('关键词', farShifted.indexOf('乙段'))
  assert.ok(expectedFarPos - ann.from > 8192)
  const farHit = reanchorAnnotations(toText(farShifted), [ann])
  assert.equal(farHit.length, 1)
  assert.equal(farHit[0].from, expectedFarPos)

  // 4) 原句被删除时自动丢弃。
  assert.deepEqual(reanchorAnnotations(toText('完全重写后的全新正文'), [ann]), [])

  // 5) 超过 5 MB 的超大 Text 绝不调用 toString()，局部窗口内仍可正常重锚，窗口外优雅丢弃。
  const hugeLen = 6_000_000
  const needle = '唯一目标句'
  const targetStart = 100_120
  const mockHugeReader = {
    length: hugeLen,
    sliceString(from, to) {
      const len = Math.max(0, to - from)
      const buf = 'x'.repeat(len)
      if (to <= targetStart || from >= targetStart + needle.length) return buf
      let out = ''
      for (let pos = from; pos < to; pos++) {
        out += pos >= targetStart && pos < targetStart + needle.length ? needle[pos - targetStart] : 'x'
      }
      return out
    },
    toString() {
      throw new Error('不应在 >5MB 文档上调用 toString()')
    },
  }
  const nearAnn = { id: 'rp_near', from: 100_000, to: 100_005, quote: needle, prefix: '', suffix: '', note: '', createdAt: 1 }
  const missingAnn = { id: 'rp_miss', from: 200_000, to: 200_005, quote: '不存在句子', prefix: '', suffix: '', note: '', createdAt: 2 }
  const hugeAnchored = reanchorAnnotations(mockHugeReader, [nearAnn, missingAnn])
  assert.equal(hugeAnchored.length, 1)
  assert.equal(hugeAnchored[0].id, 'rp_near')
  assert.equal(hugeAnchored[0].from, targetStart)
  assert.equal(hugeAnchored[0].to, targetStart + needle.length)
})

test('editor/red-pen: StateField 编辑偏移映射、引用不变性、删除丢弃与重叠装饰构建', () => {
  let state = EditorState.create({
    doc: '第一行：红笔划重点，保留批注。\n第二行：尾声文本。',
    extensions: [redPenState],
  })

  const quote1 = '红笔划重点'
  const from1 = state.doc.toString().indexOf(quote1)
  const to1 = from1 + quote1.length
  const ann1 = createAnnotationFromText(state.doc, { from: from1, to: to1, note: '确认措辞', id: 'rp_1' })
  const ann2 = createAnnotationFromText(state.doc, { from: from1 + 2, to: to1 + 3, note: '', id: 'rp_2' })

  state = state.update({ effects: setAnnotationsEffect.of([ann2, ann1]) }).state
  const initial = state.field(redPenState)
  assert.deepEqual(
    initial.map((item) => item.id),
    ['rp_1', 'rp_2'],
  )

  // 验证 buildRedPenDecorations 可正确生成重叠红笔与角标装饰。
  const decos = buildRedPenDecorations(initial)
  const collected = []
  decos.between(0, state.doc.length, (from, to, value) => {
    collected.push({ from, to, class: value.spec.class ?? null, widget: Boolean(value.spec.widget) })
  })
  assert.ok(collected.some((d) => d.from === from1 && d.to === to1 && d.class === 'cm-redpen cm-redpen-has-note'))
  assert.ok(collected.some((d) => d.from === to1 && d.to === to1 && d.widget === true))
  assert.ok(collected.some((d) => d.from === from1 + 2 && d.to === to1 + 3 && d.class === 'cm-redpen'))

  // 在标注之后追加文字，不影响标注偏移与引用，应返回同一数组引用避免无谓落盘。
  const beforeTailEdit = state.field(redPenState)
  state = state.update({ changes: { from: state.doc.length, insert: '追加内容' } }).state
  assert.equal(state.field(redPenState), beforeTailEdit)

  // 在标注之前插入 4 个字符，两条标注同步右移 4 位且正文保持不变。
  state = state.update({ changes: { from: 0, insert: '【前】' } }).state
  const shifted = state.field(redPenState)
  assert.notEqual(shifted, beforeTailEdit)
  assert.equal(shifted[0].from, from1 + 3)
  assert.equal(shifted[0].to, to1 + 3)
  assert.equal(shifted[0].quote, quote1)

  // 在标注内部替换字符，quote 同步更新。
  state = state.update({ changes: { from: shifted[0].from + 2, to: shifted[0].from + 3, insert: '标' } }).state
  const edited = state.field(redPenState)
  assert.equal(edited[0].quote, '红笔标重点')

  // 彻底删空标注区间后自动移除对应标注。
  state = state.update({ changes: { from: edited[0].from, to: edited[1].to, insert: '' } }).state
  assert.deepEqual(state.field(redPenState), [])

  // findAnnotationAt 光标命中与选区重叠查询。
  assert.equal(findAnnotationAt(initial, from1)?.id, 'rp_1')
  assert.equal(findAnnotationAt(initial, to1 + 2)?.id, 'rp_2')
  assert.equal(findAnnotationAt(initial, 0, 2), null)
  assert.equal(findAnnotationAt(initial, from1 - 1, from1 + 1)?.id, 'rp_1')
})

test('styles/red-pen.css 遵守半透明选区保护与高对比度兜底约定，且 editor.js 关闭文档时释放 EditorState', async () => {
  const css = await readFile(new URL('../src/styles/red-pen.css', import.meta.url), 'utf8')
  assert.match(css, /--redpen:\s*color-mix\(in oklab,/)
  assert.match(css, /\.cm-editor\s+\.cm-redpen\s*\{[\s\S]*?background:\s*color-mix\(in oklab,\s*transparent,/)
  assert.match(css, /\.cm-editor\s+\.cm-redpen-has-note\s*\{[\s\S]*?background:\s*color-mix\(in oklab,\s*transparent,/)
  assert.match(css, /\.cm-editor\s+\.cm-redpen-badge\s*\{[\s\S]*?background:\s*color-mix\(in oklab,\s*transparent,/)
  assert.match(css, /@media\s*\(forced-colors:\s*active\)/)

  const editorSrc = await readFile(new URL('../src/editor/editor.js', import.meta.url), 'utf8')
  assert.match(editorSrc, /workspace\.on\('remove'[\s\S]*?sessions\.delete\(doc\)[\s\S]*?if \(current === doc\)[\s\S]*?view\.setState\(EditorState\.create\(\)\)/)
})
