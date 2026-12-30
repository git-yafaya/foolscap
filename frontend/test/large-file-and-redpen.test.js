// 验证百兆大文件极速打开（分块建树与编码预检）及非侵入式红笔标注核心与编辑器扩展。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { history, isolateHistory, redo, undo } from '@codemirror/commands'
import { EditorState, Text } from '@codemirror/state'
import { Marked } from 'marked'
import { createAnnotations } from '../src/app/annotations.js'
import { createBlank, fromDraft, isPristine, openDocument, toDraft, toText } from '../src/core/document.js'
import { decode, encode } from '../src/core/encoding.js'
import { createWorkspace } from '../src/core/workspace.js'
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
const STRICT_PERF = process.env.FOOLSCAP_PERF === '1'
// 默认自动测试采用宽松退化护栏（5000 ms，遇瞬时抖动最多取 3 次最短耗时）避免共享 CI 抖动误报；
// 本地固定硬件运行 `npm run test:perf`（FOOLSCAP_PERF=1）严格校验 < 1000 ms 预算。
const OPEN_100M_BUDGET_MS = STRICT_PERF ? 1000 : 5000

function measureOpenMs(fn, budgetMs = OPEN_100M_BUDGET_MS, maxAttempts = STRICT_PERF ? 1 : 3) {
  let bestMs = Infinity
  let result
  for (let i = 0; i < maxAttempts; i++) {
    const t0 = performance.now()
    result = fn()
    const dt = performance.now() - t0
    if (dt < bestMs) bestMs = dt
    if (bestMs < budgetMs) break
  }
  return { result, ms: bestMs }
}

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

test('100 MiB UTF-8 与 GBK 文件 openDocument 无损完成且无明显性能退化', () => {
  const lineText = '第0001章 稿纸百兆大文件性能测试 Foolscap 100MiB benchmark line with 汉字标点。'
  const lineCRLF = `${lineText}\r\n`

  const utf8Unit = new TextEncoder().encode(lineCRLF)
  const { buffer: utf8Bytes, count: utf8Lines } = repeatBytesToAtLeast(utf8Unit, HUNDRED_MIB)
  const { result: utf8Res, ms: utf8Ms } = measureOpenMs(() =>
    openDocument({ name: 'novel-utf8.txt', path: 'D:\\novel-utf8.txt', bytes: utf8Bytes }),
  )

  assert.equal(utf8Res.doc.encoding, 'utf-8')
  assert.equal(utf8Res.doc.lossy, false)
  assert.equal(utf8Res.doc.eol, '\r\n')
  assert.equal(utf8Res.mixedEol, false)
  assert.equal(utf8Res.doc.content.lines, utf8Lines + 1)
  assert.equal(utf8Res.doc.content.line(1).text, lineText)
  assert.equal(utf8Res.doc.content.line(utf8Lines).text, lineText)
  assert.equal(utf8Res.doc.content.line(utf8Lines + 1).text, '')
  assert.ok(utf8Ms < OPEN_100M_BUDGET_MS, `100 MiB UTF-8 openDocument took ${utf8Ms.toFixed(1)} ms (>= ${OPEN_100M_BUDGET_MS} ms)`)

  const gbkUnit = encode(`${lineText}\n`, 'gbk', '\r\n')
  const { buffer: gbkBytes, count: gbkLines } = repeatBytesToAtLeast(gbkUnit, HUNDRED_MIB)
  const { result: gbkRes, ms: gbkMs } = measureOpenMs(() =>
    openDocument({ name: 'novel-gbk.txt', path: 'D:\\novel-gbk.txt', bytes: gbkBytes }),
  )

  assert.equal(gbkRes.doc.encoding, 'gbk')
  assert.equal(gbkRes.doc.lossy, false)
  assert.equal(gbkRes.doc.eol, '\r\n')
  assert.equal(gbkRes.mixedEol, false)
  assert.equal(gbkRes.doc.content.lines, gbkLines + 1)
  assert.equal(gbkRes.doc.content.line(1).text, lineText)
  assert.equal(gbkRes.doc.content.line(gbkLines).text, lineText)
  assert.ok(gbkMs < OPEN_100M_BUDGET_MS, `100 MiB GBK openDocument took ${gbkMs.toFixed(1)} ms (>= ${OPEN_100M_BUDGET_MS} ms)`)

  // 确认 2 MB 门槛对 100 MiB 文件关闭语法高亮。
  assert.equal(shouldHighlight({ language: 'Markdown', content: utf8Res.doc.content }), false)
  assert.equal(shouldHighlight({ language: 'Markdown', content: Text.of(['a'.repeat(MAX_HIGHLIGHT_LENGTH)]) }), true)

  // 极端病态单行 100 MiB 文件（1 行 × 104,857,600 字节）同样无损打开且无明显退化。
  const singleLineBytes = new Uint8Array(HUNDRED_MIB).fill(0x61)
  const { result: singleRes, ms: singleMs } = measureOpenMs(() =>
    openDocument({ name: 'single-100m.txt', path: 'D:\\single-100m.txt', bytes: singleLineBytes }),
  )
  assert.equal(singleRes.doc.content.lines, 1)
  assert.equal(singleRes.doc.content.length, HUNDRED_MIB)
  assert.equal(singleRes.doc.eol, '\r\n')
  assert.ok(singleMs < OPEN_100M_BUDGET_MS, `100 MiB single-line openDocument took ${singleMs.toFixed(1)} ms (>= ${OPEN_100M_BUDGET_MS} ms)`)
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

test('#53 撤销输入按 ID 增量合并红笔标注：保留后加标注与修改后的备注，绝不复活手动删除的标注，且 #27 场景不退化', async () => {
  // 1. #53 完整复现流程（含 createAnnotations 磁盘持久化与重新打开验证）
  const disk = new Map()
  const platformMock = {
    loadAnnotationsStore: async () => ({
      status: disk.has('annotations') ? 'ok' : 'missing',
      backupPath: '',
      files: disk.has('annotations') ? JSON.parse(disk.get('annotations')) : {},
    }),
    patchAnnotationsStore: async ({ updates = {}, deletes = [], itemPatches = {} }) => {
      const files = disk.has('annotations') ? JSON.parse(disk.get('annotations')) : {}
      for (const k of deletes) delete files[k]
      for (const [k, list] of Object.entries(updates)) {
        if (list.length) files[k] = list
        else delete files[k]
      }
      for (const [k, patch] of Object.entries(itemPatches)) {
        const cur = new Map((files[k] ?? []).map((item) => [item.id, item]))
        for (const id of patch.deletedIds ?? []) cur.delete(id)
        for (const item of patch.upserts ?? []) cur.set(item.id, item)
        const next = [...cur.values()].sort((a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt)
        if (next.length) files[k] = next
        else delete files[k]
      }
      disk.set('annotations', JSON.stringify(files))
    },
  }

  const ws = createWorkspace()
  const doc = openDocument({
    name: 'note.md',
    path: 'D:\\note.md',
    bytes: encode('第一处关键内容，以及第二处补充说明。', 'utf-8', '\n'),
  }).doc
  ws.add(doc)
  ws.activate(doc)

  const ann = createAnnotations({ workspace: ws, platform: platformMock })
  await ann.init()
  const first = ann.addMark(doc, { from: 3, to: 7 }, { kind: 'mark' })
  await ann.flush()

  // 构造带 history() + redPenState 的编辑器状态，并双向同步 annotations（与 editor.js / main.js 一致）
  let state = EditorState.create({
    doc: doc.content,
    extensions: [history(), redPenState],
  })
  const syncToEditor = (list) => {
    state = state.update({ effects: setAnnotationsEffect.of(list) }).state
  }
  syncToEditor(ann.forDoc(doc))
  ann.subscribe((d, list) => {
    if (d === doc) syncToEditor(list)
  })
  const dispatch = (trSpec) => {
    const prevList = state.field(redPenState)
    const tr = trSpec instanceof Object && 'state' in trSpec && trSpec.state ? trSpec : state.update(trSpec)
    state = tr.state
    if (tr.docChanged) ws.update(doc, { content: state.doc })
    const nextList = state.field(redPenState)
    if (prevList !== nextList) ann.syncMapped(doc, nextList)
  }

  // 步骤 2：在第一处标注前输入一个字
  dispatch({ changes: { from: 0, to: 0, insert: '前' }, annotations: isolateHistory.of('full') })
  assert.equal(doc.content.toString(), '前第一处关键内容，以及第二处补充说明。')
  assert.equal(ann.forDoc(doc)[0].from, 4)

  // 步骤 3：在另一处添加新标注，并修改原有标注的备注
  const secondFrom = doc.content.toString().indexOf('补充说明')
  const second = ann.addMark(doc, { from: secondFrom, to: secondFrom + 4 }, { kind: 'note', note: '新加的' })
  ann.updateNote(doc, first.id, '改过的备注')
  assert.equal(ann.forDoc(doc).length, 2)

  // 步骤 4：按 Ctrl+Z 撤销步骤 2 的输入（正文回到已保存态）
  assert.equal(undo({ state, dispatch }), true)
  assert.equal(doc.content.toString(), '第一处关键内容，以及第二处补充说明。')

  const afterUndo = ann.forDoc(doc)
  assert.equal(afterUndo.length, 2, '撤销更早输入后，两处标注都必须保留')
  const afterFirst = afterUndo.find((x) => x.id === first.id)
  const afterSecond = afterUndo.find((x) => x.id === second.id)
  assert.equal(afterFirst.from, 3)
  assert.equal(afterFirst.to, 7)
  assert.equal(afterFirst.quote, '关键内容')
  assert.equal(afterFirst.note, '改过的备注', '修改后的备注不能被旧撤销记录覆盖')
  assert.equal(afterSecond.from, secondFrom - 1)
  assert.equal(afterSecond.to, secondFrom + 3)
  assert.equal(afterSecond.quote, '补充说明')
  assert.equal(afterSecond.note, '新加的')

  // 落盘后模拟重新打开文件：两处标注及修改后的备注完全一致
  await ann.flush()
  const wsReopen = createWorkspace()
  const annReopen = createAnnotations({ workspace: wsReopen, platform: platformMock })
  await annReopen.init()
  const reopenedDoc = openDocument({
    name: 'note.md',
    path: 'D:\\note.md',
    bytes: encode('第一处关键内容，以及第二处补充说明。', 'utf-8', '\n'),
  }).doc
  wsReopen.add(reopenedDoc)
  const reopenedList = annReopen.forDoc(reopenedDoc)
  assert.equal(reopenedList.length, 2)
  assert.equal(reopenedList.find((x) => x.id === first.id)?.note, '改过的备注')
  assert.equal(reopenedList.find((x) => x.id === second.id)?.note, '新加的')

  // 2. 手动删除的标注绝不会因撤销更早的输入而复活
  const manualStateInit = EditorState.create({
    doc: '前缀：重点词与后文。',
    extensions: [history(), redPenState],
  })
  let s2 = manualStateInit
  const d2 = (tr) => { s2 = tr.state ? tr.state : s2.update(tr).state }
  const mA = createAnnotationFromText(s2.doc, { from: 3, to: 6, note: '将被手动删除', id: 'rp_manual' })
  d2({ effects: setAnnotationsEffect.of([mA]) })
  // 输入前导字并截短标注边界，随后手动删除 mA
  d2({ changes: { from: 0, to: 0, insert: '甲' }, annotations: isolateHistory.of('full') })
  d2({ changes: { from: 4, to: 5, insert: '' }, annotations: isolateHistory.of('full') })
  d2({ effects: setAnnotationsEffect.of([]) })
  assert.equal(s2.field(redPenState).length, 0)
  // 连续撤销两次更早的输入：mA 不得复活，重做亦然
  assert.equal(undo({ state: s2, dispatch: d2 }), true)
  assert.deepEqual(s2.field(redPenState), [])
  assert.equal(undo({ state: s2, dispatch: d2 }), true)
  assert.deepEqual(s2.field(redPenState), [])
  assert.equal(redo({ state: s2, dispatch: d2 }), true)
  assert.deepEqual(s2.field(redPenState), [])
  assert.equal(redo({ state: s2, dispatch: d2 }), true)
  assert.deepEqual(s2.field(redPenState), [])

  // 3. 连续分组删除、边界回退与连续撤销/重做：保留中途修改的备注与新增标注，并精确还原被删标注
  let s3 = EditorState.create({
    doc: 'Xhello world',
    extensions: [history(), redPenState],
  })
  const d3 = (tr) => { s3 = tr.state ? tr.state : s3.update(tr).state }
  const gA = createAnnotationFromText(s3.doc, { from: 1, to: 6, kind: 'replace', replacement: 'HI', id: 'rp_gA' })
  const gB = createAnnotationFromText(s3.doc, { from: 7, to: 12, kind: 'note', note: '旧尾注', id: 'rp_gB' })
  d3({ effects: setAnnotationsEffect.of([gA, gB]) })

  // 同一个 history 组内连续 3 次按键把 'X' 与 'hello' 删空（触发 gA 删除）
  d3({ changes: { from: 0, to: 1, insert: '' } })
  d3({ changes: { from: 0, to: 2, insert: '' } })
  d3({ changes: { from: 0, to: 3, insert: '' } })
  assert.equal(s3.doc.toString(), ' world')
  assert.deepEqual(s3.field(redPenState).map((x) => x.id), ['rp_gB'])

  // 修改 gB 备注并在空格后新增一条标注 gC
  const curB = s3.field(redPenState)[0]
  const gC = createAnnotationFromText(s3.doc, { from: 1, to: 4, note: '后加片段', id: 'rp_gC' })
  d3({ effects: setAnnotationsEffect.of([{ ...curB, note: '新尾注' }, gC]) })

  // 一次 Ctrl+Z：恢复 Xhello 与 rp_gA（完整偏移 1..6），同时保留 rp_gB 的“新尾注”和后加的 rp_gC
  assert.equal(undo({ state: s3, dispatch: d3 }), true)
  assert.equal(s3.doc.toString(), 'Xhello world')
  const u3 = s3.field(redPenState)
  assert.deepEqual(u3.map((x) => x.id), ['rp_gA', 'rp_gC', 'rp_gB'])
  assert.equal(u3.find((x) => x.id === 'rp_gA').quote, 'hello')
  assert.equal(u3.find((x) => x.id === 'rp_gA').from, 1)
  assert.equal(u3.find((x) => x.id === 'rp_gA').to, 6)
  assert.equal(u3.find((x) => x.id === 'rp_gB').note, '新尾注')
  assert.equal(u3.find((x) => x.id === 'rp_gC').quote, 'wor')

  // 一次 Ctrl+Y 重做：再次删掉 Xhello 与 rp_gA，同时保留 rp_gB“新尾注”与 rp_gC
  assert.equal(redo({ state: s3, dispatch: d3 }), true)
  assert.equal(s3.doc.toString(), ' world')
  const r3 = s3.field(redPenState)
  assert.deepEqual(r3.map((x) => x.id), ['rp_gC', 'rp_gB'])
  assert.equal(r3.find((x) => x.id === 'rp_gB').note, '新尾注')
  assert.equal(r3.find((x) => x.id === 'rp_gC').quote, 'wor')

  // 4. 原子“采纳更改”后又新增标注，Ctrl+Z 恢复被采纳的标注且保留后加标注，Ctrl+Y 同步重做
  assert.equal(undo({ state: s3, dispatch: d3 }), true)
  d3({
    changes: { from: 1, to: 6, insert: 'HI' },
    effects: removeAnnotationEffect.of('rp_gA'),
    annotations: isolateHistory.of('full'),
  })
  const gD = createAnnotationFromText(s3.doc, { from: 0, to: 1, note: '采纳后新增', id: 'rp_gD' })
  d3({ effects: setAnnotationsEffect.of([...s3.field(redPenState), gD]) })

  assert.equal(undo({ state: s3, dispatch: d3 }), true)
  assert.equal(s3.doc.toString(), 'Xhello world')
  assert.ok(s3.field(redPenState).some((x) => x.id === 'rp_gA' && x.replacement === 'HI'))
  assert.ok(s3.field(redPenState).some((x) => x.id === 'rp_gD' && x.note === '采纳后新增'))
  assert.equal(redo({ state: s3, dispatch: d3 }), true)
  assert.equal(s3.doc.toString(), 'XHI world')
  assert.ok(!s3.field(redPenState).some((x) => x.id === 'rp_gA'))
  assert.ok(s3.field(redPenState).some((x) => x.id === 'rp_gD' && x.note === '采纳后新增'))
})

test('#54 views/reader-annotations: 跨粗体/斜体/行内代码/链接/删除线选区精准映射不误落第二处，半截跨格式返回 ambiguous，且第二处正常标注采纳', () => {
  // 1. #54 复现用例：跨粗体“重要**事项**” + 后文纯文本“后面重要事项。”
  const boldCross = '重要**事项**在前。\n\n后面重要事项。'
  const hit1 = locateQuoteInContent(boldCross, '重要事项', '', '在前。\n后面重要事项。', null, {
    markdown: true,
    occurrenceIndex: 0,
    totalRenderedOccurrences: 2,
  })
  assert.deepEqual(hit1, { from: 0, to: 8, text: '重要事项' })
  assert.equal(boldCross.slice(hit1.from, hit1.to), '重要**事项**')
  // 采纳更改后生成干净 Markdown，不留孤立 **，第二处完全不受影响
  const applied1 = boldCross.slice(0, hit1.from) + '核心任务' + boldCross.slice(hit1.to)
  assert.equal(applied1, '核心任务在前。\n\n后面重要事项。')

  // 选中第 2 处（纯文本）仍精准命中第 2 处（偏移 15-19）
  const secondOff = boldCross.lastIndexOf('重要事项')
  const hit2 = locateQuoteInContent(boldCross, '重要事项', '重要事项在前。\n后面', '。', null, {
    markdown: true,
    occurrenceIndex: 1,
    totalRenderedOccurrences: 2,
  })
  assert.deepEqual(hit2, { from: secondOff, to: secondOff + 4, text: '重要事项' })
  assert.equal(boldCross.slice(0, hit2.from) + '次要任务' + boldCross.slice(hit2.to), '重要**事项**在前。\n\n后面次要任务。')

  // 无上下文也无序号时不得误落到第 2 处，应返回 ambiguous
  assert.deepEqual(locateQuoteInContent(boldCross, '重要事项', '', ''), {
    from: 0,
    to: 0,
    text: '重要事项',
    ambiguous: true,
  })

  // 2. 斜体（* 与符合 CommonMark 边界规则的 _）、行内代码、链接（URL 含同名文字）、删除线与行内 HTML 均精准命中第 1 处且采纳后无残余标记
  const formatCases = [
    ['斜体 *', '重要*事项*在前。\n\n后面重要事项。', '重要事项', '重要*事项*', '在前。\n后面重要事项。', '重要事项在前。\n后面', '核心任务在前。\n\n后面重要事项。'],
    ['斜体 _', '重要 _事项_ 在前。\n\n后面重要 事项。', '重要 事项', '重要 _事项_', ' 在前。\n后面重要 事项。', '重要 事项 在前。\n后面', '核心任务 在前。\n\n后面重要 事项。'],
    ['行内代码', '重要`事项`在前。\n\n后面重要事项。', '重要事项', '重要`事项`', '在前。\n后面重要事项。', '重要事项在前。\n后面', '核心任务在前。\n\n后面重要事项。'],
    ['链接', '重要[事项](https://example.com/重要事项)在前。\n\n后面重要事项。', '重要事项', '重要[事项](https://example.com/重要事项)', '在前。\n后面重要事项。', '重要事项在前。\n后面', '核心任务在前。\n\n后面重要事项。'],
    ['删除线', '重要~~事项~~在前。\n\n后面重要事项。', '重要事项', '重要~~事项~~', '在前。\n后面重要事项。', '重要事项在前。\n后面', '核心任务在前。\n\n后面重要事项。'],
    ['行内 HTML', '重要<b>事项</b>在前。\n\n后面重要事项。', '重要事项', '重要<b>事项</b>', '在前。\n后面重要事项。', '重要事项在前。\n后面', '核心任务在前。\n\n后面重要事项。'],
  ]
  for (const [label, md, selected, expectedRaw, afterCtx1, beforeCtx2, expectedAfterApply] of formatCases) {
    const firstHit = locateQuoteInContent(md, selected, '', afterCtx1, null, {
      markdown: true,
      occurrenceIndex: 0,
      totalRenderedOccurrences: 2,
    })
    assert.equal(firstHit.ambiguous, undefined, `${label} 应能精准定位第 1 处`)
    assert.equal(md.slice(firstHit.from, firstHit.to), expectedRaw, `${label} 应完整包含行内格式起止标记`)
    assert.equal(md.slice(0, firstHit.from) + '核心任务' + md.slice(firstHit.to), expectedAfterApply)

    const plainPos = md.lastIndexOf(selected)
    const secondHit = locateQuoteInContent(md, selected, beforeCtx2, '。', null, {
      markdown: true,
      occurrenceIndex: 1,
      totalRenderedOccurrences: 2,
    })
    assert.deepEqual(secondHit, { from: plainPos, to: plainPos + selected.length, text: selected }, `${label} 第 2 处应正常定位`)
  }

  // 3. 半截切开格式标记（重要**事项说明** 中仅选中“重要事项”）：不得破坏格式留孤立 **，更不得误落第 2 处
  const partialCross = '重要**事项说明**在前。\n\n后面重要事项。'
  const partialHit = locateQuoteInContent(partialCross, '重要事项', '', '说明在前。\n后面重要事项。', null, {
    markdown: true,
    occurrenceIndex: 0,
    totalRenderedOccurrences: 2,
  })
  assert.deepEqual(partialHit, { from: 0, to: 0, text: '重要事项', ambiguous: true })
  // 同一文档中选中第 2 处无格式“重要事项”依然正常成功
  const partialSecondOff = partialCross.lastIndexOf('重要事项')
  const partialSecondHit = locateQuoteInContent(partialCross, '重要事项', '重要事项说明在前。\n后面', '。', null, {
    markdown: true,
    occurrenceIndex: 1,
    totalRenderedOccurrences: 2,
  })
  assert.deepEqual(partialSecondHit, { from: partialSecondOff, to: partialSecondOff + 4, text: '重要事项' })

  // 4. 非 Markdown / 唯一原始匹配但阅读页出现次数不一致且前后文不符时，返回 ambiguous 绝不猜错位置
  assert.deepEqual(
    locateQuoteInContent('开头不同。\n后面重要事项。', '重要事项', '', '在前。', null, {
      markdown: false,
      occurrenceIndex: 0,
      totalRenderedOccurrences: 2,
    }),
    { from: 0, to: 0, text: '重要事项', ambiguous: true },
  )

  // 5. 多行 HTML 注释中的重复文字不干扰定位，且词中下划线 foo_bar_baz 保持原样可见
  const commentMd = '<!--\n重要事项\n-->\n\n后面重要事项。'
  const visibleOnly = commentMd.lastIndexOf('重要事项')
  assert.deepEqual(
    locateQuoteInContent(commentMd, '重要事项', '后面', '。', null, {
      markdown: true,
      occurrenceIndex: 0,
      totalRenderedOccurrences: 1,
    }),
    { from: visibleOnly, to: visibleOnly + 4, text: '重要事项' },
  )
  const snakeMd = '变量 foo_bar_baz 说明'
  assert.deepEqual(
    locateQuoteInContent(snakeMd, 'foo_bar_baz', '变量 ', ' 说明', null, { markdown: true }),
    { from: 3, to: 14, text: 'foo_bar_baz' },
  )

  // 6. 端到端 DOM 选区与阅读高亮验证：选中跨 <strong> 的第 1 处“重要事项” -> getReaderSelectionRange 命中 0..8，
  // 且 applyReaderAnnotations 把红笔高亮准确画在第 1 行而非第 2 处
  const prevDoc = globalThis.document
  const prevNF = globalThis.NodeFilter
  const makeTextNode = (value) => ({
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
  })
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

  const n1 = makeTextNode('重要')
  const n2 = makeTextNode('事项')
  const n3 = makeTextNode('在前。\n')
  const strongEl = makeEl('strong', [n2])
  const p1 = makeEl('p', [n1, strongEl, n3])
  const n4 = makeTextNode('后面重要事项。')
  const p2 = makeEl('p', [n4])
  const readerDom = makeEl('article', [p1, p2])

  const collectTextNodes = (root) => {
    const out = []
    const walk = (n) => {
      for (const c of n.children ?? []) {
        if (c.nodeType === 3) out.push(c)
        else walk(c)
      }
    }
    walk(root)
    return out
  }

  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    createTreeWalker(root) {
      const nodes = collectTextNodes(root)
      let i = 0
      return { nextNode: () => nodes[i++] ?? null }
    },
    getSelection: () => ({
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: n1,
      anchorOffset: 0,
      focusNode: n2,
      focusOffset: 2,
      toString: () => '重要事项',
      getRangeAt: () => ({ startContainer: n1, startOffset: 0, endContainer: n2, endOffset: 2 }),
    }),
  }

  try {
    const mdDoc = { reading: true, language: 'Markdown', content: toText(boldCross) }
    const sel = getReaderSelectionRange(readerDom, mdDoc, null)
    assert.deepEqual(sel, { from: 0, to: 8, text: '重要事项' })

    const annCross = createAnnotationFromText(mdDoc.content, {
      from: sel.from,
      to: sel.to,
      kind: 'replace',
      replacement: '核心任务',
      id: 'rp_cross_1',
    })
    assert.equal(annCross.quote, '重要**事项**')
    applyReaderAnnotations(readerDom, [annCross])
    assert.equal(p1.children[0]?.tagName, 'MARK', '第 1 行“重要”应被红笔高亮')
    assert.equal(strongEl.children[0]?.tagName, 'MARK', '第 1 行加粗“事项”应被红笔高亮')
    assert.equal(p2.children[0], n4, '第 2 处“后面重要事项。”不得被误标')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevNF === undefined) delete globalThis.NodeFilter
    else globalThis.NodeFilter = prevNF
  }
})

test('#58 views/reader-annotations: 纯换行上下文不误加高分、按出现序号与上下文联合校验、覆盖三处复现与随机重复文档重渲染采纳', () => {
  // 1. 三个精确复现用例：无序清单、有序清单、段首/段尾重复文字
  const case1 = '- 苹果\n- 香蕉\n\n苹果很好吃。'
  assert.deepEqual(
    locateQuoteInContent(case1, '苹果', '\n', '\n香蕉\n\n苹果很好吃。\n', null, {
      markdown: true,
      occurrenceIndex: 0,
      totalRenderedOccurrences: 2,
    }),
    { from: 2, to: 4, text: '苹果' },
  )
  assert.deepEqual(
    locateQuoteInContent(case1, '苹果', '\n苹果\n香蕉\n\n', '很好吃。\n', null, {
      markdown: true,
      occurrenceIndex: 1,
      totalRenderedOccurrences: 2,
    }),
    { from: 11, to: 13, text: '苹果' },
  )

  const case2 = '1. 计划\n2. 预算\n\n计划在周一开始。'
  assert.deepEqual(
    locateQuoteInContent(case2, '计划', '\n', '\n预算\n\n计划在周一开始。\n', null, {
      markdown: true,
      occurrenceIndex: 0,
      totalRenderedOccurrences: 2,
    }),
    { from: 3, to: 5, text: '计划' },
  )

  const case3 = '今天买了苹果\n\n苹果'
  assert.deepEqual(
    locateQuoteInContent(case3, '苹果', '今天买了苹果\n', '\n', null, {
      markdown: true,
      occurrenceIndex: 1,
      totalRenderedOccurrences: 2,
    }),
    { from: 8, to: 10, text: '苹果' },
  )
  assert.deepEqual(
    locateQuoteInContent(case3, '苹果', '今天买了', '\n苹果\n', null, {
      markdown: true,
      occurrenceIndex: 0,
      totalRenderedOccurrences: 2,
    }),
    { from: 4, to: 6, text: '苹果' },
  )

  // 2. 相同文字分别位于标题、引用、清单和段落的开头/结尾时，每处均精准命中
  const blocksMd = '# 苹果\n\n> 苹果\n\n- 苹果\n\n苹果'
  const expectedOffsets = [2, 8, 14, 18]
  const renderedBlocks = '\n苹果\n\n苹果\n\n苹果\n\n苹果\n'
  const domStarts = []
  for (let at = renderedBlocks.indexOf('苹果'); at >= 0; at = renderedBlocks.indexOf('苹果', at + 1)) {
    domStarts.push(at)
  }
  assert.equal(domStarts.length, 4)
  for (let idx = 0; idx < 4; idx++) {
    const start = domStarts[idx]
    const before = renderedBlocks.slice(Math.max(0, start - 32), start)
    const after = renderedBlocks.slice(start + 2, start + 34)
    const hit = locateQuoteInContent(blocksMd, '苹果', before, after, null, {
      markdown: true,
      occurrenceIndex: idx,
      totalRenderedOccurrences: 4,
    })
    assert.deepEqual(hit, { from: expectedOffsets[idx], to: expectedOffsets[idx] + 2, text: '苹果' })
  }

  // 3. 出现序号与前后文冲突时，必须返回 ambiguous，绝不猜测改错位置
  assert.deepEqual(
    locateQuoteInContent(case1, '苹果', '\n苹果\n香蕉\n\n', '很好吃。\n', null, {
      markdown: true,
      occurrenceIndex: 0,
      totalRenderedOccurrences: 2,
    }),
    { from: 0, to: 0, text: '苹果', ambiguous: true },
  )

  // 4. 阅读页高亮 applyReaderAnnotations 在纯换行前后文场景同样高亮正确位置（复现 1 与复现 3）
  const prevDoc = globalThis.document
  const prevNF = globalThis.NodeFilter
  const markedParser = new Marked({ gfm: true })

  /** 将 Marked 输出的简单块/行内 HTML 转成可供 TreeWalker 与 Range 使用的内存 DOM。 */
  const htmlToMockDom = (html) => {
    const makeText = (val) => ({
      nodeType: 3,
      nodeValue: val,
      parentElement: { closest: () => null },
      parentNode: null,
      splitText(offset) {
        const rest = makeText(this.nodeValue.slice(offset))
        this.nodeValue = this.nodeValue.slice(0, offset)
        rest.parentNode = this.parentNode
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this)
          this.parentNode.children.splice(i + 1, 0, rest)
        }
        return rest
      },
    })
    const makeEl = (tag) => ({
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      title: '',
      children: [],
      parentNode: null,
      append(child) {
        if (child.parentNode) {
          const oldIdx = child.parentNode.children.indexOf(child)
          if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1)
        }
        child.parentNode = this
        this.children.push(child)
      },
      insertBefore(newNode, refNode) {
        if (newNode.parentNode) {
          const oldIdx = newNode.parentNode.children.indexOf(newNode)
          if (oldIdx >= 0) newNode.parentNode.children.splice(oldIdx, 1)
        }
        newNode.parentNode = this
        const i = this.children.indexOf(refNode)
        if (i >= 0) this.children.splice(i, 0, newNode)
        else this.children.push(newNode)
      },
      contains(target) {
        return target === this || this.children.some((c) => c === target || c.contains?.(target))
      },
      querySelector: () => null,
      querySelectorAll(sel) {
        const out = []
        const walk = (n) => {
          for (const c of n.children ?? []) {
            if (sel === 'mark.redpen-mark' && c.tagName === 'MARK') out.push(c)
            walk(c)
          }
        }
        walk(this)
        return out
      },
    })
    const root = makeEl('article')
    const stack = [root]
    const tokenRe = /(<\/?[a-zA-Z0-9]+(?:\s[^>]*)?>|[^<]+)/g
    let m
    while ((m = tokenRe.exec(html)) !== null) {
      const part = m[0]
      if (part.startsWith('</')) {
        if (stack.length > 1) stack.pop()
      } else if (part.startsWith('<')) {
        const tag = part.slice(1).match(/^[a-zA-Z0-9]+/)?.[0] ?? 'span'
        const elNode = makeEl(tag)
        stack.at(-1).append(elNode)
        if (!part.endsWith('/>') && tag !== 'br' && tag !== 'hr') stack.push(elNode)
      } else if (part) {
        stack.at(-1).append(makeText(part))
      }
    }
    return { root, makeEl }
  }

  const collectTextNodes = (root) => {
    const out = []
    const walk = (n) => {
      for (const c of n.children ?? []) {
        if (c.nodeType === 3) out.push(c)
        else walk(c)
      }
    }
    walk(root)
    return out
  }

  const extractPlainText = (md) => collectTextNodes(htmlToMockDom(markedParser.parse(md)).root).map((n) => n.nodeValue).join('')

  let currentSelection = null
  let currentMakeEl = null
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  globalThis.document = {
    createElement: (tag) => currentMakeEl(tag),
    createTreeWalker(root) {
      const nodes = collectTextNodes(root)
      let idx = 0
      return { nextNode: () => nodes[idx++] ?? null }
    },
    getSelection: () => currentSelection,
  }

  try {
    // 4a. 复现 1、2、3 的红笔高亮验证（确保标注后阅读模式渲染高亮也落到正确那一处）
    {
      const { root, makeEl } = htmlToMockDom(markedParser.parse(case1))
      currentMakeEl = makeEl
      const ann1 = createAnnotationFromText(toText(case1), { from: 2, to: 4, kind: 'mark', id: 'rp_case1' })
      applyReaderAnnotations(root, [ann1])
      const marks = root.querySelectorAll('mark.redpen-mark')
      assert.equal(marks.length, 1)
      assert.equal(marks[0].parentNode.tagName, 'LI', '复现 1 红笔应高亮清单 <li> 中的苹果而非下方段落')
    }
    {
      const { root, makeEl } = htmlToMockDom(markedParser.parse(case2))
      currentMakeEl = makeEl
      const ann2 = createAnnotationFromText(toText(case2), { from: 3, to: 5, kind: 'mark', id: 'rp_case2' })
      applyReaderAnnotations(root, [ann2])
      const marks = root.querySelectorAll('mark.redpen-mark')
      assert.equal(marks.length, 1)
      assert.equal(marks[0].parentNode.tagName, 'LI', '复现 2 红笔应高亮有序列表 <li> 中的计划而非下方段落')
    }
    {
      const { root, makeEl } = htmlToMockDom(markedParser.parse(case3))
      currentMakeEl = makeEl
      const ann3 = createAnnotationFromText(toText(case3), { from: 8, to: 10, kind: 'mark', id: 'rp_case3' })
      applyReaderAnnotations(root, [ann3])
      const marks = root.querySelectorAll('mark.redpen-mark')
      const paragraphs = root.children.filter((c) => c.tagName === 'P')
      assert.equal(marks.length, 1)
      assert.equal(marks[0].parentNode, paragraphs[1], '复现 3 红笔应高亮第二段单独的苹果而非第一段末尾')
      assert.equal(marks[0].parentNode.children.length, 1)
    }
    {
      const hrDoc = '苹果\n\n---\n\n苹果'
      const firstHit = locateQuoteInContent(hrDoc, '苹果', '', '\n苹果\n', null, {
        markdown: true,
        occurrenceIndex: 0,
        totalRenderedOccurrences: 2,
      })
      const secondHit = locateQuoteInContent(hrDoc, '苹果', '苹果\n', '\n', null, {
        markdown: true,
        occurrenceIndex: 1,
        totalRenderedOccurrences: 2,
      })
      assert.deepEqual(firstHit, { from: 0, to: 2, text: '苹果' })
      assert.deepEqual(secondHit, { from: hrDoc.lastIndexOf('苹果'), to: hrDoc.lastIndexOf('苹果') + 2, text: '苹果' })
    }

    // 5. 确定性种子随机生成 30 篇含重复文字的多样 Markdown 文档（标题/清单/有序清单/引用/段落/加粗/链接），
    // 在真实 Marked 渲染 DOM 中逐处选中，采纳更改后重新渲染，确认有且仅有被选中的那一处被替换。
    let seed = 20260804
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const pick = (arr) => arr[Math.floor(nextRand() * arr.length)]
    const word = '苹果'
    const replacement = '柑橘'
    const blockTemplates = [
      (w) => `# ${w}`,
      (w) => `## 关于${w}`,
      (w) => `- ${w}\n- 香蕉`,
      (w) => `1. ${w}\n2. 预算`,
      (w) => `> ${w}`,
      (w) => `> 今日采购${w}`,
      (w) => `${w}很好吃。`,
      (w) => `今天买了${w}`,
      (w) => `${w}`,
      (w) => `注意：**${w}**`,
      (w) => `点击 [${w}](https://example.com/${w}) 查看`,
    ]

    for (let trial = 0; trial < 30; trial++) {
      const blockCount = 3 + Math.floor(nextRand() * 4)
      const blocks = Array.from({ length: blockCount }, () => pick(blockTemplates)(word))
      const md = blocks.join('\n\n')

      const renderedHtml = markedParser.parse(md)
      const { root, makeEl } = htmlToMockDom(renderedHtml)
      currentMakeEl = makeEl
      const textNodes = collectTextNodes(root)
      const fullText = textNodes.map((n) => n.nodeValue).join('')

      // 定位渲染文本中每一次出现的“苹果”
      const domOccurrences = []
      for (let at = fullText.indexOf(word); at >= 0; at = fullText.indexOf(word, at + 1)) {
        domOccurrences.push(at)
      }
      assert.ok(domOccurrences.length >= 3)

      const targetIdx = Math.floor(nextRand() * domOccurrences.length)
      const targetStart = domOccurrences[targetIdx]
      const targetEnd = targetStart + word.length

      // 找到对应 DOM 文本节点和偏移并构造选区
      let acc = 0
      let startNode = null
      let startOff = 0
      let endNode = null
      let endOff = 0
      for (const node of textNodes) {
        const nextAcc = acc + node.nodeValue.length
        if (!startNode && targetStart >= acc && targetStart < nextAcc) {
          startNode = node
          startOff = targetStart - acc
        }
        if (targetEnd > acc && targetEnd <= nextAcc) {
          endNode = node
          endOff = targetEnd - acc
          break
        }
        acc = nextAcc
      }
      assert.ok(startNode && endNode)

      currentSelection = {
        rangeCount: 1,
        isCollapsed: false,
        anchorNode: startNode,
        anchorOffset: startOff,
        focusNode: endNode,
        focusOffset: endOff,
        toString: () => word,
        getRangeAt: () => ({ startContainer: startNode, startOffset: startOff, endContainer: endNode, endOffset: endOff }),
      }

      const mdDoc = { reading: true, language: 'Markdown', content: toText(md) }
      const located = getReaderSelectionRange(root, mdDoc, null)
      assert.ok(located && !located.ambiguous, `trial ${trial} 应精准定位第 ${targetIdx} 处，实得 ${JSON.stringify(located)}`)

      // 采纳更改并重新渲染，确认渲染纯文本中仅有第 targetIdx 处的“苹果”变成了“柑橘”
      const updatedMd = md.slice(0, located.from) + replacement + md.slice(located.to)
      const expectedRendered = fullText.slice(0, targetStart) + replacement + fullText.slice(targetEnd)
      const actualRendered = extractPlainText(updatedMd)
      assert.equal(actualRendered, expectedRendered, `trial ${trial} 采纳更改后应只替换第 ${targetIdx} 处`)
    }
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevNF === undefined) delete globalThis.NodeFilter
    else globalThis.NodeFilter = prevNF
  }
})
