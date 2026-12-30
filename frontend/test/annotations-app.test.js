import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Text } from '@codemirror/state'
import { createAnnotations, createRedPenController } from '../src/app/annotations.js'
import { createAnnotationsStore } from '../src/app/annotations-store.js'
import { createCommands } from '../src/app/commands.js'
import { createDrafts } from '../src/app/drafts.js'
import { createFiles } from '../src/app/files.js'
import { createFonts } from '../src/app/fonts.js'
import { loadPreferences } from '../src/app/preferences.js'
import { createRedPenController as createRedPenControllerDirect } from '../src/app/red-pen-controller.js'
import { decodeAgain, openDocument, savedChange, snapshot } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import {
  DEFAULT_CJK_SLOT,
  DEFAULT_FONT_PREF,
  DEFAULT_LATIN_SLOT,
  LATIN_UNICODE_RANGE,
  buildFontStack,
  importedFontCssFamily,
  needsLatinIsolation,
} from '../src/core/fonts.js'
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
  workspace.update(draft, { name: 'notes.txt', path: 'D:\\Work\\Notes.txt', lastPathChangeKind: 'rename' })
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
    const textarea = noteDialog.querySelector('.annotation-textarea')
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
    assert.deepEqual(Object.keys(patches[0].updates), [])
    assert.deepEqual(patches[0].deletes, [])
    assert.deepEqual(Object.keys(patches[0].itemPatches), ['c:\\a.md'])
    assert.equal(patches[0].itemPatches['c:\\a.md'].upserts[0].replacement, '秋江潮水')
    assert.equal(patches[0].itemPatches['c:\\other.md'], undefined, '不得覆盖未修改的 c:\\other.md')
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
    assert.equal(patches[0].itemPatches['c:\\y.md'].upserts.length, 2)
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

/** 创建模拟跨进程磁盘锁合并行为的内存标注存储（支持 updates / deletes / itemPatches）。 */
function createSharedAnnotationDisk(initialFiles = {}) {
  const files = {}
  for (const [k, v] of Object.entries(initialFiles)) files[k] = v.map((item) => ({ ...item }))
  const patches = []
  return {
    files,
    patches,
    platform: {
      loadAnnotationsStore: async () => ({
        status: Object.keys(files).length ? 'ok' : 'missing',
        backupPath: '',
        files: JSON.parse(JSON.stringify(files)),
      }),
      patchAnnotationsStore: async (patch = {}) => {
        patches.push(JSON.parse(JSON.stringify(patch)))
        for (const key of patch.deletes ?? []) delete files[key]
        for (const [key, list] of Object.entries(patch.updates ?? {})) {
          if (list.length) files[key] = list.map((item) => ({ ...item }))
          else delete files[key]
        }
        for (const [key, delta] of Object.entries(patch.itemPatches ?? {})) {
          const deleted = new Set(delta.deletedIds ?? [])
          const byId = new Map()
          for (const item of files[key] ?? []) {
            if (!deleted.has(item.id)) byId.set(item.id, { ...item })
          }
          for (const item of delta.upserts ?? []) {
            if (!deleted.has(item.id)) byId.set(item.id, { ...item })
          }
          const merged = [...byId.values()].sort((a, b) => a.from - b.from || a.to - b.to || a.createdAt - b.createdAt)
          if (merged.length) files[key] = merged
          else delete files[key]
        }
      },
    },
  }
}

test('#18 多窗口同文件条目级合并、重开/聚焦同步与已删标注防复活', async () => {
  const text = '第一句内容。第二句内容。第三句内容。第四句内容。'
  const disk = createSharedAnnotationDisk()

  // 情况一：主窗口加 1 条 -> 移交新窗口加 2 条 -> 主窗口重开看到 3 条 -> 再加 1 条后磁盘共 4 条
  const wsA = createWorkspace()
  const annA = createAnnotations({ workspace: wsA, platform: disk.platform })
  await annA.init()
  const docA1 = openDocument({ name: 'a.md', path: 'C:\\a.md', bytes: encode(text, 'utf-8', '\n') }).doc
  wsA.add(docA1)
  const m1 = annA.addMark(docA1, { from: 0, to: 5 }, { note: '主窗1' })
  await annA.flush()
  wsA.remove(docA1)

  const wsB = createWorkspace()
  const annB = createAnnotations({ workspace: wsB, platform: disk.platform })
  await annB.init()
  const docB = openDocument({ name: 'a.md', path: 'C:\\a.md', bytes: encode(text, 'utf-8', '\n') }).doc
  wsB.add(docB)
  const m2 = annB.addMark(docB, { from: 6, to: 11 }, { note: '副窗2' })
  const m3 = annB.addMark(docB, { from: 12, to: 17 }, { note: '副窗3' })
  await annB.flush()
  assert.equal(disk.files['c:\\a.md'].length, 3)

  // 主窗口重新打开 a.md，异步从磁盘拉取最新标注 -> 看到全部 3 条
  const docA2 = openDocument({ name: 'a.md', path: 'C:\\a.md', bytes: encode(text, 'utf-8', '\n') }).doc
  wsA.add(docA2)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(annA.forDoc(docA2).length, 3)

  // 主窗口再添 1 条 -> 磁盘共 4 条
  const m4 = annA.addMark(docA2, { from: 18, to: 23 }, { note: '主窗4' })
  await annA.flush()
  assert.equal(disk.files['c:\\a.md'].length, 4)
  assert.deepEqual(
    disk.files['c:\\a.md'].map((x) => x.id).sort(),
    [m1.id, m2.id, m3.id, m4.id].sort(),
  )

  // 情况一点五：两个窗口同时打开并并发增删，聚焦 syncFromDisk 后双向一致
  await annB.syncFromDisk()
  assert.equal(annB.forDoc(docB).length, 4)
  annA.remove(docA2, m1.id)
  const m5 = annA.addMark(docA2, { from: 0, to: 3 }, { note: 'A并发新增' })
  await annA.flush()
  const m6 = annB.addMark(docB, { from: 3, to: 5 }, { note: 'B并发新增' })
  await annB.flush()
  assert.equal(disk.files['c:\\a.md'].some((x) => x.id === m1.id), false, 'A 删除的 m1 绝不能被 B 恢复')
  assert.equal(disk.files['c:\\a.md'].some((x) => x.id === m5.id), true, 'A 新增的 m5 必须保留')
  assert.equal(disk.files['c:\\a.md'].some((x) => x.id === m6.id), true, 'B 新增的 m6 必须保留')
  await annA.syncFromDisk()
  await annB.syncFromDisk()
  assert.equal(annA.forDoc(docA2).length, 5)
  assert.equal(annB.forDoc(docB).length, 5)

  // 情况二：新窗口清空全部标注后正文前移，主窗口重开不得将已删标注写回磁盘
  wsA.remove(docA2)
  annB.clearDoc(docB)
  await annB.flush()
  assert.equal(disk.files['c:\\a.md'], undefined)
  const patchesBefore = disk.patches.length

  const shiftedDocA = openDocument({ name: 'a.md', path: 'C:\\a.md', bytes: encode(`前置新增行\n${text}`, 'utf-8', '\n') }).doc
  wsA.add(shiftedDocA)
  await new Promise((r) => setTimeout(r, 10))
  await annA.flush()
  assert.equal(annA.forDoc(shiftedDocA).length, 0)
  assert.equal(disk.files['c:\\a.md'], undefined, '已删除标注不得因重开重锚复活')
  assert.equal(disk.patches.length, patchesBefore)
})

test('#19 读失败恢复后按 ID 合并磁盘原有标注与内存新增，不覆盖原有数据', async () => {
  const text = '第一段内容。第二段内容。第三段内容。第四段内容。'
  const disk = createSharedAnnotationDisk({
    'c:\\a.md': [
      { id: 'orig-1', kind: 'mark', from: 0, to: 5, quote: '第一段内容', prefix: '', suffix: '。', replacement: '', note: '', createdAt: 1 },
      { id: 'orig-2', kind: 'note', from: 6, to: 11, quote: '第二段内容', prefix: '。', suffix: '。', replacement: '', note: '旧备注', createdAt: 2 },
    ],
  })

  // 1. 复现标准场景：已有 2 条 -> 启动读失败 -> 恢复可读后新增 1 条 -> 界面与磁盘共有 3 条
  let failLoad = true
  const ws = createWorkspace()
  const ann = createAnnotations({
    workspace: ws,
    platform: {
      loadAnnotationsStore: async () => {
        if (failLoad) throw new Error('EBUSY')
        return disk.platform.loadAnnotationsStore()
      },
      patchAnnotationsStore: disk.platform.patchAnnotationsStore,
    },
    notify: () => {},
  })
  await ann.init()
  assert.equal(ann.isReadFailed(), true)
  const doc = openDocument({ name: 'a.md', path: 'C:\\a.md', bytes: encode(text, 'utf-8', '\n') }).doc
  ws.add(doc)
  assert.equal(ann.forDoc(doc).length, 0)

  // 重试仍失败时：磁盘原 2 条不受影响，新标注保留在待合并队列中
  const m3 = ann.addMark(doc, { from: 12, to: 17 }, { note: '失败期新增' })
  await ann.flush()
  assert.equal(ann.isReadFailed(), true)
  assert.equal(disk.files['c:\\a.md'].length, 2, '重试仍失败时磁盘原标注必须丝毫不损')

  // 恢复可读后再新增 1 条 -> 界面和磁盘均合并为全部 4 条（orig-1, orig-2, m3, m4）
  failLoad = false
  const m4 = ann.addMark(doc, { from: 18, to: 23 }, { note: '恢复后新增' })
  await ann.flush()
  assert.equal(ann.isReadFailed(), false)
  assert.equal(ann.forDoc(doc).length, 4)
  assert.deepEqual(
    disk.files['c:\\a.md'].map((x) => x.id).sort(),
    ['orig-1', 'orig-2', m3.id, m4.id].sort(),
  )
})

test('#20 另存为复制标注并保留原文件标注，仅原子改名时移动删除旧路径', async () => {
  const disk = createSharedAnnotationDisk()
  const ws = createWorkspace()
  const ann = createAnnotations({ workspace: ws, platform: disk.platform })
  await ann.init()

  const text = '春江潮水连海平，海上明月共潮生。'
  const doc = openDocument({ name: 'a.md', path: 'C:\\work\\a.md', bytes: encode(text, 'utf-8', '\n') }).doc
  ws.add(doc)
  const m1 = ann.addMark(doc, { from: 0, to: 7 }, { note: '原稿标注' })
  await ann.flush()
  assert.equal(disk.files['c:\\work\\a.md'].length, 1)

  // 1. 另存为 copy.md -> 复制标注，原路径 c:\work\a.md 保持完好
  ws.update(doc, { name: 'copy.md', path: 'C:\\work\\copy.md', lastPathChangeKind: 'saveAs' })
  await ann.flush()
  assert.equal(disk.files['c:\\work\\a.md'].length, 1, '另存为绝不能删除原文件标注')
  assert.equal(disk.files['c:\\work\\copy.md'].length, 1, '副本应继承原标注')
  assert.equal(disk.files['c:\\work\\copy.md'][0].id, m1.id)

  // 副本继续增改不影响原文件
  ann.addMark(doc, { from: 8, to: 15 }, { note: '副本独有' })
  await ann.flush()
  assert.equal(disk.files['c:\\work\\a.md'].length, 1)
  assert.equal(disk.files['c:\\work\\copy.md'].length, 2)

  // 重新打开原文件 a.md -> 仍看到原稿 1 条标注
  const reopenedA = openDocument({ name: 'a.md', path: 'C:\\work\\a.md', bytes: encode(text, 'utf-8', '\n') }).doc
  ws.add(reopenedA)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(ann.forDoc(reopenedA).length, 1)

  // 2. 切换语言后原子改名保存（lastPathChangeKind: 'rename'）-> 标注移动，旧路径清除
  ws.update(doc, { name: 'copy.txt', path: 'C:\\work\\copy.txt', lastPathChangeKind: 'rename' })
  await ann.flush()
  assert.equal(disk.files['c:\\work\\copy.md'], undefined, '原子改名后旧路径不应残留记录')
  assert.equal(disk.files['c:\\work\\copy.txt'].length, 2)

  // 3. 未保存草稿首次保存 -> 正常写入新路径
  ws.addBlank()
  const untitled = ws.active
  ws.update(untitled, { content: Text.of(['全新草稿内容']) })
  ann.addMark(untitled, { from: 0, to: 4 }, { note: '草稿首存' })
  ws.update(untitled, { name: 'first.md', path: 'C:\\work\\first.md', lastPathChangeKind: null })
  await ann.flush()
  assert.equal(disk.files['c:\\work\\first.md'].length, 1)
})

test('#22 红笔控制器独立拆分到 app/red-pen-controller.js 且彻底移除无用变量 syncingDraftDocs', () => {
  assert.equal(createRedPenController, createRedPenControllerDirect)
  const annSource = readFileSync(fileURLToPath(new URL('../src/app/annotations.js', import.meta.url)), 'utf8')
  const ctrlSource = readFileSync(fileURLToPath(new URL('../src/app/red-pen-controller.js', import.meta.url)), 'utf8')
  assert.doesNotMatch(annSource, /\bsyncingDraftDocs\b/)
  assert.doesNotMatch(ctrlSource, /\bsyncingDraftDocs\b/)
  assert.doesNotMatch(ctrlSource, /from\s+['"]\.\/annotations\.js['"]/, '控制器不得反向依赖 annotations.js')
})

test('#25/#24 选区超限提示不截断正文、保留建议首尾换行与缩进、阅读模式歧义选区拦截', async () => {
  const ws = createWorkspace()
  ws.addBlank()
  const longText = '甲'.repeat(3000)
  ws.update(ws.active, { content: Text.of([longText]) })
  const notices = []
  let dialogOpened = 0
  const ann = createAnnotations({
    workspace: ws,
    platform: { loadAnnotationsStore: async () => ({ status: 'missing', backupPath: '', files: {} }), patchAnnotationsStore: async () => {} },
    notify: (m) => notices.push(m),
  })
  await ann.init()
  const fakeEditor = {
    getSelection: () => ({ from: 0, to: 3000, text: longText, empty: false }),
    replaceRange: (from, to, text) => {
      ws.update(ws.active, { content: ws.active.content.replace(from, to, Text.of(text.split('\n'))) })
      return true
    },
  }
  const controller = createRedPenControllerDirect({
    workspace: ws,
    annotations: ann,
    editor: fakeEditor,
    content: {
      getReaderSelectionRange: () => ({ from: 0, to: 0, text: '重复', ambiguous: true }),
    },
    openDialog: () => { dialogOpened++ },
    notify: (m) => notices.push(m),
  })

  // 1. 超过 2000 字符选区：拒绝创建/弹窗/采纳，给出明确提示且正文不变
  assert.equal(ann.addMark(ws.active, { from: 0, to: 3000 }), null)
  assert.equal(controller.markSelection({ from: 0, to: 3000 }), null)
  controller.openCompose({ kind: 'replace', range: { from: 0, to: 3000 } })
  assert.equal(dialogOpened, 0)
  assert.equal(controller.applyReplacement(ws.active, { from: 0, to: 3000, quote: longText, replacement: '一' }), false)
  assert.equal(ws.active.content.length, 3000, '超限拒绝后正文必须丝毫不变')
  assert.ok(notices.some((m) => m.includes('2000')))

  // 2. 替换整行含末尾换行符：换行符完整保留，不会把下一行拼到当前行末尾
  ws.update(ws.active, { content: Text.of(['第一行', '第二行', '第三行']) })
  const lineMark = ann.addMark(ws.active, { from: 0, to: 4 }, { kind: 'replace', replacement: '新行\n' })
  assert.equal(lineMark.quote, '第一行\n')
  assert.equal(lineMark.replacement, '新行\n')
  assert.equal(controller.applyReplacement(ws.active, lineMark), true)
  assert.equal(ws.active.content.toString(), '新行\n第二行\n第三行')

  // 3. 替换带前导缩进代码：缩进完整保留
  ws.update(ws.active, { content: Text.of(['    b()', '    d()']) })
  const indentMark = ann.addMark(ws.active, { from: 0, to: 7 }, { kind: 'replace', replacement: '    c()' })
  assert.equal(indentMark.replacement, '    c()')
  assert.equal(controller.applyReplacement(ws.active, indentMark), true)
  assert.equal(ws.active.content.toString(), '    c()\n    d()')

  // 4. #24 阅读模式歧义选区：提示切换到编辑模式，不误标错误位置
  ws.update(ws.active, { reading: true })
  assert.equal(controller.markSelection(), null)
  assert.ok(notices.some((m) => m.includes('无法唯一定位')))
})

test('#25/#26 校对弹窗保留前导缩进与末尾换行、空串才禁用采纳，列表弹窗展示未定位条目并允许删除', async () => {
  const prevDoc = globalThis.document
  const prevDialog = globalThis.HTMLDialogElement
  const prevRaf = globalThis.requestAnimationFrame
  class MiniEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.className = ''
      this.value = ''
      this.hidden = false
      this.disabled = false
      this.offsetWidth = 60
      this.offsetLeft = 0
      this.children = []
      this.parentElement = null
      this.dataset = {}
      this.style = {}
      this.listeners = new Map()
      this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false }
    }
    setAttribute() {}
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') n.parentElement = this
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
    focus() {}
    addEventListener(t, fn) { (this.listeners.get(t) ?? this.listeners.set(t, []).get(t)).push(fn) }
    showModal() { this.open = true }
    close() {
      this.open = false
      for (const fn of [...(this.listeners.get('close') ?? [])]) fn()
    }
    querySelectorAll(sel) {
      const out = []
      const walk = (n) => {
        for (const c of n.children ?? []) {
          if (typeof c === 'string') continue
          const match = (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) || c.tagName === sel.toUpperCase()
          if (match) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
    click() { if (!this.disabled) this.onclick?.({ currentTarget: this, preventDefault() {}, stopPropagation() {} }) }
  }
  const body = new MiniEl('body')
  globalThis.document = {
    body,
    createElement: (tag) => new MiniEl(tag),
    querySelector: (sel) => body.querySelector(sel),
  }
  globalThis.HTMLDialogElement = { prototype: { closedBy: '' } }
  globalThis.requestAnimationFrame = (cb) => cb()
  try {
    // 1. #25 保存与采纳均保留前导缩进与末尾换行
    const pSave = openAnnotationNoteDialog({ quote: '    b()', kind: 'replace', replacement: '    c()\n', isNew: false })
    const dialog = body.querySelector('.annotation-dialog')
    const replaceField = dialog.querySelector('.annotation-input')
    assert.equal(replaceField.tagName, 'TEXTAREA', '建议改为输入框应支持多行与换行符')
    dialog.querySelectorAll('button').find((b) => b.textContent === '保存').click()
    const saved = await pSave
    assert.equal(saved.replacement, '    c()\n')

    const pApply = openAnnotationNoteDialog({
      quote: '第一行\n',
      kind: 'replace',
      replacement: '新行\n',
      isNew: false,
      onApply: () => {},
    })
    const applyDialog = body.querySelector('.annotation-dialog')
    const applyBtn = applyDialog.querySelectorAll('button').find((b) => b.textContent === '采纳更改')
    assert.equal(applyBtn.hidden, false)
    // 清空为空串时才隐藏采纳按钮；仅空白或含缩进时允许采纳
    const applyInput = applyDialog.querySelector('.annotation-input')
    applyInput.value = ''
    applyInput.oninput()
    assert.equal(applyBtn.hidden, true)
    applyInput.value = '新行\n'
    applyInput.oninput()
    assert.equal(applyBtn.hidden, false)
    applyBtn.click()
    const applied = await pApply
    assert.equal(applied.replacement, '新行\n')

    // 2. #26 列表弹窗渲染未定位条目：显示“未定位”、隐藏“采纳”、允许手动删除
    const deletedIds = []
    const pList = openAnnotationsListDialog({
      docName: 'cn.md',
      items: [
        { id: 'd1', kind: 'replace', dormant: true, line: null, quote: '原文片段', replacement: '新文', note: '暂未匹配' },
      ],
      onApply: () => assert.fail('未定位条目不可触发采纳'),
      onDelete: (item) => deletedIds.push(item.id),
    })
    const listDialog = body.querySelector('.annotations-list-dialog')
    const row = listDialog.querySelector('.annotation-row')
    assert.equal(row.dataset.dormant, 'true')
    assert.equal(row.querySelector('.annotation-line-pill').textContent, '未定位')
    assert.equal(row.querySelector('.annotation-row-main').disabled, true)
    assert.equal(row.querySelectorAll('.annotation-row-btn').some((b) => b.textContent === '采纳'), false)
    row.querySelectorAll('.annotation-row-btn').find((b) => b.textContent === '删除').click()
    assert.deepEqual(deletedIds, ['d1'])
    listDialog.querySelectorAll('button').find((b) => b.textContent === '关闭').click()
    await pList
  } finally {
    globalThis.document = prevDoc
    globalThis.HTMLDialogElement = prevDialog
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
  }
})

test('#26 选错编码或外部临时改稿时标注转入未定位不删盘，恢复后自动还原，主动删除照常生效', async () => {
  const disk = createSharedAnnotationDisk()
  const ws = createWorkspace()
  const ann = createAnnotations({ workspace: ws, platform: disk.platform })
  await ann.init()

  const utf8Text = '中文稿纸第一处标注，中文稿纸第二处标注。'
  const utf8Bytes = encode(utf8Text, 'utf-8', '\n')
  const doc = openDocument({ name: 'cn.md', path: 'C:\\cn.md', bytes: utf8Bytes }).doc
  ws.add(doc)
  const m1 = ann.addMark(doc, { from: 4, to: 9 }, { note: '第一处' })
  const m2 = ann.addMark(doc, { from: 14, to: 19 }, { kind: 'replace', replacement: '新第二处' })
  await ann.flush()
  assert.equal(disk.files['c:\\cn.md'].length, 2)

  // 情况一：误切 GBK 重读出现乱码 -> 已定位为空、未定位保留 2 条、磁盘丝毫未删
  ws.update(doc, decodeAgain(doc, 'gbk'))
  await ann.flush()
  assert.equal(ann.forDoc(doc).length, 0)
  assert.equal(ann.dormantForDoc(doc).length, 2)
  assert.equal(disk.files['c:\\cn.md'].length, 2, '未定位标注绝不能从 annotations.json 删除')

  // 列表控制器传入含 dormant=true 的未定位条目供用户查看或手动删除
  let listPayload = null
  const controller = createRedPenControllerDirect({
    workspace: ws,
    annotations: ann,
    openListDialog: (payload) => { listPayload = payload },
  })
  ws.activate(doc)
  controller.openList()
  assert.equal(listPayload.items.length, 2)
  assert.equal(listPayload.items.every((i) => i.dormant === true), true)

  // 切回 UTF-8 -> 2 条标注自动重新锚定全部恢复
  ws.update(doc, decodeAgain(doc, 'utf-8'))
  assert.equal(ann.forDoc(doc).length, 2)
  assert.equal(ann.dormantForDoc(doc).length, 0)
  assert.deepEqual(ann.forDoc(doc).map((x) => x.id).sort(), [m1.id, m2.id].sort())

  // 情况二：外部切分支临时改变正文 -> 转未定位不删盘；且正常输入 syncMapped 不丢未定位；切回分支后全部恢复
  const branchText = '临时切到另一个 Git 分支，完全不同的正文内容。'
  const branchDoc = openDocument({ name: 'cn.md', path: 'C:\\cn.md', bytes: encode(branchText, 'utf-8', '\n') }).doc
  ws.update(doc, { content: branchDoc.content, bytes: branchDoc.bytes, saved: branchDoc.saved })
  assert.equal(ann.forDoc(doc).length, 0)
  assert.equal(ann.dormantForDoc(doc).length, 2)
  assert.equal(disk.files['c:\\cn.md'].length, 2)

  // 期间在正文新增一条标注再做普通 syncMapped，不得丢弃 2 条未定位标注
  const tempMark = ann.addMark(doc, { from: 0, to: 4 }, { note: '分支临时' })
  ann.syncMapped(doc, [{ ...tempMark, from: 0, to: 4 }])
  assert.equal(ann.dormantForDoc(doc).length, 2)

  // 切回原分支 -> 原 2 条标注全部恢复，分支临时标注转未定位
  const restoredDoc = openDocument({ name: 'cn.md', path: 'C:\\cn.md', bytes: utf8Bytes }).doc
  ws.update(doc, { content: restoredDoc.content, bytes: restoredDoc.bytes, saved: restoredDoc.saved })
  assert.equal(ann.forDoc(doc).length, 2)
  assert.equal(ann.dormantForDoc(doc).length, 1)
  assert.equal(ann.dormantForDoc(doc)[0].id, tempMark.id)

  // 用户主动删除未定位标注与清空全部照常落盘
  assert.equal(ann.remove(doc, tempMark.id), true)
  assert.equal(ann.dormantForDoc(doc).length, 0)
  await ann.flush()
  assert.equal(disk.files['c:\\cn.md'].length, 2)
  assert.equal(ann.clearDoc(doc), true)
  await ann.flush()
  assert.equal(disk.files['c:\\cn.md'], undefined)
})

test('#27 未保存编辑删除标注不写坏磁盘、放弃/重载恢复基线、保存后提交删除、采纳更改走单事务接口', async () => {
  const disk = createSharedAnnotationDisk()
  const ws = createWorkspace()
  const ann = createAnnotations({ workspace: ws, platform: disk.platform })
  await ann.init()

  const text = '第一段保留文字。\n第二段被删文字。'
  const doc = openDocument({ name: 'edit.md', path: 'C:\\edit.md', bytes: encode(text, 'utf-8', '\n') }).doc
  ws.add(doc)
  const m1 = ann.addMark(doc, { from: 0, to: 7 }, { note: '保留' })
  const m2 = ann.addMark(doc, { from: 9, to: 16 }, { kind: 'replace', replacement: '改后文字' })
  await ann.flush()
  assert.equal(disk.files['c:\\edit.md'].length, 2)

  // 1. 删除带标注文字（文档变脏）后 syncMapped -> 内存仅剩 m1，但磁盘仍完整保留 m1+m2
  ws.update(doc, { content: Text.of(['第一段保留文字。', '']) })
  ann.syncMapped(doc, [m1])
  await ann.flush()
  assert.equal(ann.forDoc(doc).length, 1)
  assert.equal(disk.files['c:\\edit.md'].length, 2, '未保存编辑期间不得删除磁盘上的标注')

  // 2. 放弃更改并重新加载磁盘 -> 从基线恢复全部 2 条标注
  const reloaded = openDocument({ name: 'edit.md', path: 'C:\\edit.md', bytes: encode(text, 'utf-8', '\n') }).doc
  ws.update(doc, { content: reloaded.content, bytes: reloaded.bytes, saved: reloaded.saved })
  assert.equal(ann.forDoc(doc).length, 2)

  // 3. 删除带标注文字后关闭并选择“不保存” -> 重新打开仍看到全部 2 条标注
  ws.update(doc, { content: Text.of(['第一段保留文字。', '']) })
  ann.syncMapped(doc, [m1])
  ws.remove(doc)
  await ann.flush()
  assert.equal(disk.files['c:\\edit.md'].length, 2)

  const doc2 = openDocument({ name: 'edit.md', path: 'C:\\edit.md', bytes: encode(text, 'utf-8', '\n') }).doc
  ws.add(doc2)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(ann.forDoc(doc2).length, 2)

  // 4. 采纳更改：将 removeAnnotationId 交给 editor.replaceRange 单事务处理；撤销回原状时恢复标注
  const replaceCalls = []
  let removedSeparately = false
  const origRemove = ann.remove
  const annProxy = {
    ...ann,
    remove: (...args) => {
      removedSeparately = true
      return origRemove(...args)
    },
  }
  const controller = createRedPenControllerDirect({
    workspace: ws,
    annotations: annProxy,
    editor: {
      replaceRange: (from, to, insert, opts) => {
        replaceCalls.push({ from, to, insert, opts })
        ws.update(doc2, { content: doc2.content.replace(from, to, Text.of([insert])) })
        // 模拟单次 CodeMirror 事务中同步移除该标注并触发 onAnnotationsMapped
        ann.syncMapped(doc2, [m1])
        return true
      },
    },
  })
  assert.equal(controller.applyReplacement(doc2, m2), true)
  assert.equal(replaceCalls[0].opts.removeAnnotationId, m2.id)
  assert.equal(removedSeparately, false, '单事务已移除标注，不得额外调用 annotations.remove 破坏一次 Ctrl+Z')
  assert.equal(ann.forDoc(doc2).length, 1)
  assert.equal(disk.files['c:\\edit.md'].length, 2, '采纳后未保存前磁盘标注仍未删除')

  // 模拟 Ctrl+Z 撤销回原正文与原标注
  ws.update(doc2, { content: Text.of(['第一段保留文字。', '第二段被删文字。']) })
  ann.syncMapped(doc2, [m1, m2])
  assert.equal(ann.forDoc(doc2).length, 2)

  // 5. 阅读模式下采纳更改后，被采纳的标注不得残留为未定位条目
  ws.update(doc2, { reading: true })
  assert.equal(controller.applyReplacement(doc2, m2), true)
  assert.equal(replaceCalls.at(-1).opts.focus, false)
  assert.equal(ann.forDoc(doc2).length, 1)
  assert.equal(ann.dormantForDoc(doc2).length, 0, '阅读模式采纳更改不得把已采纳标注残留在未定位列表中')
  ws.update(doc2, { reading: false })

  // 6. 按 Ctrl+S 保存 -> 磁盘正式删除 m2、保留 m1
  const snap = snapshot(doc2)
  ws.update(doc2, savedChange(doc2, snap, { name: 'edit.md', path: 'C:\\edit.md', modTime: 999 }))
  await ann.flush()
  assert.deepEqual(disk.files['c:\\edit.md'].map((x) => x.id), [m1.id])
})

test('#48 字体目录或文件暂时读取失败时保留用户字体偏好，确认文件删除时才回退默认', async () => {
  const makePrefs = (initial) => {
    let font = JSON.parse(JSON.stringify(initial))
    let setCount = 0
    return {
      get: (k) => (k === 'font' ? JSON.parse(JSON.stringify(font)) : undefined),
      set: (k, v) => {
        if (k === 'font') {
          font = JSON.parse(JSON.stringify(v))
          setCount++
        }
      },
      get setCount() { return setCount },
    }
  }

  const savedPref = {
    cjk: { source: 'imported', id: 'imp-kai', family: 'MyKai', label: '自定楷体' },
    latin: { source: 'managed', id: 'jetbrains-mono', family: 'JetBrains Mono', label: 'JetBrains Mono' },
  }

  // 1. 字体目录暂时不可读（getFontsState 抛错）-> 不改写偏好；恢复后再次启动自动加载原字体
  {
    const prefs = makePrefs(savedPref)
    const registered = []
    let dirLocked = true
    const fonts = createFonts({
      platform: {
        getFontsState: async () => {
          if (dirLocked) throw new Error('EACCES: 字体目录被占用')
          return {
            downloadedIds: ['jetbrains-mono'],
            imported: [{ id: 'imp-kai', label: '自定楷体', family: 'MyKai', format: 'truetype' }],
          }
        },
        loadCachedFont: async (source, id) => {
          if (dirLocked) throw new Error('EACCES')
          return { id, family: source === 'imported' ? 'MyKai' : 'JetBrains Mono', base64Data: 'AAAA' }
        },
        registerFontFace: async (family) => { registered.push(family); return true },
      },
      preferences: prefs,
      confirm: async () => 'cancel',
      notify: () => {},
    })

    await fonts.init()
    assert.equal(prefs.setCount, 0, '目录读取失败时绝不可把用户字体改回默认')
    assert.deepEqual(prefs.get('font'), savedPref)
    assert.equal(registered.length, 0)

    // 恢复正常后再次启动 -> 自动恢复原字体并完成注册
    dirLocked = false
    await fonts.init()
    assert.equal(prefs.setCount, 0)
    assert.ok(registered.includes(importedFontCssFamily('imp-kai')))
    assert.ok(registered.includes('JetBrains Mono'))
  }

  // 2. 目录可读但单个字体文件暂时被占用（loadCachedFont 抛错或返回 null）-> 同样保留偏好
  {
    const prefs = makePrefs(savedPref)
    const registered = []
    let fileLocked = true
    const fonts = createFonts({
      platform: {
        getFontsState: async () => ({
          downloadedIds: ['jetbrains-mono'],
          imported: [{ id: 'imp-kai', label: '自定楷体', family: 'MyKai', format: 'truetype' }],
        }),
        loadCachedFont: async (source, id) => {
          if (fileLocked) {
            if (source === 'managed') throw new Error('EBUSY')
            return null
          }
          return { id, family: source === 'imported' ? 'MyKai' : 'JetBrains Mono', base64Data: 'BBBB' }
        },
        registerFontFace: async (family) => { registered.push(family); return true },
      },
      preferences: prefs,
      confirm: async () => 'cancel',
      notify: () => {},
    })

    await fonts.init()
    assert.equal(prefs.setCount, 0, '字体文件暂时不可读时绝不可清除用户设置')
    assert.deepEqual(prefs.get('font'), savedPref)

    fileLocked = false
    await fonts.init()
    assert.equal(prefs.setCount, 0)
    assert.ok(registered.includes(importedFontCssFamily('imp-kai')))
    assert.ok(registered.includes('JetBrains Mono'))
  }

  // 3. 目录可读且确认某槽位字体文件已被删除 -> 仅将确认缺失的槽位回退默认，保留完好槽位
  {
    const prefs = makePrefs(savedPref)
    const fonts = createFonts({
      platform: {
        getFontsState: async () => ({
          downloadedIds: [],
          imported: [{ id: 'imp-kai', label: '自定楷体', family: 'MyKai', format: 'truetype' }],
        }),
        loadCachedFont: async (_source, id) => ({ id, family: 'MyKai', base64Data: 'CCCC' }),
        registerFontFace: async () => true,
      },
      preferences: prefs,
      confirm: async () => 'cancel',
      notify: () => {},
    })

    await fonts.init()
    assert.equal(prefs.setCount, 1)
    assert.equal(prefs.get('font').cjk.id, 'imp-kai')
    assert.deepEqual(prefs.get('font').latin, DEFAULT_LATIN_SLOT)
  }
})

test('#49 同族不同字重本地导入字体按 ID 独立注册与构建字体栈，并兼容升级前旧偏好', async () => {
  assert.equal(importedFontCssFamily('imp-reg'), '__FoolscapImported_imp-reg')
  assert.equal(importedFontCssFamily(''), '')

  const registered = []
  let importSeq = 0
  const payloads = [
    { id: 'imp-arial-reg', label: 'Arial', family: 'Arial', format: 'truetype', base64Data: 'UkVH' },
    { id: 'imp-arial-bold', label: 'Arial Bold', family: 'Arial', format: 'truetype', base64Data: 'Qk9MRA==' },
  ]
  let currentFont = DEFAULT_FONT_PREF
  const fonts = createFonts({
    platform: {
      getFontsState: async () => ({ downloadedIds: [], imported: [] }),
      importLocalFont: async () => payloads[importSeq++] ?? null,
      registerFontFace: async (family, bin, opts) => {
        registered.push({ family, bin, unicodeRange: opts?.unicodeRange ?? '' })
        return true
      },
    },
    preferences: {
      get: () => currentFont,
      set: (_k, v) => { currentFont = v },
    },
    confirm: async () => 'cancel',
    notify: () => {},
  })

  // 1. 依次导入同一族的常规与粗体 -> 两者分别注册到不同 CSS 家族名与不同拉丁隔离名
  const regMeta = await fonts.importLocalFont()
  const boldMeta = await fonts.importLocalFont()
  assert.equal(regMeta.label, 'Arial')
  assert.equal(boldMeta.label, 'Arial Bold')
  assert.ok(registered.some((r) => r.family === '__FoolscapImported_imp-arial-reg' && r.unicodeRange === ''))
  assert.ok(registered.some((r) => r.family === '__FoolscapLatin____FoolscapImported_imp-arial-reg' && r.unicodeRange === LATIN_UNICODE_RANGE))
  assert.ok(registered.some((r) => r.family === '__FoolscapImported_imp-arial-bold' && r.unicodeRange === ''))
  assert.ok(registered.some((r) => r.family === '__FoolscapLatin____FoolscapImported_imp-arial-bold' && r.unicodeRange === LATIN_UNICODE_RANGE))

  // 2. 切换常规与粗体生成不同的 CSS --font-text 栈，且两字重混搭自动启用拉丁隔离
  const prefReg = {
    cjk: { source: 'imported', id: 'imp-arial-reg', family: 'Arial', label: 'Arial' },
    latin: { source: 'follow', id: 'follow-cjk', family: '', label: '' },
  }
  const prefBold = {
    cjk: { source: 'imported', id: 'imp-arial-bold', family: 'Arial', label: 'Arial Bold' },
    latin: { source: 'follow', id: 'follow-cjk', family: '', label: '' },
  }
  assert.notEqual(buildFontStack(prefReg), buildFontStack(prefBold))
  assert.ok(buildFontStack(prefReg).startsWith('"__FoolscapImported_imp-arial-reg",'))
  assert.ok(buildFontStack(prefBold).startsWith('"__FoolscapImported_imp-arial-bold",'))

  const mixedWeights = {
    cjk: { source: 'imported', id: 'imp-arial-reg', family: 'Arial', label: 'Arial' },
    latin: { source: 'imported', id: 'imp-arial-bold', family: 'Arial', label: 'Arial Bold' },
  }
  assert.equal(needsLatinIsolation(mixedWeights), true)
  const mixedStack = buildFontStack(mixedWeights, {
    isolatedLatinFamily: `__FoolscapLatin__${importedFontCssFamily('imp-arial-bold')}`,
  })
  assert.ok(mixedStack.startsWith('"__FoolscapLatin____FoolscapImported_imp-arial-bold", "__FoolscapImported_imp-arial-reg",'))

  // 3. 升级兼容：旧版本仅保存了 { source: 'imported', id, family: 'Arial', label: 'Arial' } 的设置仍可正常解析到唯一族名
  const legacyPref = { cjk: DEFAULT_CJK_SLOT, latin: { source: 'imported', id: 'imp-legacy01', family: 'Arial', label: 'Arial' } }
  assert.ok(buildFontStack(legacyPref).startsWith('"__FoolscapImported_imp-legacy01",'))
})

test('#57 createAnnotationsStore 独立存储模块：条目增量合并、读错保护与旧版混合大小写 UNC 键折叠迁移', async () => {
  // 1. 模块边界核验：存储细节拆至 app/annotations-store.js，app/annotations.js 不再直连底层存储接口
  const annSource = readFileSync(fileURLToPath(new URL('../src/app/annotations.js', import.meta.url)), 'utf8')
  const storeSource = readFileSync(fileURLToPath(new URL('../src/app/annotations-store.js', import.meta.url)), 'utf8')
  assert.match(annSource, /from\s+['"]\.\/annotations-store\.js['"]/)
  assert.doesNotMatch(annSource, /\bloadAnnotationsStore\b|\bpatchAnnotationsStore\b|\bpendingItemPatches\b/)
  assert.match(storeSource, /from\s+['"]\.\.\/core\/paths\.js['"]/)

  // 2. 磁盘同时存在规范 UNC 键、混合大小写旧键与正斜杠旧键 -> load 按 ID 折叠合并，规范键优先，只读不写盘
  const m1Legacy = { id: 'm1', kind: 'note', from: 0, to: 3, quote: '第一段', prefix: '', suffix: '', replacement: '', note: '旧键备注', createdAt: 1 }
  const m1Canonical = { id: 'm1', kind: 'note', from: 0, to: 3, quote: '第一段', prefix: '', suffix: '', replacement: '', note: '规范键备注', createdAt: 2 }
  const m2Legacy = { id: 'm2', kind: 'mark', from: 4, to: 7, quote: '第二段', prefix: '', suffix: '', replacement: '', note: '', createdAt: 3 }
  const m3Slash = { id: 'm3', kind: 'replace', from: 8, to: 11, quote: '第三段', prefix: '', suffix: '', replacement: '改第三段', note: '', createdAt: 4 }
  const disk = createSharedAnnotationDisk({
    '\\\\NAS\\Share\\doc.md': [m1Legacy, m2Legacy],
    '//NAS/Share/doc.md': [m3Slash],
    '\\\\nas\\share\\doc.md': [m1Canonical],
  })
  const store = createAnnotationsStore({ platform: disk.platform, notify: () => {} })
  assert.equal(await store.load(), true)

  const key = '\\\\nas\\share\\doc.md'
  const loaded = store.get(key)
  assert.deepEqual(loaded.map((x) => x.id), ['m1', 'm2', 'm3'])
  assert.equal(loaded.find((x) => x.id === 'm1').note, '规范键备注', '同 ID 时规范键条目优先于历史旧键')

  // 无修改时 flush 不触碰磁盘
  await store.flush()
  assert.equal(disk.patches.length, 0)

  // 模拟另一新窗口已在规范键并发新增 m9，而本窗口新增 m4 并删除 m2 -> 落盘后退役旧键、保留 m1/m3/m4/m9、不复活 m2
  const m9Concurrent = { id: 'm9', kind: 'mark', from: 12, to: 15, quote: '他窗段', prefix: '', suffix: '', replacement: '', note: '', createdAt: 9 }
  disk.files[key].push(m9Concurrent)

  const m4Local = { id: 'm4', kind: 'note', from: 16, to: 19, quote: '第四段', prefix: '', suffix: '', replacement: '', note: '本地新增', createdAt: 10 }
  store.recordItemUpsert(key, m4Local)
  store.recordItemDelete(key, 'm2')
  await store.flush()

  assert.equal(disk.files['\\\\NAS\\Share\\doc.md'], undefined, '旧混合大小写 UNC 键应被原子清理')
  assert.equal(disk.files['//NAS/Share/doc.md'], undefined, '旧正斜杠 UNC 键应被原子清理')
  assert.deepEqual(
    disk.files[key].map((x) => x.id).sort(),
    ['m1', 'm3', 'm4', 'm9'],
    '迁移旧键后应完整保留规范键原有项、他窗并发项、旧键未删项与本地新增项，且不复活已删项',
  )

  // 3. 读失败保护态拒绝落盘，恢复读取后 preserveDirty 保留未写改动
  let failRead = true
  const notices = []
  const guardedStore = createAnnotationsStore({
    platform: {
      loadAnnotationsStore: async () => {
        if (failRead) throw new Error('EACCES')
        return disk.platform.loadAnnotationsStore()
      },
      patchAnnotationsStore: disk.platform.patchAnnotationsStore,
    },
    notify: (m) => notices.push(m),
  })
  assert.equal(await guardedStore.load(), false)
  assert.equal(guardedStore.isReadFailed(), true)
  assert.match(notices[0], /暂停保存/)

  const m5 = { id: 'm5', kind: 'mark', from: 20, to: 23, quote: '第五段', prefix: '', suffix: '', replacement: '', note: '', createdAt: 11 }
  guardedStore.recordItemUpsert(key, m5)
  const patchesBefore = disk.patches.length
  await guardedStore.flush()
  assert.equal(disk.patches.length, patchesBefore, '读失败保护态绝不可写盘')

  failRead = false
  assert.equal(await guardedStore.load({ preserveDirty: true, reportFailure: false }), true)
  assert.equal(guardedStore.isReadFailed(), false)
  await guardedStore.flush()
  assert.equal(disk.files[key].some((x) => x.id === 'm5'), true)
  assert.equal(disk.files[key].some((x) => x.id === 'm4'), true)

  // 4. recordWholeFileDelete 同时清理规范键与尚未迁移的历史旧键
  const disk2 = createSharedAnnotationDisk({
    '\\\\NAS\\Share\\clear.md': [m2Legacy],
  })
  const store2 = createAnnotationsStore({ platform: disk2.platform })
  await store2.load()
  store2.recordWholeFileDelete('\\\\nas\\share\\clear.md')
  await store2.flush()
  assert.deepEqual(disk2.files, {})
})

test('#57 共享文件 UNC 路径大小写不同时仍能显示与操作已有标注，且升级后历史标注不丢失', async () => {
  const text = '第一段网络共享正文。\n第二段网络共享正文。\n第三段网络共享正文。'
  const legacyKey = '\\\\NAS\\Share\\Team\\Doc.md'
  const canonicalKey = '\\\\nas\\share\\team\\doc.md'
  const disk = createSharedAnnotationDisk({
    [legacyKey]: [
      { id: 'u1', kind: 'mark', from: 0, to: 9, quote: '第一段网络共享正文', prefix: '', suffix: '。', replacement: '', note: '', createdAt: 1 },
      { id: 'u2', kind: 'note', from: 11, to: 20, quote: '第二段网络共享正文', prefix: '\n', suffix: '。', replacement: '', note: '旧版共享备注', createdAt: 2 },
    ],
  })

  // 1. 升级后以全小写 UNC 路径打开 -> 立即可见旧版混合大小写键下的全部 2 条标注，且未改动时不写盘
  const ws1 = createWorkspace()
  const ann1 = createAnnotations({ workspace: ws1, platform: disk.platform })
  await ann1.init()
  const docLower = openDocument({ name: 'doc.md', path: '\\\\nas\\share\\team\\doc.md', bytes: encode(text, 'utf-8', '\n') }).doc
  ws1.add(docLower)
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(ann1.forDoc(docLower).map((x) => x.id), ['u1', 'u2'])
  assert.equal(disk.patches.length, 0)

  // 2. 以正斜杠 UNC 路径打开同一共享文件 -> 同样可见全部 2 条标注
  const wsSlash = createWorkspace()
  const annSlash = createAnnotations({ workspace: wsSlash, platform: disk.platform })
  await annSlash.init()
  const docSlash = openDocument({ name: 'Doc.md', path: '//NAS/Share/Team/Doc.md', bytes: encode(text, 'utf-8', '\n') }).doc
  wsSlash.add(docSlash)
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(annSlash.forDoc(docSlash).map((x) => x.id), ['u1', 'u2'])

  // 3. 在小写路径上新增第 3 条并删除第 1 条 -> 旧混合大小写键清理，规范键保留 u2 与 u3
  const u3 = ann1.addMark(docLower, { from: 22, to: 31 }, { kind: 'replace', replacement: '新第三段' })
  assert.equal(ann1.remove(docLower, 'u1'), true)
  await ann1.flush()

  assert.equal(disk.files[legacyKey], undefined, '修改后旧混合大小写 UNC 键应被清理，避免已删标注复活')
  assert.deepEqual(disk.files[canonicalKey].map((x) => x.id).sort(), ['u2', u3.id].sort())

  // 4. 新会话改用大写 UNC 路径重新打开 -> 仍看到 u2 与 u3，u1 不会复活
  const ws2 = createWorkspace()
  const ann2 = createAnnotations({ workspace: ws2, platform: disk.platform })
  await ann2.init()
  const docUpper = openDocument({ name: 'DOC.MD', path: '\\\\NAS\\SHARE\\TEAM\\DOC.MD', bytes: encode(text, 'utf-8', '\n') }).doc
  ws2.add(docUpper)
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(ann2.forDoc(docUpper).map((x) => x.id).sort(), ['u2', u3.id].sort())
})
