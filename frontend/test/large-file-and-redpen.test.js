// 验证百兆大文件极速打开（分块建树与编码预检）及非侵入式红笔标注核心与编辑器扩展。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { history, isolateHistory, redo, undo } from '@codemirror/commands'
import { EditorState, Text } from '@codemirror/state'
import { createBlank, fromDraft, isPristine, openDocument, toDraft, toText } from '../src/core/document.js'
import { decode, encode } from '../src/core/encoding.js'
import {
  RAW_BYTES_RELEASE_THRESHOLD,
  fileBaseName,
  isWinDrivePath,
  normalizePathKey,
  normalizeWinPath,
  samePath,
  splitFilePath,
} from '../src/core/paths.js'
import {
  ANNOTATION_KINDS,
  MAX_QUOTE_LENGTH,
  createAnnotationFromText,
  detachString,
  findAnnotationAt as coreFindAnnotationAt,
  lineOfOffset,
  normalizeAnnotationPath,
  reanchorAnnotations,
  reanchorAnnotationsPartitioned,
  sanitizeAnnotation,
} from '../src/core/annotations.js'
import { MAX_HIGHLIGHT_LENGTH, shouldHighlight } from '../src/editor/editor.js'
import {
  buildRedPenDecorations,
  findAnnotationAt,
  redPenState,
  removeAnnotationEffect,
  setAnnotationsEffect,
} from '../src/editor/red-pen.js'
import {
  applyReaderAnnotations,
  getReaderSelectionRange,
  locateQuoteInContent,
} from '../src/views/reader-annotations.js'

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

test('core/paths: 路径工具与大文件释放阈值单一真源', () => {
  assert.equal(RAW_BYTES_RELEASE_THRESHOLD, 2 * 1024 * 1024)
  assert.equal(isWinDrivePath('D:/Docs/Test.md'), true)
  assert.equal(isWinDrivePath('  c:\\a.txt  '), true)
  assert.equal(isWinDrivePath('/Users/demo/a.txt'), false)
  assert.equal(isWinDrivePath(null), false)
  assert.equal(normalizeWinPath('D:/Docs/Test.MD'), 'd:\\docs\\test.md')
  assert.equal(normalizePathKey('  D:/Docs/Test.MD  '), 'd:\\docs\\test.md')
  assert.equal(normalizePathKey('/Users/Demo/File.md'), '/Users/Demo/File.md')
  assert.equal(normalizePathKey('   '), '')
  assert.equal(normalizeAnnotationPath, normalizePathKey)
  assert.equal(samePath('D:/Docs/A.md', 'd:\\docs\\a.md'), true)
  assert.equal(samePath('/a/b', '/a/B'), false)
  assert.equal(samePath('', ''), false)
  assert.equal(fileBaseName('C:\\dir\\notes.md'), 'notes.md')
  assert.equal(fileBaseName('/a/b/c.txt'), 'c.txt')
  assert.equal(fileBaseName('notes.md'), 'notes.md')
  assert.deepEqual(splitFilePath('C:\\dir\\sub\\notes.md'), { name: 'notes.md', dir: 'C:\\dir\\sub' })
  assert.deepEqual(splitFilePath('notes.md'), { name: 'notes.md', dir: '' })
})

test('core/annotations: 路径归一化、三种校对类型兼容、数据清洗、摘录创建与行号换算', () => {
  assert.deepEqual(ANNOTATION_KINDS, ['mark', 'replace', 'note'])
  assert.equal(coreFindAnnotationAt, findAnnotationAt)
  assert.equal(normalizeAnnotationPath('D:/Docs/Notes/Draft.md'), 'd:\\docs\\notes\\draft.md')
  assert.equal(normalizeAnnotationPath('  C:\\Users\\Demo\\ReadMe.MD  '), 'c:\\users\\demo\\readme.md')
  assert.equal(normalizeAnnotationPath('/Users/Demo/File.md'), '/Users/Demo/File.md')
  assert.equal(normalizeAnnotationPath('   '), '')
  assert.equal(normalizeAnnotationPath(null), '')

  assert.equal(sanitizeAnnotation(null), null)
  assert.equal(sanitizeAnnotation({ from: 5, to: 5, quote: 'a' }), null)
  assert.equal(sanitizeAnnotation({ from: -1, to: 5, quote: 'a' }), null)
  assert.equal(sanitizeAnnotation({ from: 0, to: 3, quote: '   ' }), null)

  // 兼容 v0.7.0 旧数据：缺少 kind 字段时自动按 replacement / note 推断类型。
  const legacyMark = sanitizeAnnotation({ from: 0, to: 2, quote: '旧划', note: '' })
  assert.equal(legacyMark.kind, 'mark')
  assert.equal(legacyMark.replacement, '')

  const legacyNote = sanitizeAnnotation({ from: 0, to: 2, quote: '旧注', note: '需核对' })
  assert.equal(legacyNote.kind, 'note')
  assert.equal(legacyNote.replacement, '')

  const inferredReplace = sanitizeAnnotation({ from: 0, to: 2, quote: '旧词', replacement: '新词' })
  assert.equal(inferredReplace.kind, 'replace')
  assert.equal(inferredReplace.replacement, '新词')

  const cleaned = sanitizeAnnotation({
    from: 10.9,
    to: 15.2,
    kind: 'replace',
    quote: '核心句子',
    replacement: '改'.repeat(2500),
    prefix: 'x'.repeat(50),
    suffix: 'y'.repeat(50),
    note: '  需要复核数据来源  ',
    createdAt: 1700000000000,
  })
  assert.equal(cleaned.kind, 'replace')
  assert.equal(cleaned.from, 10)
  assert.equal(cleaned.to, 15)
  assert.equal(cleaned.replacement.length, 2000)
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
  assert.equal(fromStr.kind, 'note')
  assert.equal(fromStr.quote, '关键句')
  assert.equal(fromCm.quote, '关键句')
  assert.equal(fromStr.prefix, fromCm.prefix)
  assert.equal(fromStr.suffix, fromCm.suffix)
  const replaceAnn = createAnnotationFromText(cmText, {
    from,
    to,
    kind: 'replace',
    replacement: '核心表述',
    note: '更精准',
  })
  assert.equal(replaceAnn.kind, 'replace')
  assert.equal(replaceAnn.replacement, '核心表述')
  assert.equal(replaceAnn.note, '更精准')
  assert.equal(createAnnotationFromText(cmText, { from: 0, to: 0 }), null)
  assert.equal(createAnnotationFromText('   \n  ', { from: 0, to: 5 }), null)

  // #25 选区超过 2000 字符上限时直接拒绝（绝不静默截断），恰好 2000 字符正常创建，且完整保留首尾缩进与换行。
  assert.equal(MAX_QUOTE_LENGTH, 2000)
  assert.equal(detachString(''), '')
  assert.equal(detachString('稿纸😀测'), '稿纸😀测')
  const longDetached = detachString('甲'.repeat(5000))
  assert.equal(longDetached.length, 5000)
  const longText = '甲'.repeat(3000)
  assert.equal(createAnnotationFromText(longText, { from: 10, to: 2800 }), null)
  const exactLimitAnn = createAnnotationFromText(longText, { from: 10, to: 2010 })
  assert.equal(exactLimitAnn.from, 10)
  assert.equal(exactLimitAnn.to, 2010)
  assert.equal(exactLimitAnn.quote.length, 2000)

  const indentedCode = '    b()\n    next()'
  const indentedAnn = createAnnotationFromText(indentedCode, {
    from: 0,
    to: 8,
    kind: 'replace',
    replacement: '    c()\n',
  })
  assert.equal(indentedAnn.quote, '    b()\n')
  assert.equal(indentedAnn.replacement, '    c()\n')

  assert.equal(lineOfOffset(text, 0), 1)
  assert.equal(lineOfOffset(cmText, 0), 1)
  assert.equal(lineOfOffset(text, from), 2)
  assert.equal(lineOfOffset(cmText, from), 2)
  assert.equal(lineOfOffset(text, text.length + 100), 3)
  assert.equal(lineOfOffset(cmText, text.length + 100), 3)
})

test('core/document: 未存盘草稿红笔标注与光标滚动位置往返保留，有路径文件不混入 draft.annotations', () => {
  const blank = createBlank('未命名')
  assert.equal(isPristine(blank), true)
  blank.content = toText('第一段草稿文本。\n第二段重点句子。')
  const ann = createAnnotationFromText(blank.content, {
    from: 9,
    to: 15,
    kind: 'replace',
    replacement: '核心句子',
    note: '草稿批注',
    id: 'rp_draft_1',
  })
  blank.draftAnnotations = [ann]
  blank.cursor = 12
  blank.scrollTop = 240.6
  blank.readerPage = 2

  const draft = toDraft(blank)
  assert.equal(draft.cursor, 12)
  assert.equal(draft.scrollTop, 241)
  assert.equal(draft.readerPage, 2)
  assert.equal(draft.annotations.length, 1)
  assert.equal(draft.annotations[0].replacement, '核心句子')

  const restored = fromDraft(JSON.parse(JSON.stringify(draft)))
  assert.equal(restored.cursor, 12)
  assert.equal(restored.scrollTop, 241)
  assert.equal(restored.readerPage, 2)
  assert.equal(restored.draftAnnotations.length, 1)
  assert.equal(restored.draftAnnotations[0].id, 'rp_draft_1')
  assert.equal(restored.draftAnnotations[0].kind, 'replace')

  // 即使正文为空，只要挂有未存盘草稿标注，isPristine 也必须为 false。
  const emptyWithAnn = createBlank('未命名')
  emptyWithAnn.draftAnnotations = [ann]
  assert.equal(isPristine(emptyWithAnn), false)

  // 有路径文件绝不把 annotations 写进 toDraft，也忽略传入草稿里的 annotations。
  const savedDoc = openDocument({
    name: 'a.txt',
    path: 'D:\\a.txt',
    bytes: encode('正文内容\n', 'utf-8', '\n'),
  }).doc
  savedDoc.draftAnnotations = [ann]
  savedDoc.cursor = 4
  const savedDraft = toDraft(savedDoc, { omitCleanText: true })
  assert.equal('annotations' in savedDraft, false)
  assert.equal(savedDraft.cursor, 4)

  // 兼容旧版没有 annotations / cursor / scrollTop / readerPage 字段的草稿。
  const legacyRestored = fromDraft({
    name: '旧草稿',
    path: null,
    encoding: 'utf-8',
    eol: '\r\n',
    text: '旧内容',
    dirty: true,
  })
  assert.deepEqual(legacyRestored.draftAnnotations, [])
  assert.equal(legacyRestored.cursor, 0)
  assert.equal(legacyRestored.scrollTop, 0)
  assert.equal(legacyRestored.readerPage, 0)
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

test('editor/red-pen: StateField 三种校对装饰、编辑偏移映射、采纳替换自动清除与引用不变性', () => {
  let state = EditorState.create({
    doc: '第一行：红笔划重点，保留批注与建议。\n第二行：尾声文本。',
    extensions: [redPenState],
  })

  const quote1 = '红笔划重点'
  const from1 = state.doc.toString().indexOf(quote1)
  const to1 = from1 + quote1.length
  const from3 = state.doc.toString().indexOf('建议')
  const to3 = from3 + '建议'.length
  const ann1 = createAnnotationFromText(state.doc, { from: from1, to: to1, kind: 'note', note: '确认措辞', id: 'rp_1' })
  const ann2 = createAnnotationFromText(state.doc, { from: from1 + 2, to: to1 + 3, kind: 'mark', id: 'rp_2' })
  const ann3 = createAnnotationFromText(state.doc, {
    from: from3,
    to: to3,
    kind: 'replace',
    replacement: '修改方案',
    note: '更明确',
    id: 'rp_3',
  })

  state = state.update({ effects: setAnnotationsEffect.of([ann3, ann2, ann1]) }).state
  const initial = state.field(redPenState)
  assert.deepEqual(
    initial.map((item) => item.id),
    ['rp_1', 'rp_2', 'rp_3'],
  )

  // 验证 buildRedPenDecorations 为划线 / 更改 / 备注分别生成正确装饰类与行内角标。
  const decos = buildRedPenDecorations(initial)
  const collected = []
  decos.between(0, state.doc.length, (from, to, value) => {
    collected.push({ from, to, class: value.spec.class ?? null, widget: value.spec.widget ?? null })
  })
  assert.ok(collected.some((d) => d.from === from1 && d.to === to1 && d.class === 'cm-redpen cm-redpen-note cm-redpen-has-note'))
  assert.ok(collected.some((d) => d.from === to1 && d.to === to1 && d.widget?.annotation?.id === 'rp_1'))
  assert.ok(collected.some((d) => d.from === from1 + 2 && d.to === to1 + 3 && d.class === 'cm-redpen cm-redpen-mark'))
  assert.ok(collected.some((d) => d.from === from3 && d.to === to3 && d.class === 'cm-redpen cm-redpen-replace'))
  assert.ok(collected.some((d) => d.from === to3 && d.to === to3 && d.widget?.annotation?.id === 'rp_3'))

  // 在标注之后追加文字，不影响标注偏移与引用，应返回同一数组引用避免无谓落盘。
  const beforeTailEdit = state.field(redPenState)
  state = state.update({ changes: { from: state.doc.length, insert: '追加内容' } }).state
  assert.equal(state.field(redPenState), beforeTailEdit)

  // 在标注之前插入 3 个字符，全部标注同步右移 3 位且正文保持不变。
  state = state.update({ changes: { from: 0, insert: '【前】' } }).state
  const shifted = state.field(redPenState)
  assert.notEqual(shifted, beforeTailEdit)
  assert.equal(shifted[0].from, from1 + 3)
  assert.equal(shifted[0].to, to1 + 3)
  assert.equal(shifted[0].quote, quote1)
  assert.equal(shifted[2].from, from3 + 3)
  assert.equal(shifted[2].to, to3 + 3)

  // 替换整个 ann3 区间时正文同步更新，redPenState 保持映射直至控制器移除该条标注。
  state = state.update({ changes: { from: shifted[2].from, to: shifted[2].to, insert: shifted[2].replacement } }).state
  const afterReplace = state.field(redPenState)
  assert.equal(afterReplace[2].quote, '修改方案')
  assert.equal(afterReplace[2].to, afterReplace[2].from + '修改方案'.length)
  assert.ok(state.doc.toString().includes('修改方案'))

  // 控制器采纳更改后通过 setAnnotationsEffect 清除已采纳条目，其余标注不受影响。
  state = state.update({ effects: setAnnotationsEffect.of(afterReplace.filter((item) => item.id !== 'rp_3')) }).state
  const afterApply = state.field(redPenState)
  assert.deepEqual(
    afterApply.map((item) => item.id),
    ['rp_1', 'rp_2'],
  )

  // 在标注内部替换字符，quote 同步更新。
  state = state.update({ changes: { from: afterApply[0].from + 2, to: afterApply[0].from + 3, insert: '标' } }).state
  const edited = state.field(redPenState)
  assert.equal(edited[0].quote, '红笔标重点')

  // 彻底删空标注区间后自动移除对应标注。
  state = state.update({ changes: { from: edited[0].from, to: edited[1].to, insert: '' } }).state
  assert.deepEqual(state.field(redPenState), [])

  // findAnnotationAt 光标命中与选区重叠查询。
  assert.equal(findAnnotationAt(initial, from1)?.id, 'rp_1')
  assert.equal(findAnnotationAt(initial, to1 + 2)?.id, 'rp_2')
  assert.equal(findAnnotationAt(initial, from3)?.id, 'rp_3')
  assert.equal(findAnnotationAt(initial, 0, 2), null)
  assert.equal(findAnnotationAt(initial, from1 - 1, from1 + 1)?.id, 'rp_1')
})

test('styles/red-pen.css 遵守半透明选区保护与高对比度兜底约定，且 editor.js 具备视图状态、替换、对齐重测与卸载清理能力', async () => {
  const css = await readFile(new URL('../src/styles/red-pen.css', import.meta.url), 'utf8')
  assert.match(css, /--redpen:\s*color-mix\(in oklab,/)
  assert.match(css, /\.cm-editor\s+\.cm-redpen-mark\s*\{[\s\S]*?background:\s*color-mix\(in oklab,\s*transparent,/)
  assert.match(css, /\.cm-editor\s+\.cm-redpen-replace\s*\{[\s\S]*?background:\s*color-mix\(in oklab,\s*transparent,/)
  assert.match(css, /\.cm-editor\s+\.cm-redpen-has-note\s*\{[\s\S]*?background:\s*color-mix\(in oklab,\s*transparent,/)
  assert.match(css, /\.cm-editor\s+\.cm-redpen-badge\s*\{[\s\S]*?background:\s*color-mix\(in oklab,\s*transparent,/)
  assert.match(css, /\.cm-editor\s+\.cm-redpen-replace-badge\s*\{[\s\S]*?background:\s*color-mix\(in oklab,\s*transparent,/)
  assert.match(css, /#reader\s+mark\.redpen-mark\[data-kind='replace'\]/)
  assert.match(css, /@media\s*\(forced-colors:\s*active\)/)

  const editorSrc = await readFile(new URL('../src/editor/editor.js', import.meta.url), 'utf8')
  assert.match(editorSrc, /workspace\.on\('remove'[\s\S]*?sessions\.delete\(doc\)[\s\S]*?if \(current === doc\)[\s\S]*?view\.setState\(EditorState\.create\(\)\)/)
  assert.match(editorSrc, /wrapSlot\.of\(wrapExtensionFor\(doc\)\)/)
  assert.match(editorSrc, /gutterSlot\.of\(gutterExtensionFor\(\)\)/)
  assert.match(editorSrc, /document\.fonts\?\.ready/)
  assert.match(editorSrc, /getViewState\(doc = current\)/)
  assert.match(editorSrc, /restoreViewState\(doc,/)
  assert.match(editorSrc, /replaceRange\(from, to, text/)
  assert.match(editorSrc, /applyTextEdit\(doc,/)
  assert.match(editorSrc, /getSelectionAnchorRect\(\)/)
  assert.match(editorSrc, /selectNextOccurrence:\s*\(\)\s*=>\s*selectNextOccurrence\(view\)/)
  assert.doesNotMatch(editorSrc, /key:\s*'Mod-d'/)
})

test('#26 core/annotations: reanchorAnnotationsPartitioned 保留暂未定位标注并在编码或外部改动恢复后完整找回', () => {
  const utf8Source = '第一章\n春江潮水连海平。\n海上明月共潮生。\n'
  const rawBytes = encode(utf8Source, 'utf-8', '\n')
  const a1 = createAnnotationFromText(toText(utf8Source), {
    from: utf8Source.indexOf('春江潮水'),
    to: utf8Source.indexOf('春江潮水') + 4,
    note: '首句',
    id: 'rp_u1',
  })
  const a2 = createAnnotationFromText(toText(utf8Source), {
    from: utf8Source.indexOf('海上明月'),
    to: utf8Source.indexOf('海上明月') + 4,
    kind: 'replace',
    replacement: '天上明月',
    id: 'rp_u2',
  })

  // 1. 误选 GBK 编码导致乱码：两条标注均进入 dormant 而非永久丢弃
  const garbled = decode(rawBytes, 'gbk').text
  const onWrongEnc = reanchorAnnotationsPartitioned(toText(garbled), [a1, a2])
  assert.equal(onWrongEnc.anchored.length, 0)
  assert.deepEqual(onWrongEnc.dormant.map((x) => x.id), ['rp_u1', 'rp_u2'])

  // 切回 UTF-8：把 anchored + dormant 一起重新锚定，两条标注全部恢复
  const onRestoredEnc = reanchorAnnotationsPartitioned(toText(utf8Source), [...onWrongEnc.anchored, ...onWrongEnc.dormant])
  assert.equal(onRestoredEnc.dormant.length, 0)
  assert.deepEqual(onRestoredEnc.anchored.map((x) => x.id), ['rp_u1', 'rp_u2'])
  assert.equal(onRestoredEnc.anchored[1].replacement, '天上明月')

  // 2. 外部临时切分支改空或重写后再切回（即使偏移整体移动）：全部恢复
  const onEmpty = reanchorAnnotationsPartitioned(toText(''), [a1, a2])
  assert.equal(onEmpty.anchored.length, 0)
  assert.equal(onEmpty.dormant.length, 2)

  const shiftedBack = '临时新增序言。\n\n' + utf8Source
  const recovered = reanchorAnnotationsPartitioned(toText(shiftedBack), onEmpty.dormant)
  assert.equal(recovered.dormant.length, 0)
  assert.equal(recovered.anchored.length, 2)
  assert.equal(shiftedBack.slice(recovered.anchored[0].from, recovered.anchored[0].to), '春江潮水')
  assert.equal(shiftedBack.slice(recovered.anchored[1].from, recovered.anchored[1].to), '海上明月')
})

test('#27 editor/red-pen: 删除、剪切、连续编辑与原子采纳更改均接入 invertedEffects，Ctrl+Z/Ctrl+Y 同步恢复与重做标注', () => {
  let state = EditorState.create({
    doc: '前言：需要替换的旧词，以及保留备注的尾句。',
    extensions: [history(), redPenState],
  })
  const dispatch = (tr) => {
    state = tr.state ? tr.state : state.update(tr).state
  }

  const text = state.doc.toString()
  const f1 = text.indexOf('旧词')
  const f2 = text.indexOf('尾句')
  const annReplace = createAnnotationFromText(state.doc, {
    from: f1,
    to: f1 + 2,
    kind: 'replace',
    replacement: '崭新措辞',
    id: 'rp_apply',
  })
  const annNote = createAnnotationFromText(state.doc, {
    from: f2,
    to: f2 + 2,
    kind: 'note',
    note: '保持原意',
    id: 'rp_tail',
  })
  dispatch({ effects: setAnnotationsEffect.of([annReplace, annNote]) })

  // 1. 删除带标注文字后按 Ctrl+Z，正文与标注同步恢复；按 Ctrl+Y 再次同时删除
  dispatch({ changes: { from: f2, to: f2 + 2, insert: '' }, annotations: isolateHistory.of('full') })
  assert.deepEqual(state.field(redPenState).map((x) => x.id), ['rp_apply'])
  assert.equal(undo({ state, dispatch }), true)
  assert.equal(state.doc.toString(), text)
  assert.deepEqual(state.field(redPenState).map((x) => x.id), ['rp_apply', 'rp_tail'])
  assert.equal(state.field(redPenState)[1].note, '保持原意')
  assert.equal(redo({ state, dispatch }), true)
  assert.deepEqual(state.field(redPenState).map((x) => x.id), ['rp_apply'])
  assert.equal(undo({ state, dispatch }), true)

  // 2. 同一事务内原子“采纳更改”（改字 + removeAnnotationEffect）：下游标注同步右移，一次 Ctrl+Z 全部恢复，一次 Ctrl+Y 全部重做
  dispatch({
    changes: { from: f1, to: f1 + 2, insert: '崭新措辞' },
    effects: removeAnnotationEffect.of('rp_apply'),
    annotations: isolateHistory.of('full'),
  })
  assert.equal(state.doc.toString(), '前言：需要替换的崭新措辞，以及保留备注的尾句。')
  assert.deepEqual(state.field(redPenState).map((x) => x.id), ['rp_tail'])
  assert.equal(state.field(redPenState)[0].from, f2 + 2)

  assert.equal(undo({ state, dispatch }), true)
  assert.equal(state.doc.toString(), text)
  assert.deepEqual(state.field(redPenState).map((x) => x.id), ['rp_apply', 'rp_tail'])
  assert.equal(state.field(redPenState)[0].replacement, '崭新措辞')
  assert.equal(state.field(redPenState)[1].from, f2)

  assert.equal(redo({ state, dispatch }), true)
  assert.equal(state.doc.toString(), '前言：需要替换的崭新措辞，以及保留备注的尾句。')
  assert.deepEqual(state.field(redPenState).map((x) => x.id), ['rp_tail'])
  assert.equal(state.field(redPenState)[0].from, f2 + 2)
})

test('#24 views/reader-annotations: 阅读模式重复文字在加粗、链接、列表、表格与分页中精准消歧，真歧义时不猜第一处', () => {
  // 1. #24 复现用例：加粗中的第二处“重要”
  const boldMd = '这很重要。\n\n注意：**重要**'
  const secondBoldPos = boldMd.lastIndexOf('重要')
  const boldHit = locateQuoteInContent(boldMd, '重要', '这很重要。\n注意：', '', null, {
    markdown: true,
    occurrenceIndex: 1,
    totalRenderedOccurrences: 2,
  })
  assert.deepEqual(boldHit, { from: secondBoldPos, to: secondBoldPos + 2, text: '重要' })

  // 2. 链接中的重复文字（URL 内也包含同名“重要”，应忽略 URL 并定位到可见链接文本）
  const linkMd = '重要说明\n\n点击 [重要](https://example.com/重要) 查看'
  const linkLabelPos = linkMd.indexOf('[重要]') + 1
  const linkHit = locateQuoteInContent(linkMd, '重要', '重要说明\n点击 ', ' 查看', null, {
    markdown: true,
    occurrenceIndex: 1,
    totalRenderedOccurrences: 2,
  })
  assert.deepEqual(linkHit, { from: linkLabelPos, to: linkLabelPos + 2, text: '重要' })

  // 3. 列表与表格中的重复文字
  const listMd = '- 第一项：重要\n- 第二项：重要'
  const secondListPos = listMd.lastIndexOf('重要')
  assert.deepEqual(
    locateQuoteInContent(listMd, '重要', '第一项：重要\n第二项：', '', null, { markdown: true }),
    { from: secondListPos, to: secondListPos + 2, text: '重要' },
  )

  const tableMd = '| 名称 | 级别 |\n| --- | --- |\n| 甲 | 重要 |\n| 乙 | 重要 |'
  const secondTablePos = tableMd.lastIndexOf('重要')
  assert.deepEqual(
    locateQuoteInContent(tableMd, '重要', '名称级别甲重要乙', '', null, {
      markdown: true,
      occurrenceIndex: 1,
      totalRenderedOccurrences: 2,
    }),
    { from: secondTablePos, to: secondTablePos + 2, text: '重要' },
  )

  // 4. 完全相同的重复段落按 DOM 出现序号定位第 3 处，分页场景叠加 pageInfo.from
  const dupMd = '重要\n\n重要\n\n重要'
  const thirdPos = dupMd.lastIndexOf('重要')
  assert.deepEqual(
    locateQuoteInContent(dupMd, '重要', '', '', null, {
      markdown: true,
      occurrenceIndex: 2,
      totalRenderedOccurrences: 3,
    }),
    { from: thirdPos, to: thirdPos + 2, text: '重要' },
  )
  const padded = '填充'.repeat(600) + dupMd
  const pageFrom = 1200
  const pagedHit = locateQuoteInContent(
    toText(padded),
    '重要',
    '',
    '',
    { paginated: true, page: 1, from: pageFrom, to: padded.length },
    { markdown: true, occurrenceIndex: 1, totalRenderedOccurrences: 3 },
  )
  assert.deepEqual(pagedHit, { from: pageFrom + 4, to: pageFrom + 6, text: '重要' })

  // 5. 无法唯一定位（无上下文且无序号，或渲染/源码出现次数不匹配且上下文并列）返回 ambiguous: true，绝不误改第一处
  assert.deepEqual(locateQuoteInContent('重要\n重要', '重要', '', ''), {
    from: 0,
    to: 0,
    text: '重要',
    ambiguous: true,
  })
  assert.deepEqual(
    locateQuoteInContent('重要\n\n重要\n\n重要', '重要', '', '', null, {
      markdown: true,
      occurrenceIndex: 1,
      totalRenderedOccurrences: 2,
    }),
    { from: 0, to: 0, text: '重要', ambiguous: true },
  )

  // 6. 端到端 DOM 选区测试：跨 <strong> 节点选中第二处“重要”时，getReaderSelectionRange 与 applyReaderAnnotations 均命中第二处
  const prevDoc = globalThis.document
  const prevNF = globalThis.NodeFilter
  const textNodes = []
  const makeTextNode = (value) => {
    const node = {
      nodeType: 3,
      nodeValue: value,
      parentElement: { closest: () => null },
      parentNode: null,
      splitText(offset) {
        const rest = makeTextNode(this.nodeValue.slice(offset))
        this.nodeValue = this.nodeValue.slice(0, offset)
        rest.parentNode = this.parentNode
        if (this.parentNode) {
          const idx = this.parentNode.children.indexOf(this)
          this.parentNode.children.splice(idx + 1, 0, rest)
        }
        return rest
      },
    }
    textNodes.push(node)
    return node
  }
  const makeEl = (tag, children = []) => {
    const elNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      title: '',
      children: [...children],
      parentNode: null,
      append(child) {
        child.parentNode = this
        this.children.push(child)
      },
      insertBefore(newNode, refNode) {
        newNode.parentNode = this
        const idx = this.children.indexOf(refNode)
        if (idx >= 0) this.children.splice(idx, 0, newNode)
        else this.children.push(newNode)
      },
      contains(target) {
        return target === this || this.children.some((c) => c === target || c.contains?.(target))
      },
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === 'mark.redpen-mark') {
          const out = []
          const walk = (n) => {
            for (const c of n.children ?? []) {
              if (c.tagName === 'MARK') out.push(c)
              walk(c)
            }
          }
          walk(this)
          return out
        }
        return []
      },
    }
    for (const c of elNode.children) c.parentNode = elNode
    return elNode
  }

  const t1 = makeTextNode('这很重要。\n')
  const t2 = makeTextNode('注意：')
  const t3 = makeTextNode('重要')
  const strongEl = makeEl('strong', [t3])
  const p2 = makeEl('p', [t2, strongEl])
  const p1 = makeEl('p', [t1])
  const readerDom = makeEl('article', [p1, p2])

  const collectTreeTextNodes = (root) => {
    const list = []
    const walk = (n) => {
      for (const c of n.children ?? []) {
        if (c.nodeType === 3) list.push(c)
        else walk(c)
      }
    }
    walk(root)
    return list
  }

  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    createTreeWalker(root) {
      const nodes = collectTreeTextNodes(root)
      let i = 0
      return { nextNode: () => nodes[i++] ?? null }
    },
    getSelection: () => ({
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: t3,
      anchorOffset: 0,
      focusNode: t3,
      focusOffset: 2,
      toString: () => '重要',
      getRangeAt: () => ({ startContainer: t3, startOffset: 0, endContainer: t3, endOffset: 2 }),
    }),
  }

  try {
    const mdDoc = { reading: true, language: 'Markdown', content: toText(boldMd) }
    const selRange = getReaderSelectionRange(readerDom, mdDoc, null)
    assert.deepEqual(selRange, { from: secondBoldPos, to: secondBoldPos + 2, text: '重要' })

    const ann = createAnnotationFromText(mdDoc.content, {
      from: secondBoldPos,
      to: secondBoldPos + 2,
      kind: 'replace',
      replacement: '核心',
      id: 'rp_bold_2',
    })
    applyReaderAnnotations(readerDom, [ann])
    assert.equal(strongEl.children[0]?.tagName, 'MARK', '阅读模式红笔应高亮加粗中的第二处“重要”而非第一行')
    assert.equal(p1.children[0], t1, '第一行的“重要”不应被误标')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevNF === undefined) delete globalThis.NodeFilter
    else globalThis.NodeFilter = prevNF
  }
})
