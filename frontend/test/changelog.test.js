import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CURRENT_VERSION,
  RELEASES,
  cleanVersion,
  getBuiltInRelease,
  isNewerVersion,
  parseReleaseMarkdown,
  tokenizeInlineCode,
} from '../src/core/changelog.js'
import { openReleaseNotesDialog } from '../src/views/release-notes.js'

/** 构造轻量内存 DOM，支持本测试中对话框、SVG、属性与事件交互。 */
function createMockDocument() {
  class MockText {
    constructor(data) {
      this.nodeType = 3
      this.data = String(data)
      this.parentNode = null
    }
    get textContent() {
      return this.data
    }
    set textContent(value) {
      this.data = String(value)
    }
  }

  class MockElement {
    constructor(tagName, ns = null) {
      this.nodeType = 1
      this.tagName = ns ? tagName : tagName.toUpperCase()
      this.namespaceURI = ns
      this.attributes = new Map()
      this.children = []
      this.parentNode = null
      this.listeners = new Map()
      this.open = false
      this.returnValue = ''
      this.onclick = null
      this.autofocus = false
      this.tabIndex = -1
    }

    get id() {
      return this.attributes.get('id') ?? ''
    }
    set id(value) {
      this.setAttribute('id', value)
    }

    get className() {
      return this.attributes.get('class') ?? ''
    }
    set className(value) {
      this.setAttribute('class', value)
    }

    get textContent() {
      return this.children.map((child) => child.textContent).join('')
    }
    set textContent(value) {
      this.children = [new MockText(value)]
      this.children[0].parentNode = this
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value))
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null
    }
    hasAttribute(name) {
      return this.attributes.has(name)
    }

    append(...nodes) {
      for (const node of nodes) {
        const child = typeof node === 'string' ? new MockText(node) : node
        child.parentNode = this
        this.children.push(child)
      }
    }

    remove() {
      if (!this.parentNode) return
      const index = this.parentNode.children.indexOf(this)
      if (index !== -1) this.parentNode.children.splice(index, 1)
      this.parentNode = null
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }

    dispatchEvent(event) {
      const list = this.listeners.get(event.type) ?? []
      for (const fn of list) fn(event)
      if (event.type === 'click' && typeof this.onclick === 'function') this.onclick(event)
    }

    click() {
      this.dispatchEvent({ type: 'click', target: this })
    }

    getBoundingClientRect() {
      return { left: 100, top: 80, right: 700, bottom: 680, width: 600, height: 600 }
    }

    showModal() {
      this.open = true
      this.setAttribute('open', '')
    }

    close(value) {
      if (value !== undefined) this.returnValue = String(value)
      this.open = false
      this.attributes.delete('open')
      this.dispatchEvent({ type: 'close', target: this })
    }

    matches(selector) {
      const parts = selector.split('.')
      const tag = parts[0]
      const classes = parts.slice(1)
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
      if (classes.length) {
        const own = new Set(this.className.split(/\s+/).filter(Boolean))
        for (const cls of classes) {
          if (!own.has(cls)) return false
        }
      }
      return true
    }

    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (child.nodeType !== 1) continue
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  const body = new MockElement('body')
  return {
    body,
    createElement: (tag) => new MockElement(tag),
    createElementNS: (ns, tag) => new MockElement(tag, ns),
    createTextNode: (data) => new MockText(data),
    querySelector: (selector) => body.querySelector(selector),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
  }
}

function withMockDom(fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const mockDoc = createMockDocument()
  globalThis.document = mockDoc
  globalThis.window = { removeEventListener: () => {} }
  const restore = () => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }
  try {
    const result = fn(mockDoc)
    return result?.finally ? result.finally(restore) : (restore(), result)
  } catch (error) {
    restore()
    throw error
  }
}

test('CURRENT_VERSION 与 RELEASES 结构完整且按版本倒序排列', () => {
  assert.equal(CURRENT_VERSION, '0.8.9')
  assert.ok(RELEASES.length >= 19)
  assert.equal(RELEASES[0].version, CURRENT_VERSION)

  for (let i = 1; i < RELEASES.length; i++) {
    assert.equal(isNewerVersion(RELEASES[i].version, RELEASES[i - 1].version), true)
  }
  for (const entry of RELEASES) {
    assert.ok(entry.summary.length >= 1, `${entry.version} 应包含摘要`)
    assert.ok(entry.sections.length >= 1, `${entry.version} 应包含更新分组`)
    for (const section of entry.sections) {
      assert.ok(['notice', 'feature', 'fix'].includes(section.kind))
      assert.ok(['list', 'cards'].includes(section.layout))
      assert.ok(section.label.length > 0)
      assert.ok(section.items.length > 0)
    }
  }
})

test('isNewerVersion 按 SemVer 严格比较版本号与预发布标识', () => {
  assert.equal(cleanVersion(' v0.2.0 '), '0.2.0')
  assert.equal(isNewerVersion('0.1.0', '0.2.0'), true)
  assert.equal(isNewerVersion('v0.1.0', 'V0.2.0'), true)
  assert.equal(isNewerVersion('0.2.0', '0.10.0'), true)
  assert.equal(isNewerVersion('0.9.9', '1.0.0'), true)
  assert.equal(isNewerVersion('0.2.0-beta.1', '0.2.0'), true)
  assert.equal(isNewerVersion('0.2.0-alpha.2', '0.2.0-beta.1'), true)
  assert.equal(isNewerVersion('0.2.0-rc.2', '0.2.0-rc.10'), true)

  assert.equal(isNewerVersion('0.2.0', '0.2.0'), false)
  assert.equal(isNewerVersion('0.2.0', '0.1.9'), false)
  assert.equal(isNewerVersion('0.2.0', '0.2.0-beta.1'), false)
  assert.equal(isNewerVersion('', '0.2.0'), false)
  assert.equal(isNewerVersion('0.2.0', ''), false)
  assert.equal(isNewerVersion('0.2', '0.3.0'), false)
  assert.equal(isNewerVersion('invalid', '0.2.0'), false)
})

test('getBuiltInRelease 返回匹配版本的深拷贝，并支持覆盖 previousVersion 与未知版本回退', () => {
  const current = getBuiltInRelease('v0.8.9')
  assert.equal(current.version, '0.8.9')
  assert.equal(current.toVersion, '0.8.9')
  assert.equal(current.fromVersion, '0.8.8')
  assert.equal(current.date, '2026-12-30')
  assert.ok(current.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))
  assert.ok(current.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  // 修改返回值不得污染内置 RELEASES
  current.summary.push('篡改')
  current.sections[0].items[0].title = '篡改'
  const fresh = getBuiltInRelease('0.8.9', 'v0.6.0')
  assert.equal(fresh.fromVersion, '0.6.0')
  assert.notEqual(fresh.sections[0].items[0].title, '篡改')

  const v88 = getBuiltInRelease('v0.8.8')
  assert.equal(v88.version, '0.8.8')
  assert.equal(v88.fromVersion, '0.8.7')
  assert.equal(v88.toVersion, '0.8.8')
  assert.ok(v88.sections.some((section) => section.kind === 'fix' && section.layout === 'cards'))
  assert.ok(v88.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v87 = getBuiltInRelease('v0.8.7')
  assert.equal(v87.version, '0.8.7')
  assert.equal(v87.fromVersion, '0.8.6')
  assert.equal(v87.toVersion, '0.8.7')
  assert.ok(v87.sections.some((section) => section.kind === 'fix' && section.layout === 'cards'))
  assert.ok(v87.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v86 = getBuiltInRelease('v0.8.6')
  assert.equal(v86.version, '0.8.6')
  assert.equal(v86.fromVersion, '0.8.5')
  assert.equal(v86.toVersion, '0.8.6')
  assert.ok(v86.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))
  assert.ok(v86.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v85 = getBuiltInRelease('v0.8.5')
  assert.equal(v85.version, '0.8.5')
  assert.equal(v85.fromVersion, '0.8.4')
  assert.equal(v85.toVersion, '0.8.5')
  assert.ok(v85.sections.some((section) => section.kind === 'fix' && section.layout === 'cards'))
  assert.ok(v85.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v84 = getBuiltInRelease('v0.8.4')
  assert.equal(v84.version, '0.8.4')
  assert.equal(v84.fromVersion, '0.8.3')
  assert.equal(v84.toVersion, '0.8.4')
  assert.ok(v84.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))
  assert.ok(v84.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v83 = getBuiltInRelease('v0.8.3')
  assert.equal(v83.version, '0.8.3')
  assert.equal(v83.fromVersion, '0.8.2')
  assert.equal(v83.toVersion, '0.8.3')
  assert.ok(v83.sections.some((section) => section.kind === 'fix' && section.layout === 'cards'))
  assert.ok(v83.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v82 = getBuiltInRelease('v0.8.2')
  assert.equal(v82.version, '0.8.2')
  assert.equal(v82.fromVersion, '0.8.1')
  assert.equal(v82.toVersion, '0.8.2')
  assert.ok(v82.sections.some((section) => section.kind === 'fix' && section.layout === 'cards'))
  assert.ok(v82.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v81 = getBuiltInRelease('v0.8.1')
  assert.equal(v81.version, '0.8.1')
  assert.equal(v81.fromVersion, '0.8.0')
  assert.equal(v81.toVersion, '0.8.1')
  assert.ok(v81.sections.some((section) => section.kind === 'fix' && section.layout === 'cards'))
  assert.ok(v81.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v80 = getBuiltInRelease('v0.8.0')
  assert.equal(v80.version, '0.8.0')
  assert.equal(v80.fromVersion, '0.7.0')
  assert.equal(v80.toVersion, '0.8.0')
  assert.ok(v80.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))
  assert.ok(v80.sections.some((section) => section.kind === 'fix' && section.layout === 'cards'))
  assert.ok(v80.sections.some((section) => section.kind === 'notice' && section.layout === 'list'))

  const v70 = getBuiltInRelease('v0.7.0')
  assert.equal(v70.version, '0.7.0')
  assert.equal(v70.fromVersion, '0.6.2')
  assert.equal(v70.toVersion, '0.7.0')

  const v62 = getBuiltInRelease('v0.6.2')
  assert.equal(v62.version, '0.6.2')
  assert.equal(v62.fromVersion, '0.6.1')
  assert.equal(v62.toVersion, '0.6.2')

  const v61 = getBuiltInRelease('v0.6.1')
  assert.equal(v61.version, '0.6.1')
  assert.equal(v61.fromVersion, '0.6.0')
  assert.equal(v61.toVersion, '0.6.1')

  const v6 = getBuiltInRelease('v0.6.0')
  assert.equal(v6.version, '0.6.0')
  assert.equal(v6.fromVersion, '0.5.0')
  assert.equal(v6.toVersion, '0.6.0')
  assert.ok(v6.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))

  const v5 = getBuiltInRelease('v0.5.0')
  assert.equal(v5.version, '0.5.0')
  assert.equal(v5.fromVersion, '0.4.0')
  assert.equal(v5.toVersion, '0.5.0')
  assert.ok(v5.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))

  const v4 = getBuiltInRelease('v0.4.0')
  assert.equal(v4.version, '0.4.0')
  assert.equal(v4.fromVersion, '0.3.0')
  assert.equal(v4.toVersion, '0.4.0')
  assert.ok(v4.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))

  const v3 = getBuiltInRelease('v0.3.0')
  assert.equal(v3.version, '0.3.0')
  assert.equal(v3.fromVersion, '0.2.0')
  assert.equal(v3.toVersion, '0.3.0')
  assert.ok(v3.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))

  const v2 = getBuiltInRelease('v0.2.0')
  assert.equal(v2.version, '0.2.0')
  assert.equal(v2.fromVersion, '0.1.0')
  assert.equal(v2.toVersion, '0.2.0')
  assert.ok(v2.sections.some((section) => section.kind === 'feature' && section.layout === 'cards'))

  const v1 = getBuiltInRelease('0.1.0')
  assert.equal(v1.fromVersion, '')
  assert.equal(v1.toVersion, '0.1.0')

  const unknown = getBuiltInRelease('0.9.0', '0.8.9')
  assert.equal(unknown.version, '0.9.0')
  assert.equal(unknown.fromVersion, '0.8.9')
  assert.equal(unknown.toVersion, '0.9.0')
  assert.equal(unknown.sections.length, 0)
  assert.ok(unknown.summary[0].includes('GitHub'))
})

test('parseReleaseMarkdown 正确解析摘要、分组类型、标题卡片、纯列表回退与空文本回退', () => {
  const md = [
    '本次更新带来全新主题与更顺手的窗口操作。',
    '',
    '支持一键查看版本变更。',
    '',
    '### 升级注意事项',
    '- **配置保留**：升级后草稿和偏好都会原样保留。',
    '- 未签名安装包若弹出 SmartScreen，请点击仍要运行。',
    '',
    '### 新功能',
    '- **纸墨主题**：支持五套内置主题和自定义三色调色盘。',
    '- **Reading Mode**: Press `Ctrl+E` to switch into Markdown view.',
    '* 窗口置顶：右上角新增置顶按钮。',
    '',
    '### 修复与优化',
    '- 修复高 DPI 下标题栏按钮偶发模糊的问题。',
    '- 优化超大文件打开速度。',
  ].join('\n')

  const parsed = parseReleaseMarkdown({
    version: 'v0.3.0',
    previousVersion: 'v0.2.0',
    publishedAt: '2026-12-30T08:30:00Z',
    markdown: md,
    releaseUrl: 'https://github.com/git-yafaya/foolscap/releases/tag/v0.3.0',
  })

  assert.equal(parsed.version, '0.3.0')
  assert.equal(parsed.fromVersion, '0.2.0')
  assert.equal(parsed.toVersion, '0.3.0')
  assert.equal(parsed.date, '2026-12-30')
  assert.deepEqual(parsed.summary, ['本次更新带来全新主题与更顺手的窗口操作。', '支持一键查看版本变更。'])
  assert.equal(parsed.sections.length, 3)

  // 分组 1：升级提示 -> notice + list
  assert.equal(parsed.sections[0].kind, 'notice')
  assert.equal(parsed.sections[0].layout, 'list')
  assert.deepEqual(parsed.sections[0].items, [
    { title: '配置保留', body: '升级后草稿和偏好都会原样保留。' },
    { title: '', body: '未签名安装包若弹出 SmartScreen，请点击仍要运行。' },
  ])

  // 分组 2：新功能 -> feature + cards，支持粗体中英冒号与普通 * 标题：正文
  assert.equal(parsed.sections[1].kind, 'feature')
  assert.equal(parsed.sections[1].layout, 'cards')
  assert.deepEqual(parsed.sections[1].items, [
    { title: '纸墨主题', body: '支持五套内置主题和自定义三色调色盘。' },
    { title: 'Reading Mode', body: 'Press `Ctrl+E` to switch into Markdown view.' },
    { title: '窗口置顶', body: '右上角新增置顶按钮。' },
  ])

  // 分组 3：修复与优化 -> fix，且全部条目无标题时自动回退为 list
  assert.equal(parsed.sections[2].kind, 'fix')
  assert.equal(parsed.sections[2].layout, 'list')
  assert.equal(parsed.sections[2].items.length, 2)
  assert.equal(parsed.sections[2].items[0].title, '')

  // 兼容 NOTICE.md 风格（带版本标题与正文段落）及中文粗体内冒号、英文分组名、多行续行
  const noticeStyle = parseReleaseMarkdown({
    version: '0.2.0',
    markdown: [
      '## v0.2.0（2026-12-29）',
      '',
      '### Breaking Changes',
      '- **配置目录：**保留在 `%AppData%\\Foolscap`',
      '  并兼容旧版设置。',
      '',
      '### Bug Fixes',
      '- **Encoding**: Fixed GBK roundtrip.',
      '',
      '### 升级说明',
      '',
      '先关闭稿纸再安装。',
      '',
      '*注：安装包未签名。*',
    ].join('\n'),
  })
  assert.equal(noticeStyle.date, '2026-12-29')
  assert.equal(noticeStyle.sections.length, 3)
  assert.equal(noticeStyle.sections[0].kind, 'notice')
  assert.equal(noticeStyle.sections[0].layout, 'list')
  assert.deepEqual(noticeStyle.sections[0].items[0], {
    title: '配置目录',
    body: '保留在 `%AppData%\\Foolscap` 并兼容旧版设置。',
  })
  assert.equal(noticeStyle.sections[1].kind, 'fix')
  assert.equal(noticeStyle.sections[1].layout, 'cards')
  assert.deepEqual(noticeStyle.sections[1].items[0], {
    title: 'Encoding',
    body: 'Fixed GBK roundtrip.',
  })
  assert.equal(noticeStyle.sections[2].kind, 'notice')
  assert.equal(noticeStyle.sections[2].items[1].body, '注：安装包未签名。')

  // 空 markdown：已知版本回退到内置说明，未知版本回退到干净提示
  const emptyKnown = parseReleaseMarkdown({ version: '0.2.0', previousVersion: '0.1.0', markdown: '   ' })
  assert.equal(emptyKnown.version, '0.2.0')
  assert.ok(emptyKnown.sections.length >= 2)

  const emptyUnknown = parseReleaseMarkdown({
    version: '9.9.0',
    previousVersion: '0.4.0',
    markdown: '',
    releaseUrl: 'https://github.com/git-yafaya/foolscap/releases/tag/v9.9.0',
  })
  assert.equal(emptyUnknown.version, '9.9.0')
  assert.equal(emptyUnknown.sections.length, 0)
  assert.ok(emptyUnknown.summary[0].includes('GitHub'))
})

test('tokenizeInlineCode 正确切分行内代码并保留不配对反引号', () => {
  assert.deepEqual(tokenizeInlineCode('按 `Ctrl+E` 或 `F11` 切换'), [
    { type: 'text', value: '按 ' },
    { type: 'code', value: 'Ctrl+E' },
    { type: 'text', value: ' 或 ' },
    { type: 'code', value: 'F11' },
    { type: 'text', value: ' 切换' },
  ])
  assert.deepEqual(tokenizeInlineCode('未闭合 `code'), [{ type: 'text', value: '未闭合 `code' }])
  assert.deepEqual(tokenizeInlineCode('空 `` 保持原样'), [{ type: 'text', value: '空 `` 保持原样' }])
})

test('openReleaseNotesDialog 渲染完整结构、防 XSS 注入、触发外链并正确返回操作结果', async () => {
  await withMockDom(async (doc) => {
    const openedLinks = []
    const release = {
      version: '0.2.0',
      fromVersion: '0.1.0',
      date: '2026-12-29',
      releaseUrl: 'https://github.com/git-yafaya/foolscap/releases/tag/v0.2.0',
      summary: ['使用 `Ctrl+E` 切换阅读，且不执行 <script>alert(1)</script>。'],
      sections: [
        {
          kind: 'notice',
          label: '升级提示',
          layout: 'list',
          items: [{ title: '保留草稿', body: '已自动保存至 `%AppData%\\Foolscap`。' }],
        },
        {
          kind: 'feature',
          label: '新功能',
          layout: 'cards',
          items: [
            { title: '纸墨主题', body: '按 `Ctrl+E` 体验 <img src=x onerror=alert(1)> 安全渲染。' },
            { title: '自动更新', body: '支持应用内检查更新。' },
          ],
        },
      ],
    }

    const promise = openReleaseNotesDialog({
      release,
      fromLabel: '当前版本',
      toLabel: '新版本',
      openLink: (url) => openedLinks.push(url),
      actions: [
        { id: 'skip', label: '跳过此版' },
        { id: 'cancel', label: '稍后' },
        { id: 'update', label: '立即更新', kind: 'primary' },
      ],
    })

    const dialog = doc.querySelector('dialog.release-dialog')
    assert.ok(dialog, '应挂载 dialog.release-dialog')
    assert.equal(dialog.open, true)
    assert.equal(dialog.getAttribute('closedby'), 'any')
    assert.equal(dialog.getAttribute('aria-labelledby'), 'release-dialog-title')
    assert.equal(dialog.getAttribute('role'), null)
    assert.equal(dialog.getAttribute('aria-modal'), null)

    // 顶栏图标、标题与发布日期
    assert.ok(dialog.querySelector('svg.release-emblem-svg'))
    assert.equal(dialog.querySelector('h2').textContent, '稿纸 0.2.0 的更新内容')
    assert.equal(dialog.querySelector('p.release-date').textContent, '2026-12-29 发布')

    // 版本过渡卡片
    const verCards = dialog.querySelectorAll('div.release-ver-card')
    assert.equal(verCards.length, 2)
    assert.equal(verCards[0].querySelector('span.release-ver-label').textContent, '当前版本')
    assert.equal(verCards[0].querySelector('strong.release-ver-num').textContent, '0.1.0')
    assert.equal(verCards[1].className.includes('is-target'), true)
    assert.equal(verCards[1].querySelector('span.release-ver-label').textContent, '新版本')
    assert.equal(verCards[1].querySelector('strong.release-ver-num').textContent, '0.2.0')

    // 分组胶囊计数、列表与双列卡片
    const pills = dialog.querySelectorAll('span.release-pill')
    assert.equal(pills.length, 2)
    assert.equal(pills[0].getAttribute('data-kind'), 'notice')
    assert.equal(pills[0].textContent, '升级提示 1')
    assert.equal(pills[1].getAttribute('data-kind'), 'feature')
    assert.equal(pills[1].textContent, '新功能 2')
    assert.equal(dialog.querySelectorAll('ul.release-list').length, 1)
    assert.equal(dialog.querySelectorAll('article.release-card').length, 2)

    // 行内 code 正确生成，且绝不把原始 HTML 解析为 script/img 元素
    const codes = dialog.querySelectorAll('code').map((node) => node.textContent)
    assert.deepEqual(codes, ['Ctrl+E', '%AppData%\\Foolscap', 'Ctrl+E'])
    assert.equal(dialog.querySelectorAll('script').length, 0)
    assert.equal(dialog.querySelectorAll('img').length, 0)
    assert.ok(dialog.querySelector('div.release-summary').textContent.includes('<script>alert(1)</script>'))

    // 重复调用不会创建第二个对话框
    const dupResult = await openReleaseNotesDialog({ release })
    assert.equal(dupResult, 'close')
    assert.equal(doc.querySelectorAll('dialog.release-dialog').length, 1)

    // 点击 GitHub 链接按钮触发 openLink
    const githubBtn = dialog.querySelector('button.release-github-link')
    assert.ok(githubBtn)
    githubBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(openedLinks, ['https://github.com/git-yafaya/foolscap/releases/tag/v0.2.0'])

    // 点击主按钮“立即更新”关闭并解析 Promise
    const updateBtn = dialog.querySelectorAll('button.primary')[0]
    assert.equal(updateBtn.textContent, '立即更新')
    assert.equal(updateBtn.autofocus, true)
    updateBtn.click()

    const choice = await promise
    assert.equal(choice, 'update')
    assert.equal(dialog.returnValue, '')
    assert.equal(doc.querySelector('dialog.release-dialog'), null)
  })
})

test('openReleaseNotesDialog 处理 Esc 关闭、无过渡版本与不安全外链过滤', async () => {
  await withMockDom(async (doc) => {
    // 1. 默认关闭动作下，按 Esc（returnValue 为空）返回 'close'，且隐藏过渡区与非法协议外链
    const p1 = openReleaseNotesDialog({
      release: {
        version: '0.1.0',
        fromVersion: '',
        date: '',
        releaseUrl: 'javascript:alert(1)',
        summary: ['首个版本。'],
        sections: [],
      },
      openLink: () => assert.fail('不应触发非法链接'),
    })
    const d1 = doc.querySelector('dialog.release-dialog')
    assert.equal(d1.querySelector('p.release-date'), null)
    assert.equal(d1.querySelector('div.release-versions'), null)
    assert.equal(d1.querySelector('button.release-github-link'), null)

    d1.close('')
    assert.equal(await p1, 'close')
    assert.equal(doc.querySelector('dialog.release-dialog'), null)

    // 2. 包含 cancel 动作时：框内按下拖到框外抬起不关闭；框外按下且框外抬起才返回 'cancel'
    const p2 = openReleaseNotesDialog({
      release: { ...getBuiltInRelease('0.2.0'), fromVersion: '0.2.0' },
      actions: [
        { id: 'cancel', label: '稍后' },
        { id: 'update', label: '立即更新', kind: 'primary' },
      ],
    })
    const d2 = doc.querySelector('dialog.release-dialog')
    // fromVersion 与 version 相同时不显示版本过渡区
    assert.equal(d2.querySelector('div.release-versions'), null)
    d2.dispatchEvent({ type: 'pointerdown', clientX: 200, clientY: 200 })
    d2.dispatchEvent({ type: 'pointerup', clientX: 10, clientY: 10 })
    assert.equal(d2.open, true)
    d2.dispatchEvent({ type: 'pointerdown', clientX: 10, clientY: 10 })
    d2.dispatchEvent({ type: 'pointerup', clientX: 10, clientY: 10 })
    assert.equal(await p2, 'cancel')
    assert.equal(doc.querySelector('dialog.release-dialog'), null)
  })
})
