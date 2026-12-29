import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Text } from '@codemirror/state'
import { createAnnotations, createRedPenController } from '../src/app/annotations.js'
import { createCommands } from '../src/app/commands.js'
import { createDrafts } from '../src/app/drafts.js'
import { createFiles } from '../src/app/files.js'
import { loadPreferences } from '../src/app/preferences.js'
import { openDocument } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { createWorkspace } from '../src/core/workspace.js'
import * as platform from '../src/platform.js'
import { openAnnotationNoteDialog, openAnnotationsListDialog } from '../src/views/annotations.js'
import { createContent } from '../src/views/content.js'
import { LARGE_READER_THRESHOLD, READER_PAGE_CHARS, getReaderPageRange, pageIndexForOffset, renderDocument } from '../src/views/markdown.js'
import { createRedPenToolbar } from '../src/views/redpen-toolbar.js'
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

test('红笔 v2 弹窗（划线/更改/备注与采纳更改）、列表徽章、状态栏入口与 Ctrl+R / Ctrl+Shift+R 快捷键', async () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevDialog = globalThis.HTMLDialogElement
  const prevRaf = globalThis.requestAnimationFrame

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.id = ''
      this.className = ''
      this.textContent = ''
      this.value = ''
      this.hidden = false
      this.disabled = false
      this.offsetWidth = 60
      this.offsetHeight = 28
      this.offsetLeft = 0
      this.children = []
      this.parentElement = null
      this.dataset = {}
      this.style = {}
      this.attrs = new Map()
      this.listeners = new Map()
      this.classList = {
        add: (...names) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean))
          names.forEach((n) => s.add(n))
          this.className = [...s].join(' ')
        },
        remove: (...names) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean))
          names.forEach((n) => s.delete(n))
          this.className = [...s].join(' ')
        },
        toggle: (name, force) => {
          const has = this.className.split(/\s+/).includes(name)
          const next = force === undefined ? !has : Boolean(force)
          if (next) this.classList.add(name)
          else this.classList.remove(name)
          return next
        },
        contains: (name) => this.className.split(/\s+/).includes(name),
      }
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'aria-pressed') this.ariaPressed = String(v)
    }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') { this.textContent += n; continue }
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
    contains(target) { return target === this || this.children.some((c) => c.contains?.(target)) }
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
    click() { if (!this.disabled) this.onclick?.({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {} }) }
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
  globalThis.requestAnimationFrame = (cb) => cb()

  try {
    // 1. 统一校对弹窗：切换到“更改”、填写建议改为 + 备注、Ctrl+Enter 快捷保存
    const savedPayloads = []
    const notePromise = openAnnotationNoteDialog({
      quote: '纸墨风文本编辑器',
      kind: 'note',
      note: '旧批注',
      isNew: false,
      onSave: (payload) => savedPayloads.push(payload),
    })
    const noteDialog = body.querySelector('dialog.annotation-dialog')
    const kindButtons = noteDialog.querySelector('.segmented').querySelectorAll('button')
    assert.deepEqual(kindButtons.map((b) => b.textContent), ['划线', '更改', '备注'])
    kindButtons[1].click()
    const replaceInput = noteDialog.querySelector('.annotation-input')
    const textarea = noteDialog.querySelector('textarea')
    replaceInput.value = '安静的纸墨编辑器'
    replaceInput.oninput()
    textarea.value = '更贴合品牌定位'
    textarea.onkeydown({ ctrlKey: true, key: 'Enter', preventDefault() {} })
    const noteRes = await notePromise
    assert.deepEqual(noteRes, { action: 'save', kind: 'replace', replacement: '安静的纸墨编辑器', note: '更贴合品牌定位' })
    assert.deepEqual(savedPayloads, [{ kind: 'replace', replacement: '安静的纸墨编辑器', note: '更贴合品牌定位' }])

    // 1b. 弹窗内点击“采纳更改”按钮直接触发 onApply
    const applied = []
    const applyPromise = openAnnotationNoteDialog({
      quote: '错别字',
      kind: 'replace',
      replacement: '正确词',
      isNew: false,
      readOnly: false,
      onApply: (text) => applied.push(text),
    })
    const applyDialog = body.querySelector('dialog.annotation-dialog')
    const applyBtn = applyDialog.querySelectorAll('button').find((b) => b.textContent === '采纳更改')
    assert.ok(applyBtn && !applyBtn.hidden)
    applyBtn.click()
    assert.deepEqual(await applyPromise, { action: 'apply', replacement: '正确词' })
    assert.deepEqual(applied, ['正确词'])

    // 2. 列表弹窗：展示类型徽章（更改/备注）、→ 建议改字、支持采纳与删除
    const listApplied = []
    const deleted = []
    const listPromise = openAnnotationsListDialog({
      docName: 'notes.md',
      items: [
        { id: 'a1', kind: 'replace', line: 12, from: 50, to: 60, quote: '旧措辞', replacement: '新措辞', note: '更精炼' },
        { id: 'a2', kind: 'note', line: 30, from: 150, to: 165, quote: '第二处', replacement: '', note: '核查数据' },
      ],
      onApply: (item) => listApplied.push(item.id),
      onDelete: (item) => deleted.push(item.id),
    })
    const listDialog = body.querySelector('dialog.annotations-list-dialog')
    const rows = listDialog.querySelectorAll('.annotation-row')
    assert.equal(rows.length, 2)
    assert.equal(rows[0].querySelector('.annotation-kind-badge').textContent, '更改')
    assert.equal(rows[0].querySelector('.annotation-row-replace').textContent, '→ 新措辞')
    assert.equal(rows[1].querySelector('.annotation-kind-badge').textContent, '备注')
    rows[1].querySelectorAll('.annotation-row-btn').find((b) => b.textContent === '删除').click()
    assert.deepEqual(deleted, ['a2'])
    assert.equal(listDialog.querySelectorAll('.annotation-row').length, 1)
    rows[0].querySelectorAll('.annotation-row-btn').find((b) => b.textContent === '采纳').click()
    const listRes = await listPromise
    assert.equal(listRes.action, 'apply')
    assert.deepEqual(listApplied, ['a1'])

    // 3. 状态栏红笔计数入口与 Ctrl+R / Ctrl+Shift+R 快捷键（保持 AltGraph 与未绑定键不误触）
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
    bindShortcuts(commands, preferences)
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
    assert.equal(fire('r'), true)
    assert.equal(fire('R', { shiftKey: true }), true)
    assert.equal(fire('r', { getModifierState: (k) => k === 'AltGraph' }), false)
    assert.equal(fire('n', { altKey: true }), false)
    assert.deepEqual(ran, ['mark', 'note'])
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.HTMLDialogElement = prevDialog
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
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

test('#10/#11/#15 红笔增量合并、损坏备份与读失败保护重试、未存盘草稿红笔跨重启持久化与首次保存迁移', async () => {
  // 1. #10 空改动 flush 是 100% no-op；改动仅发送脏路径键的 patchAnnotationsStore
  {
    const patches = []
    const platformMock = {
      loadAnnotationsStore: async () => ({
        status: 'ok',
        backupPath: '',
        files: {
          'c:\\other.md': [{ id: 'o1', kind: 'mark', from: 0, to: 3, quote: '他窗稿', replacement: '', note: '', createdAt: 1 }],
        },
      }),
      patchAnnotationsStore: async (patch) => patches.push(patch),
    }
    const ws = createWorkspace()
    const ann = createAnnotations({ workspace: ws, platform: platformMock })
    await ann.init()
    await ann.flush()
    assert.equal(patches.length, 0, '无改动时 flush 绝不写盘')

    const docA = openDocument({ name: 'a.md', path: 'C:\\a.md', bytes: encode('春江潮水连海平', 'utf-8', '\n') }).doc
    ws.add(docA)
    ann.addMark(docA, { from: 0, to: 4 }, { kind: 'replace', replacement: '秋江潮水', note: '换季节' })
    await ann.flush()
    assert.equal(patches.length, 1)
    assert.deepEqual(Object.keys(patches[0].updates), ['c:\\a.md'])
    assert.deepEqual(patches[0].deletes, [])
    assert.equal(patches[0].updates['c:\\a.md'][0].replacement, '秋江潮水')
    assert.equal(patches[0].updates['c:\\other.md'], undefined, '不得覆盖未修改的 c:\\other.md')
  }

  // 2. #11 corrupt_backed_up 提示备份路径且允许后续写入；I/O 读错暂停保存并在下次编辑时重试一次
  {
    const notices = []
    const patches = []
    const ws = createWorkspace()
    const ann = createAnnotations({
      workspace: ws,
      platform: {
        loadAnnotationsStore: async () => ({ status: 'corrupt_backed_up', backupPath: 'C:\\backup\\annotations.corrupt.json', files: {} }),
        patchAnnotationsStore: async (patch) => patches.push(patch),
      },
      notify: (m) => notices.push(m),
    })
    await ann.init()
    assert.match(notices[0], /原文件已备份至 C:\\backup\\annotations\.corrupt\.json/)
    const doc = openDocument({ name: 'x.md', path: 'C:\\x.md', bytes: encode('测试文本', 'utf-8', '\n') }).doc
    ws.add(doc)
    ann.addMark(doc, { from: 0, to: 2 })
    await ann.flush()
    assert.equal(patches.length, 1)
  }

  {
    const notices = []
    const patches = []
    let failLoad = true
    let loadAttempts = 0
    const ws = createWorkspace()
    const ann = createAnnotations({
      workspace: ws,
      platform: {
        loadAnnotationsStore: async () => {
          loadAttempts++
          if (failLoad) throw new Error('EACCES')
          return { status: 'ok', backupPath: '', files: {} }
        },
        patchAnnotationsStore: async (patch) => patches.push(patch),
      },
      notify: (m) => notices.push(m),
    })
    await ann.init()
    assert.equal(ann.isReadFailed(), true)
    assert.match(notices[0], /为保护原有标注已暂停保存/)

    // 退出无编辑：不重试、不写盘
    await ann.flush()
    assert.equal(loadAttempts, 1)
    assert.equal(patches.length, 0)

    // 下次用户编辑仍失败时：重试 1 次后继续拒绝写盘
    const doc = openDocument({ name: 'y.md', path: 'C:\\y.md', bytes: encode('保留原始数据', 'utf-8', '\n') }).doc
    ws.add(doc)
    ann.addMark(doc, { from: 0, to: 2 })
    await ann.flush()
    assert.equal(loadAttempts, 2)
    assert.equal(patches.length, 0, '重试仍失败时绝不覆盖原文件')

    // 当磁盘恢复可读后，下一次用户编辑重试成功并落盘
    failLoad = false
    ann.addMark(doc, { from: 2, to: 4 }, { note: '恢复后新增' })
    await ann.flush()
    assert.equal(loadAttempts, 3)
    assert.equal(ann.isReadFailed(), false)
    assert.equal(patches.length, 1)
    assert.equal(patches[0].updates['c:\\y.md'].length, 2)
  }

  // 3. #15 未存盘草稿红笔标注随 drafts.json 跨重启恢复，首次保存后迁移进 annotations.json 并清空 draftAnnotations
  {
    const storage = new Map()
    const patches = []
    const platformMock = {
      canReadPaths: () => true,
      load: async (key) => (storage.has(key) ? JSON.parse(storage.get(key)) : null),
      store: async (key, value) => void storage.set(key, JSON.stringify(value)),
      loadAnnotationsStore: async () => ({ status: 'missing', backupPath: '', files: {} }),
      patchAnnotationsStore: async (patch) => patches.push(patch),
    }

    const ws1 = createWorkspace()
    const drafts1 = createDrafts({ workspace: ws1, platform: platformMock, notify: () => {} })
    const ann1 = createAnnotations({ workspace: ws1, platform: platformMock, notify: () => {} })
    await ann1.init()
    await drafts1.restore()

    ws1.update(ws1.active, { content: Text.of(['草稿里也有红笔校对']) })
    ann1.addMark(ws1.active, { from: 5, to: 9 }, { kind: 'replace', replacement: '朱砂批注', note: '草稿测试' })
    assert.equal(ws1.active.draftAnnotations.length, 1)
    await drafts1.flush()

    // 模拟重启恢复
    const ws2 = createWorkspace()
    const drafts2 = createDrafts({ workspace: ws2, platform: platformMock, notify: () => {} })
    const ann2 = createAnnotations({ workspace: ws2, platform: platformMock, notify: () => {} })
    await ann2.init()
    await drafts2.restore()

    const restored = ws2.active
    assert.equal(restored.path, null)
    assert.equal(ann2.forDoc(restored).length, 1)
    assert.equal(ann2.forDoc(restored)[0].replacement, '朱砂批注')

    // 首次保存赋予真实路径 -> 迁移进 patchAnnotationsStore 并清空 doc.draftAnnotations
    ws2.update(restored, { name: 'saved.md', path: 'D:\\saved.md' })
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(restored.draftAnnotations.length, 0)
    assert.equal(patches.length, 1)
    assert.equal(patches[0].updates['d:\\saved.md'][0].replacement, '朱砂批注')
  }
})

test('Red-Pen v2 控制器（一键采纳更改/只读拦截/顶部入口）与划词浮条 + #16 分页阅读打印范围选择', async () => {
  // 1. createRedPenController：采纳更改调用 editor.replaceRange 并删除标注；只读文件拒绝采纳；顶部按钮有选区弹菜单、无选区开列表
  const ws = createWorkspace()
  ws.addBlank()
  ws.update(ws.active, { content: Text.of(['这是旧文字示例']) })
  const notices = []
  const replacedCalls = []
  const topMenus = []
  let listOpened = 0
  const ann = createAnnotations({
    workspace: ws,
    platform: { loadAnnotationsStore: async () => ({ status: 'missing', backupPath: '', files: {} }), patchAnnotationsStore: async () => {} },
    notify: (m) => notices.push(m),
  })
  await ann.init()
  const item = ann.addMark(ws.active, { from: 2, to: 5 }, { kind: 'replace', replacement: '新文字' })

  let selection = { from: 0, to: 2, text: '这是', empty: false }
  const fakeEditor = {
    getSelection: () => selection,
    replaceRange: (from, to, text) => {
      replacedCalls.push({ from, to, text })
      ws.update(ws.active, { content: ws.active.content.replace(from, to, Text.of([text])) })
      return true
    },
  }
  const controller = createRedPenController({
    workspace: ws,
    annotations: ann,
    editor: fakeEditor,
    openTopMenu: (_anchor, items) => topMenus.push(items),
    openListDialog: () => { listOpened++ },
    notify: (m) => notices.push(m),
  })

  // 顶部按钮有选区 -> 展开菜单（含 划线/更改/备注/列表）
  controller.handleTopButton({})
  assert.equal(topMenus.length, 1)
  assert.deepEqual(topMenus[0].filter((x) => typeof x === 'object').map((x) => x.label), [
    '红笔划线',
    '红笔更改…',
    '红笔备注…',
    '红笔标注列表…',
  ])

  // 无选区 -> 直接打开标注列表
  selection = { from: 0, to: 0, text: '', empty: true }
  controller.handleTopButton({})
  assert.equal(listOpened, 1)

  // 一键采纳更改 -> 替换正文并移除标注
  assert.equal(controller.applyReplacement(ws.active, item), true)
  assert.deepEqual(replacedCalls, [{ from: 2, to: 5, text: '新文字' }])
  assert.equal(ws.active.content.toString(), '这是新文字示例')
  assert.equal(ann.forDoc(ws.active).length, 0)

  // 只读文件拒绝采纳
  ws.update(ws.active, { lossy: true })
  assert.equal(controller.applyReplacement(ws.active, { ...item, quote: '新文字', replacement: '改不动' }), false)
  assert.ok(notices.some((m) => m.includes('只读')))

  // 2. #16 分页阅读模式打印范围选择 + 划词浮条显隐
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame

  const docListeners = new Map()
  const winListeners = new Map()
  const makeNode = (tag, id = '') => {
    const attrs = new Map()
    const node = {
      tagName: tag.toUpperCase(),
      id,
      className: '',
      textContent: '',
      title: '',
      hidden: false,
      inert: false,
      scrollTop: 0,
      scrollHeight: 1000,
      clientHeight: 500,
      offsetWidth: 164,
      offsetHeight: 34,
      offsetLeft: 0,
      children: [],
      dataset: {},
      style: {},
      classList: { toggle() {}, contains: () => false },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = [...items] },
      contains(target) { return target === this || this.children.some((c) => c.contains?.(target)) },
      addEventListener() {},
      removeEventListener() {},
      remove() {},
      focus() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    }
    return node
  }
  const editorEl = makeNode('div', 'editor')
  const readerEl = makeNode('article', 'reader')
  const modeEl = makeNode('div', 'mode')
  const redpenEl = makeNode('button', 'redpen')
  const bodyEl = makeNode('body')
  const nodesById = { editor: editorEl, reader: readerEl, mode: modeEl, redpen: redpenEl }
  globalThis.document = {
    body: bodyEl,
    documentElement: { clientWidth: 1200, clientHeight: 800 },
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => nodesById[id] ?? null,
    querySelector: () => null,
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: (t) => docListeners.delete(t),
  }
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: (t, fn) => winListeners.set(t, fn),
    removeEventListener: (t) => winListeners.delete(t),
  }
  globalThis.requestAnimationFrame = (cb) => cb()

  try {
    // 2a. 划词悬浮工具条：1..2000 字符显示在选区上方 8px，超 2000 字符或 Escape/scroll 隐藏
    const toolbarActions = []
    let toolbarSel = { from: 0, to: 4, text: '测试选区', empty: false }
    const toolbar = createRedPenToolbar({
      workspace: ws,
      editor: {
        getSelection: () => toolbarSel,
        getSelectionAnchorRect: () => ({ left: 200, right: 320, top: 180, bottom: 200 }),
      },
      onAction: (payload) => toolbarActions.push(payload),
    })
    assert.equal(toolbar.refresh(), true)
    assert.equal(toolbar.element.hidden, false)
    assert.equal(toolbar.element.style.top, '138px', '180 - 34 - 8 = 138px')
    // 点击“更改”按钮触发 action=replace 并隐藏浮条
    toolbar.element.children[2].onclick({ preventDefault() {}, stopPropagation() {} })
    assert.equal(toolbar.element.hidden, true)
    assert.deepEqual(toolbarActions, [{ action: 'replace', range: { from: 0, to: 4, text: '测试选区' } }])

    // 超 2000 字符不显示浮条
    toolbarSel = { from: 0, to: 2001, text: 'a'.repeat(2001), empty: false }
    assert.equal(toolbar.refresh(), false)
    assert.equal(toolbar.element.hidden, true)

    // 2b. #16 分页阅读模式打印：仅当前页 / 全部内容临时整篇渲染并还原页码与滚动条 / 超 500 万字拒打
    const printWs = createWorkspace()
    const longDoc = openDocument({
      name: 'long.txt',
      path: null,
      bytes: encode('这是一行较长的测试正文。\n'.repeat(30_000), 'utf-8', '\n'),
    }).doc
    assert.ok(longDoc.content.length > LARGE_READER_THRESHOLD)
    printWs.add(longDoc)
    printWs.activate(longDoc)
    printWs.update(longDoc, { reading: true })

    let printChoice = 'cancel'
    let printSnapshots = []
    const contentView = createContent({
      workspace: printWs,
      editor: { focus() {}, scrollProgress: () => 0 },
      copy: () => {},
      confirm: async () => printChoice,
      printPage: () => printSnapshots.push(readerEl.children.map((c) => c.className)),
      shortcut: 'Ctrl+E',
    })
    // 等待分页初次渲染完成并模拟滚动到第 2 页 scrollTop=245
    printWs.update(longDoc, { reading: false })
    printWs.update(longDoc, { reading: true })
    await new Promise((r) => setTimeout(r, 10))
    readerEl.scrollTop = 245

    // 取消 -> 不打印
    printChoice = 'cancel'
    await contentView.print()
    assert.equal(printSnapshots.length, 0)

    // 仅当前页 -> 保持分页结构直接打印
    printChoice = 'page'
    await contentView.print()
    assert.equal(printSnapshots.length, 1)
    assert.deepEqual(printSnapshots[0], ['reader-pager', 'reader-page-body', 'reader-pager'])

    // 全部内容 -> 临时渲染整篇（无 reader-pager），打印后立即还原分页结构与 scrollTop=245
    printChoice = 'all'
    await contentView.print()
    assert.equal(printSnapshots.length, 2)
    assert.deepEqual(printSnapshots[1], ['reader-plain'], '打印全部内容时必须渲染为完整非分页正文')
    assert.deepEqual(readerEl.children.map((c) => c.className), ['reader-pager', 'reader-page-body', 'reader-pager'])
    assert.equal(readerEl.scrollTop, 245, '打印结束后必须精确还原阅读页滚动位置')

    // 超过 500 万字符 -> 拒绝整篇打印并抛出清晰中文报错
    const megaDoc = { ...longDoc, content: { length: 5_000_001 } }
    printWs.add(megaDoc)
    printWs.activate(megaDoc)
    await assert.rejects(contentView.print(), /超过 500 万字符/)
    toolbar.destroy()
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
  }
})

test('platform 浏览器回退：patchPreferences 合并、loadAnnotationsStore 损坏备份与 patchAnnotationsStore 增量写入', async () => {
  const prevStorage = globalThis.localStorage
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
  }
  try {
    // 1. patchPreferences 增量合并保留已有键
    store.set('preferences', JSON.stringify({ theme: 'dark', fontSize: 16 }))
    const merged = await platform.patchPreferences({ wrap: false })
    assert.deepEqual(merged, { theme: 'dark', fontSize: 16, wrap: false })
    assert.deepEqual(JSON.parse(store.get('preferences')), { theme: 'dark', fontSize: 16, wrap: false })

    // 2. loadAnnotationsStore 损坏 JSON 自动备份并返回 corrupt_backed_up
    store.set('annotations', '{broken json')
    const loaded = await platform.loadAnnotationsStore()
    assert.equal(loaded.status, 'corrupt_backed_up')
    assert.match(loaded.backupPath, /^annotations\.corrupt-/)
    assert.equal(store.get(loaded.backupPath), '{broken json')
    assert.deepEqual(loaded.files, {})

    // 3. patchAnnotationsStore 空变更不写，非空按路径键合并与删除
    await platform.patchAnnotationsStore({ updates: { 'c:\\a.md': [{ id: '1' }], 'c:\\b.md': [{ id: '2' }] }, deletes: [] })
    await platform.patchAnnotationsStore({ updates: { 'c:\\c.md': [{ id: '3' }] }, deletes: ['c:\\b.md'] })
    assert.deepEqual(JSON.parse(store.get('annotations')).files, {
      'c:\\a.md': [{ id: '1' }],
      'c:\\c.md': [{ id: '3' }],
    })
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  }
})
