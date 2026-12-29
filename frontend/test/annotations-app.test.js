import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Text } from '@codemirror/state'
import { createAnnotations } from '../src/app/annotations.js'
import { createCommands } from '../src/app/commands.js'
import { createDrafts } from '../src/app/drafts.js'
import { createFiles } from '../src/app/files.js'
import { loadPreferences } from '../src/app/preferences.js'
import { openDocument } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { createWorkspace } from '../src/core/workspace.js'
import * as platform from '../src/platform.js'
import { openAnnotationNoteDialog, openAnnotationsListDialog } from '../src/views/annotations.js'
import { LARGE_READER_THRESHOLD, READER_PAGE_CHARS, getReaderPageRange, pageIndexForOffset, renderDocument } from '../src/views/markdown.js'
import { bindShortcuts } from '../src/views/shortcuts.js'
import { createStatusbar } from '../src/views/statusbar.js'

test('platform 二进制流桥接：>256KB 文件读走 GET /__foolscap_blob，写走 PrepareUploadBlob + POST /__foolscap_upload', async () => {
  const prevWin = globalThis.window
  const prevFetch = globalThis.fetch
  const bigBytes = new Uint8Array(300 * 1024)
  for (let i = 0; i < bigBytes.length; i++) bigBytes[i] = (i * 31) & 0xff
  const smallBytes = Uint8Array.of(65, 66, 67)
  const fetchCalls = []
  const saveRequests = []
  let prepareCalls = 0

  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method ?? 'GET', bodyLen: init.body?.length ?? 0 })
    if (url === '/__foolscap_blob/0123456789abcdef0123456789abcdef') {
      return { ok: true, status: 200, arrayBuffer: async () => bigBytes.buffer.slice(0) }
    }
    if (url === '/__foolscap_blob/missing') {
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    if (url === '/__foolscap_upload/fedcba9876543210fedcba9876543210' && init.method === 'POST') {
      return { ok: true, status: 204 }
    }
    return { ok: false, status: 500 }
  }
  globalThis.window = {
    go: {
      desktop: {
        App: {
          ReadFile: async (p) =>
            p.endsWith('big.txt')
              ? { name: 'big.txt', path: p, blobToken: '0123456789abcdef0123456789abcdef', modTime: 100 }
              : { name: 'gone.txt', path: p, blobToken: 'missing', modTime: 100 },
          PrepareUploadBlob: async () => {
            prepareCalls++
            return 'fedcba9876543210fedcba9876543210'
          },
          SaveFile: async (req) => {
            saveRequests.push(req)
            return { name: req.name, path: req.path || `C:\\${req.name}`, modTime: 200, conflict: false }
          },
        },
      },
    },
  }

  try {
    // 1. 大文件读取走 blobToken HTTP GET
    const big = await platform.readFileByPath('C:\\big.txt')
    assert.equal(big.bytes.length, bigBytes.length)
    assert.equal(big.bytes[12345], bigBytes[12345])
    assert.equal(fetchCalls[0].url, '/__foolscap_blob/0123456789abcdef0123456789abcdef')

    // 2. 失效 token 报明确中文错误
    await assert.rejects(platform.readFileByPath('C:\\gone.txt'), /HTTP 404/)

    // 3. 大文件保存（>256KB）走 PrepareUploadBlob + POST 上传 + 空 Base64 SaveFile
    await platform.saveFile({ name: 'big.txt', path: 'C:\\big.txt', bytes: bigBytes })
    assert.equal(prepareCalls, 1)
    assert.equal(fetchCalls.at(-1).method, 'POST')
    assert.equal(fetchCalls.at(-1).bodyLen, bigBytes.length)
    assert.equal(saveRequests[0].bytes, '')
    assert.equal(saveRequests[0].blobToken, 'fedcba9876543210fedcba9876543210')

    // 4. 小文件保存（<=256KB）直接内联 Base64，不调 PrepareUploadBlob
    await platform.saveFile({ name: 'small.txt', path: 'C:\\small.txt', bytes: smallBytes })
    assert.equal(prepareCalls, 1)
    assert.equal(saveRequests[1].bytes, 'QUJD')
    assert.equal(saveRequests[1].blobToken, undefined)
  } finally {
    globalThis.window = prevWin
    globalThis.fetch = prevFetch
  }
})

test('createDrafts 超大脏文件保护（>16M 字符）：不调用整篇 toString()，只提示一次并保持退出风险保护', async () => {
  const notices = []
  const stored = []
  const platform = {
    canReadPaths: () => true,
    load: async () => null,
    store: async (key, value) => stored.push({ key, value }),
    removeStore: async () => {},
  }
  const workspace = createWorkspace()
  const hugeContent = {
    length: 20_000_000,
    eq: () => false,
    toString() {
      throw new Error('绝不能对 2000 万字符脏文件调用 toString()')
    },
  }
  const cleanHugeContent = {
    length: 25_000_000,
    eq: (other) => other === cleanHugeContent,
    toString() {
      throw new Error('干净有路径大文件也不得调用 toString()')
    },
  }
  const dirtyHugeDoc = {
    name: 'huge-dirty.txt',
    path: 'C:\\huge-dirty.txt',
    bytes: null,
    modTime: 10,
    encoding: 'utf-8',
    eol: '\n',
    lossy: false,
    language: null,
    languagePinned: false,
    reading: false,
    content: hugeContent,
    saved: null,
  }
  const cleanHugeDoc = {
    name: 'huge-clean.txt',
    path: 'C:\\huge-clean.txt',
    bytes: null,
    modTime: 20,
    encoding: 'utf-8',
    eol: '\n',
    lossy: false,
    language: null,
    languagePinned: false,
    reading: false,
    content: cleanHugeContent,
    saved: { content: cleanHugeContent, encoding: 'utf-8', eol: '\n' },
  }
  workspace.add(cleanHugeDoc)
  workspace.add(dirtyHugeDoc)
  workspace.activate(dirtyHugeDoc)

  const drafts = createDrafts({ workspace, platform, notify: (m) => notices.push(m) })
  await drafts.flush()
  await drafts.flush()

  assert.equal(stored.at(-1).value.docs.length, 1, '干净大文件仍以空正文正常落盘，超大脏文件跳过序列化')
  assert.equal(stored.at(-1).value.docs[0].name, 'huge-clean.txt')
  assert.equal(notices.length, 1, '超限提示只弹一次')
  assert.match(notices[0], /大文件超出草稿自动缓存上限/)
  assert.equal(drafts.atRisk, true, '退出前仍应提醒用户保存超大脏文件')
})

test('createAnnotations：红笔标注增删改查、首次保存/改名自动迁移、外部重载重新锚定且绝不改动正文', async () => {
  const storage = new Map()
  const platform = {
    load: async (key) => (storage.has(key) ? JSON.parse(storage.get(key)) : null),
    store: async (key, value) => void storage.set(key, JSON.stringify(value)),
  }
  const workspace = createWorkspace()
  const notifications = []
  const annotations = createAnnotations({ workspace, platform, notify: (m) => notifications.push(m) })
  const events = []
  annotations.subscribe((doc, list) => events.push({ name: doc.name, count: list.length }))
  await annotations.init()

  // 1. 未保存草稿添加红笔划线与批注，原正文丝毫不变
  workspace.addBlank()
  const draft = workspace.active
  workspace.update(draft, { content: Text.of(['第一段：稿纸注重安静写作。', '第二段：红笔标注绝不污染原文件。']) })
  const textBefore = draft.content.toString()

  const m1 = annotations.addMark(draft, { from: 4, to: 12 })
  assert.equal(m1.quote, '稿纸注重安静写作')
  assert.equal(m1.note, '')
  assert.equal(draft.content.toString(), textBefore)

  // 相同范围合并并补充批注
  const m1Updated = annotations.addMark(draft, { from: 4, to: 12 }, { note: '核心理念' })
  assert.equal(m1Updated.id, m1.id)
  assert.equal(m1Updated.note, '核心理念')
  assert.equal(annotations.forDoc(draft).length, 1)

  // 2. 首次保存赋予 path 后，标注自动迁移到持久化存储
  workspace.update(draft, { name: 'notes.md', path: 'D:\\Work\\Notes.md' })
  await annotations.flush()
  const saved1 = JSON.parse(storage.get('annotations'))
  assert.equal(saved1.files['d:\\work\\notes.md'].length, 1)
  assert.equal(saved1.files['d:\\work\\notes.md'][0].note, '核心理念')

  // 3. 改名（如按语言改后缀）后，旧路径键迁移到新路径键
  workspace.update(draft, { name: 'notes.txt', path: 'D:\\Work\\Notes.txt' })
  await annotations.flush()
  const saved2 = JSON.parse(storage.get('annotations'))
  assert.equal(saved2.files['d:\\work\\notes.md'], undefined)
  assert.equal(saved2.files['d:\\work\\notes.txt'].length, 1)

  // 4. 新会话重新打开时自动按上下文重新锚定（即使文档开头新增了一行）
  const ws2 = createWorkspace()
  const ann2 = createAnnotations({ workspace: ws2, platform })
  await ann2.init()
  const reopened = openDocument({
    name: 'Notes.txt',
    path: 'd:/work/notes.txt',
    bytes: encode('新增前置行！\n第一段：稿纸注重安静写作。\n第二段：红笔标注绝不污染原文件。', 'utf-8', '\n'),
  }).doc
  ws2.add(reopened)
  const list2 = ann2.forDoc(reopened)
  assert.equal(list2.length, 1)
  assert.equal(reopened.content.sliceString(list2[0].from, list2[0].to), '稿纸注重安静写作')
  assert.equal(list2[0].note, '核心理念')

  // 5. 更新批注、删除单条与清空
  assert.equal(ann2.updateNote(reopened, list2[0].id, '修订后的批注').note, '修订后的批注')
  assert.equal(ann2.remove(reopened, list2[0].id), true)
  assert.equal(ann2.forDoc(reopened).length, 0)
  await ann2.flush()
  assert.deepEqual(JSON.parse(storage.get('annotations')).files, {})
})

test('大文档分页阅读（100 MiB Text）：< 50ms 瞬开、绝不调用整篇 toString()、相邻页严丝合缝且支持偏移寻页', () => {
  // 构造真实的 100 MiB（~104.8M 字符）CodeMirror Text，分批拼装且耗时 < 150ms
  const chunkLine = '猫猫的神秘小文档：春江潮水连海平，海上明月共潮生。1234567890 ABCDEFG\n'.repeat(1600) // ~64 KB
  const chunkText = Text.of(chunkLine.split('\n'))
  let huge = Text.empty
  const targetLen = 104_857_600
  // 倍增拼接 O(log N) 瞬间构造 100 MiB 平衡 B-Tree Text（与真实 100 MiB 文件结构完全一致）
  let block = chunkText
  while (huge.length < targetLen) {
    if (huge.length + block.length <= targetLen + block.length) {
      huge = huge.append(block)
    }
    if (block.length < targetLen / 2) block = block.append(block)
  }
  assert.ok(huge.length >= targetLen, `Text 长度应达 100 MiB（实得 ${huge.length}）`)

  // 包装 content 监控：若 renderDocument 调用整篇 toString() 则立即失败！
  const guardedContent = Object.create(huge)
  guardedContent.toString = () => {
    throw new Error('大文档阅读模式绝不可调用整篇 content.toString()！')
  }

  // 验证相邻页严丝合缝且 O(log N) 定位任意偏移
  const p0 = getReaderPageRange(guardedContent, 0)
  const p1 = getReaderPageRange(guardedContent, 1)
  const pLast = getReaderPageRange(guardedContent, p0.totalPages - 1)
  assert.equal(p0.paginated, true)
  assert.ok(p0.totalPages > 800)
  assert.equal(p0.from, 0)
  assert.equal(p0.to, p1.from, '相邻页边界必须严丝合缝，无漏字无重复')
  assert.equal(pLast.to, guardedContent.length)
  assert.equal(pageIndexForOffset(guardedContent, p1.from), 1)
  assert.equal(pageIndexForOffset(guardedContent, p1.from - 1), 0)
  assert.equal(pageIndexForOffset(guardedContent, guardedContent.length - 10), p0.totalPages - 1)
  assert.ok(LARGE_READER_THRESHOLD === 300_000 && READER_PAGE_CHARS === 120_000)

  // 用最小假 DOM 实测 renderDocument 渲染第 1 页耗时 < 50 ms
  const prevDoc = globalThis.document
  const makeNode = (tag) => {
    const attrs = new Map()
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      disabled: false,
      children: [],
      dataset: {},
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = [...items] },
    }
    return node
  }
  globalThis.document = { createElement: makeNode }
  try {
    const container = makeNode('article')
    const pageChanges = []
    const t0 = performance.now()
    const rendered = renderDocument(
      container,
      { content: guardedContent, language: null },
      () => {},
      { page: 0, onPageChange: (next) => pageChanges.push(next) },
    )
    const elapsed = performance.now() - t0
    assert.ok(elapsed < 50, `100 MiB 文档分页阅读渲染耗时应 < 50 ms，实测 ${elapsed.toFixed(2)} ms`)
    assert.equal(rendered.paginated, true)
    assert.equal(container.children.length, 3, '顶部 pager + .reader-page-body + 底部 pager')
    assert.equal(container.children[0].className, 'reader-pager')
    assert.equal(container.children[1].className, 'reader-page-body')
    assert.equal(container.children[2].className, 'reader-pager')

    // 点击“下一页”按钮触发 onPageChange(1)
    const controls = container.children[0].children[1]
    const nextBtn = controls.children[3]
    nextBtn.onclick()
    assert.deepEqual(pageChanges, [1])
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

test('红笔弹窗（openAnnotationNoteDialog / openAnnotationsListDialog）、状态栏入口与 Ctrl+Shift+M / Ctrl+Alt+M 快捷键', async () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevDialog = globalThis.HTMLDialogElement

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.id = ''
      this.className = ''
      this.textContent = ''
      this.value = ''
      this.hidden = false
      this.disabled = false
      this.children = []
      this.parentElement = null
      this.attrs = new Map()
      this.listeners = new Map()
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this
        this.children.push(n)
      }
    }
    replaceChildren(...nodes) {
      this.children = []
      this.append(...nodes)
    }
    remove() {
      if (!this.parentElement) return
      const i = this.parentElement.children.indexOf(this)
      if (i >= 0) this.parentElement.children.splice(i, 1)
      this.parentElement = null
    }
    addEventListener(type, fn) { (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)).push(fn) }
    showModal() { this.open = true }
    close() {
      this.open = false
      for (const fn of [...(this.listeners.get('close') ?? [])]) fn()
    }
    focus() {}
    querySelectorAll(sel) {
      const out = []
      const walk = (n) => {
        for (const c of n.children) {
          const match =
            (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) ||
            (sel.startsWith('dialog.') && c.tagName === 'DIALOG' && c.className.includes(sel.slice(7))) ||
            c.tagName === sel.toUpperCase()
          if (match) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
    click() { if (!this.disabled) this.onclick?.({ currentTarget: this, target: this }) }
  }

  const body = new FakeEl('body')
  const byIdMap = new Map()
  for (const id of ['position', 'count', 'annotations', 'language', 'encoding', 'eol']) {
    const node = new FakeEl(id === 'count' ? 'span' : 'button')
    node.id = id
    if (id === 'annotations') node.hidden = true
    byIdMap.set(id, node)
    body.append(node)
  }
  const winListeners = new Map()
  globalThis.document = {
    body,
    createElement: (tag) => new FakeEl(tag),
    getElementById: (id) => byIdMap.get(id) ?? null,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  }
  globalThis.window = {
    addEventListener: (type, fn) => winListeners.set(type, fn),
  }
  globalThis.HTMLDialogElement = { prototype: { closedBy: '' } }

  try {
    // 1. 批注弹窗：Ctrl+Enter 快捷保存
    const savedNotes = []
    const notePromise = openAnnotationNoteDialog({
      quote: '纸墨风文本编辑器',
      note: '旧批注',
      isNew: false,
      onSave: (note) => savedNotes.push(note),
    })
    const noteDialog = body.querySelector('dialog.annotation-dialog')
    const textarea = noteDialog.querySelector('textarea')
    textarea.value = '新增批注说明'
    textarea.onkeydown({ ctrlKey: true, key: 'Enter', preventDefault() {} })
    const noteRes = await notePromise
    assert.deepEqual(noteRes, { action: 'save', note: '新增批注说明' })
    assert.deepEqual(savedNotes, ['新增批注说明'])

    // 2. 列表弹窗：展示行号与批注，点击行触发跳转，点删除即时更新为空态
    const jumped = []
    const deleted = []
    const listPromise = openAnnotationsListDialog({
      docName: 'notes.md',
      items: [
        { id: 'a1', line: 12, from: 50, to: 60, quote: '关键段落', note: '重点核查' },
        { id: 'a2', line: 30, from: 150, to: 165, quote: '第二处', note: '' },
      ],
      onJump: (item) => jumped.push(item.id),
      onDelete: (item) => deleted.push(item.id),
    })
    const listDialog = body.querySelector('dialog.annotations-list-dialog')
    const rows = listDialog.querySelectorAll('.annotation-row')
    assert.equal(rows.length, 2)
    rows[1].querySelectorAll('.annotation-row-btn')[1].click()
    assert.deepEqual(deleted, ['a2'])
    assert.equal(listDialog.querySelectorAll('.annotation-row').length, 1)
    listDialog.querySelector('.annotation-row-main').click()
    const listRes = await listPromise
    assert.equal(listRes.action, 'jump')
    assert.deepEqual(jumped, ['a1'])

    // 3. 状态栏红笔计数入口与 Ctrl+Shift+M / Ctrl+Alt+M 快捷键（保持 AltGraph 与 Ctrl+Alt+N 不误触）
    const workspace = createWorkspace()
    workspace.addBlank()
    let openListCount = 0
    const statusbar = createStatusbar({
      workspace,
      onReopen: () => {},
      onOpenAnnotations: () => { openListCount++ },
    })
    statusbar.showAnnotations(0)
    assert.equal(byIdMap.get('annotations').hidden, true)
    statusbar.showAnnotations(4)
    assert.equal(byIdMap.get('annotations').hidden, false)
    assert.equal(byIdMap.get('annotations').textContent, '红笔 4')
    byIdMap.get('annotations').click()
    assert.equal(openListCount, 1)

    const ran = []
    const preferences = await loadPreferences({ platform: { load: async () => null, store: async () => {} }, onError: assert.fail })
    const commands = createCommands({
      workspace,
      files: {},
      preferences,
      openSearch: () => {},
      redPen: {
        mark: () => ran.push('mark'),
        note: () => ran.push('note'),
        list: () => ran.push('list'),
      },
    })
    bindShortcuts(commands)
    const onKeyDown = winListeners.get('keydown')
    const fire = (key, extra = {}) => {
      let prevented = false
      onKeyDown({
        key,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        isComposing: false,
        getModifierState: () => false,
        preventDefault: () => { prevented = true },
        stopPropagation: () => {},
        ...extra,
      })
      return prevented
    }
    assert.equal(fire('M', { shiftKey: true }), true)
    assert.equal(fire('m', { altKey: true }), true)
    assert.equal(fire('m', { altKey: true, getModifierState: (k) => k === 'AltGraph' }), false)
    assert.equal(fire('n', { altKey: true }), false)
    assert.deepEqual(ran, ['mark', 'note'])
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.HTMLDialogElement = prevDialog
  }
})

test('#177 大文件内存释放：>2MB 文件解码后释放 bytes 并支持按需重读编码，closedTabs 不滞留大字符串', async () => {
  // 1. 构造 >2 MB 的 GBK 文件，验证打开后 doc.bytes 被释放，但 reopen('gbk') 仍能按需从磁盘重读并再释放
  const gbkChunk = encode('中文稿纸测试\n', 'gbk', '\n')
  const totalBytes = new Uint8Array(2 * 1024 * 1024 + 64)
  for (let offset = 0; offset + gbkChunk.length <= totalBytes.length; offset += gbkChunk.length) {
    totalBytes.set(gbkChunk, offset)
  }
  let diskReads = 0
  const platform = {
    canReadPaths: () => true,
    load: async () => null,
    store: async () => {},
    readFiles: async (list) => list,
    readFilesByPaths: async () => {
      diskReads++
      return [{ name: 'big.txt', path: 'C:\\big.txt', bytes: totalBytes, modTime: 100 }]
    },
    saveFile: async (req) => ({ name: req.name, path: req.path, modTime: 200, conflict: false }),
  }
  const workspace = createWorkspace()
  const files = createFiles({ workspace, platform, confirm: async () => 'discard', notify: () => {} })

  await files.openPaths(['C:\\big.txt'])
  const doc = workspace.active
  assert.equal(doc.bytes, null, '>2 MB 磁盘文件解码后必须立刻释放重复的 Uint8Array')
  assert.equal(doc.canReopenFromDisk, true)

  // 按需以 UTF-8 / GBK 重读编码后再释放
  await files.reopen(doc, 'gbk')
  assert.equal(diskReads, 2)
  assert.equal(doc.bytes, null, '重读大文件后同样立即释放原始 bytes')
  assert.equal(doc.canReopenFromDisk, true)
  assert.equal(doc.encoding, 'gbk')

  // 2. 关闭干净有路径的大文件时，closedTabs 绝不调用整篇 doc.content.toString()，且 Ctrl+Shift+T 仍可重读磁盘恢复
  const guarded = Object.create(doc.content)
  guarded.toString = () => {
    throw new Error('关闭干净大文件时 closedTabs 绝不能调用 toString() 滞留 200MB 字符串！')
  }
  doc.content = guarded
  doc.saved = { content: guarded, encoding: doc.encoding, eol: doc.eol }
  assert.equal(await files.close(doc), true)
  assert.equal(files.canReopenClosed(), true)
  assert.equal(await files.reopenClosed(), true)
  assert.equal(workspace.active.name, 'big.txt')
  assert.equal(workspace.active.bytes, null)

  // 3. 关闭超 400 万字符的未保存脏大文件时，不将其压入 closedTabs（避免内存滞留）
  const dirtyDoc = workspace.active
  const hugeDirtyContent = {
    length: 5_000_000,
    eq: () => false,
    toString() {
      throw new Error('关闭超大脏文件绝不能序列化到 closedTabs！')
    },
  }
  dirtyDoc.path = null
  dirtyDoc.content = hugeDirtyContent
  dirtyDoc.saved = null
  assert.equal(await files.close(dirtyDoc), true)
  assert.equal(files.canReopenClosed(), false, '超 4M 字符未保存脏文档关闭时不压入 closedTabs')
})
