import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Text } from '@codemirror/state'
import {
  applyChange, canRead, createBlank, decodeAgain, fromDraft, isDirty, isPristine, openDocument, savedChange, snapshot, toDraft,
} from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { matchCodeLanguage, matchLanguage } from '../src/core/languages.js'

const open = (text, encoding = 'utf-8', eol = '\r\n') =>
  openDocument({ name: 'a.txt', path: 'C:\\a.txt', bytes: encode(text, encoding, eol) }).doc

test('后缀匹配：常见、大写、补充和未知', () => {
  const expected = {
    'a.py': 'Python', 'A.JSON': 'JSON', 'run.bat': 'Batch', 'App.xaml': 'XML', 'x.ps1': 'PowerShell',
    'nginx.conf': 'Nginx', 'app.conf': 'Properties files', config: undefined, '.env': 'Properties files', 'a.ini': 'Properties files',
    Dockerfile: 'Dockerfile', 'a.md': 'Markdown', 'a.cs': 'C#', 'a.txt': undefined, 'a.unknown': undefined, README: undefined,
  }
  for (const [file, name] of Object.entries(expected)) assert.equal(matchLanguage(file)?.name, name, file)
})

test('代码块语言认名称、别名和后缀', () => {
  const expected = { python: 'Python', py: 'Python', js: 'JavaScript', JSON: 'JSON', cs: 'C#', yml: 'YAML', bat: 'Batch', 没有: undefined, '': undefined }
  for (const [info, name] of Object.entries(expected)) assert.equal(matchCodeLanguage(info)?.name, name, info)
})

test('改动后撤回原样就不算未保存', () => {
  const doc = open('一\n二')
  assert.equal(isDirty(doc), false)
  doc.content = Text.of(['一'])
  assert.equal(isDirty(doc), true)
  doc.content = Text.of(['一', '二'])
  assert.equal(isDirty(doc), false)
  doc.eol = '\n'
  assert.equal(isDirty(doc), true)
})

test('保存期间的新输入仍算未保存', () => {
  const doc = open('旧')
  const pending = snapshot(doc)
  doc.content = Text.of(['新'])
  applyChange(doc, savedChange(doc, pending, { name: 'b.py', path: 'C:\\b.py' }))
  assert.equal(isDirty(doc), true)
  assert.equal(doc.language, 'Python')
})

test('草稿往返后保留内容和未保存状态', () => {
  const doc = createBlank('未命名')
  assert.equal(isPristine(doc), true)
  doc.content = Text.of(['草稿', ''])
  doc.reading = true
  const restored = fromDraft(JSON.parse(JSON.stringify(toDraft(doc))))
  assert.equal(restored.content.toString(), '草稿\n')
  assert.equal(isDirty(restored), true)
  assert.equal(isPristine(restored), false)
  assert.equal(restored.reading, true)
})

test('新文档默认 Markdown，存成 .txt 后保留，存成 .py 后改用 Python', () => {
  const doc = createBlank('未命名')
  assert.equal(doc.language, 'Markdown')
  applyChange(doc, savedChange(doc, snapshot(doc), { name: '笔记.txt', path: null }))
  assert.equal(doc.language, 'Markdown')
  applyChange(doc, savedChange(doc, snapshot(doc), { name: 'a.py', path: null }))
  assert.equal(doc.language, 'Python')
})

test('可以换编码重新读取', () => {
  const doc = open('中文', 'gbk')
  applyChange(doc, decodeAgain(doc, 'utf-8'))
  assert.equal(doc.lossy, true)
  applyChange(doc, decodeAgain(doc, 'gbk'))
  assert.deepEqual([doc.content.toString(), doc.lossy, isDirty(doc)], ['中文', false, false])
})

test('所有语言与纯文本均支持阅读模式，切换语言保持阅读状态并报告变化的字段', () => {
  const doc = createBlank('未命名')
  assert.equal(canRead(doc), true)
  assert.deepEqual(applyChange(doc, { reading: true }), { reading: true })
  assert.deepEqual(applyChange(doc, { language: 'Python' }), { language: 'Python' })
  assert.equal(doc.reading, true)
  assert.equal(canRead(doc), true)
  assert.deepEqual(applyChange(doc, { language: null }), { language: null })
  assert.equal(doc.reading, true)
  assert.equal(canRead(doc), true)

  // 非 Markdown 文档的草稿往返同样保留阅读状态
  const py = openDocument({ name: 'a.py', path: 'C:\\a.py', bytes: encode('print(1)\n', 'utf-8', '\n') }).doc
  applyChange(py, { reading: true })
  const restored = fromDraft(JSON.parse(JSON.stringify(toDraft(py))))
  assert.equal(restored.language, 'Python')
  assert.equal(restored.reading, true)
})

test('修改时间在打开、保存和草稿往返中完整保留', () => {
  const { doc } = openDocument({ name: 'a.md', path: 'C:\\a.md', bytes: encode('旧', 'utf-8', '\n'), modTime: 1700000001 })
  assert.equal(doc.modTime, 1700000001)
  const pending = snapshot(doc)
  applyChange(doc, savedChange(doc, pending, { name: 'a.md', path: 'C:\\a.md', modTime: 1700000099 }))
  assert.equal(doc.modTime, 1700000099)
  const restored = fromDraft(JSON.parse(JSON.stringify(toDraft(doc))))
  assert.equal(restored.modTime, 1700000099)
})

test('renameDeclinedLanguage 在原地保存时保留，在切换语言或改名/另存后自动清除', () => {
  const { doc } = openDocument({ name: 'script.lua', path: 'C:\\script.lua', bytes: encode('return 1\n', 'utf-8', '\n') })
  assert.equal(doc.renameDeclinedLanguage, undefined)

  // 切为纯文本 (null) 并选择保持原名：与未拒绝态 undefined 清晰区分
  applyChange(doc, { language: null, languagePinned: true })
  assert.equal(doc.renameDeclinedLanguage, undefined)
  applyChange(doc, { renameDeclinedLanguage: null })
  assert.equal(doc.renameDeclinedLanguage, null)

  // 原地保存不清除“保持原名”记忆
  applyChange(doc, savedChange(doc, snapshot(doc), { name: 'script.lua', path: 'C:\\script.lua', modTime: 10 }))
  assert.equal(doc.renameDeclinedLanguage, null)

  // 切换新语言或重命名后清除记忆
  applyChange(doc, { language: 'Python', languagePinned: true })
  assert.equal(doc.renameDeclinedLanguage, undefined)

  applyChange(doc, { renameDeclinedLanguage: 'Python' })
  applyChange(doc, savedChange(doc, snapshot(doc), { name: 'script.py', path: 'C:\\script.py', modTime: 20 }))
  assert.equal(doc.renameDeclinedLanguage, undefined)
})
