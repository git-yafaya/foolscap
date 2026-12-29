import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDocument } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { createWorkspace } from '../src/core/workspace.js'
import { createContent } from '../src/views/content.js'
import {
  MAX_READER_HIGHLIGHT_LENGTH, isRelativeImageSrc, renderCodeDocument, renderDocument, renderPlainText,
  resolveMarkdownImages, scrollToHeading, slugOf, toHtml,
} from '../src/views/markdown.js'

test('支持任务清单和表格，不显示开头的 YAML（兼容 LF 与 Windows CRLF）', () => {
  const html = toHtml('---\ntitle: 甲\n---\n- [x] 订票\n\n| 名 |\n| - |\n| 乙 |\n')
  assert.match(html, /checkbox/)
  assert.match(html, /<td>乙<\/td>/)
  assert.doesNotMatch(html, /title/)

  const crlfHtml = toHtml('---\r\ntitle: 窗口\r\nauthor: 稿纸\r\n---\r\n# 正文标题\r\n')
  assert.match(crlfHtml, /<h1>正文标题<\/h1>/)
  assert.doesNotMatch(crlfHtml, /author/)
  assert.doesNotMatch(crlfHtml, /<hr/)
})

test('代码块内容和语言名都会转义', () => {
  const html = toHtml('```js"onx=1\n<b>&\n```\n')
  assert.match(html, /data-language="js&quot;onx=1"/)
  assert.match(html, /&lt;b&gt;&amp;/)
})

test('标题锚点与 scrollToHeading：支持空 # 回顶、非法 % 容错与重复标题 -1/-2 后缀', () => {
  assert.equal(slugOf('快速 开始：Setup!'), '快速-开始setup')

  const scrolled = []
  const makeHeading = (textContent) => ({ textContent, scrollIntoView: () => scrolled.push(textContent) })
  const h1 = makeHeading('当前进度')
  const dup0 = makeHeading('备注')
  const dup1 = makeHeading('备注')
  const dup2 = makeHeading('备注')
  const pct = makeHeading('100%-done')
  const container = {
    scrollTop: 240,
    querySelectorAll: () => [h1, dup0, dup1, dup2, pct],
  }

  // 空 # 回到顶部
  assert.equal(scrollToHeading(container, '#'), true)
  assert.equal(container.scrollTop, 0)

  // UTF-8 百分比编码标题匹配
  assert.equal(scrollToHeading(container, `#${encodeURIComponent('当前进度')}`), true)
  assert.deepEqual(scrolled, ['当前进度'])

  // 重复标题按 GitHub 规则匹配原名、-1、-2
  const seenNodes = []
  const tracked = [makeHeading('备注'), makeHeading('备注'), makeHeading('备注')]
  tracked.forEach((node, idx) => { node.scrollIntoView = () => seenNodes.push(idx) })
  const dupContainer = { scrollTop: 0, querySelectorAll: () => tracked }
  assert.equal(scrollToHeading(dupContainer, '#备注'), true)
  assert.equal(scrollToHeading(dupContainer, '#备注-1'), true)
  assert.equal(scrollToHeading(dupContainer, '#备注-2'), true)
  assert.equal(scrollToHeading(dupContainer, '#备注-3'), false)
  assert.deepEqual(seenNodes, [0, 1, 2])

  // 含非法百分比转义的锚点不抛 URIError，正常编码的同标题可匹配
  assert.doesNotThrow(() => scrollToHeading(container, '#100%-done'))
  assert.equal(scrollToHeading(container, '#100%-done'), false)
  assert.equal(scrollToHeading(container, '#100-done'), true)
})

test('阅读模式链接点击：右键不拦截、本地相对与 file:// 链接自动切到阅读并跳锚点、异常清晰提示', async () => {
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const prevErr = console.error

  const toasts = []
  const makeNode = (tag) => {
    const attrs = new Map()
    const node = {
      tagName: tag.toUpperCase(),
      hidden: false,
      inert: false,
      scrollTop: 100,
      scrollHeight: 600,
      clientHeight: 300,
      textContent: '',
      children: [],
      dataset: {},
      style: { setProperty() {} },
      classList: { toggle() {} },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = [...items] },
      remove() {},
      focus() {},
      querySelectorAll: () => [],
    }
    return node
  }

  const reader = makeNode('article')
  const editorEl = makeNode('div')
  const modeEl = makeNode('div')
  const mockDoc = {
    body: {
      append(node) {
        if (node.className === 'toast') toasts.push(node.textContent)
      },
    },
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => ({ reader, editor: editorEl, mode: modeEl }[id] ?? null),
    querySelector: () => null,
  }

  globalThis.document = mockDoc
  globalThis.requestAnimationFrame = () => {}
  console.error = () => {}

  try {
    const workspace = createWorkspace()
    const readmeDoc = openDocument({
      name: 'README.md',
      path: 'D:\\repo\\README.md',
      bytes: encode('# 首页\n[English](README_en.md#节二)\n', 'utf-8', '\n'),
    }).doc
    workspace.add(readmeDoc)
    workspace.activate(readmeDoc)

    const openedExternal = []
    const resolvedCalls = []
    const openedPaths = []
    createContent({
      workspace,
      editor: { focus() {}, scrollProgress: () => 0 },
      copy: async () => true,
      openLink: async (url) => openedExternal.push(url),
      resolveLocalLink: async (docPath, href) => {
        resolvedCalls.push({ docPath, href })
        if (href === 'README_en.md') return 'D:\\repo\\README_en.md'
        if (href === 'LICENSE') return 'D:\\repo\\LICENSE'
        if (href === 'file:///D:/repo/LICENSE') return 'D:\\repo\\LICENSE'
        return null
      },
      openLocalFile: async (targetPath) => {
        openedPaths.push(targetPath)
        const name = targetPath.split('\\').at(-1)
        const doc = openDocument({
          name,
          path: targetPath,
          bytes: encode(name.endsWith('.md') ? '# 英文\n## 节二\n内容\n' : 'MIT License\n', 'utf-8', '\n'),
        }).doc
        workspace.add(doc)
        workspace.activate(doc)
      },
      shortcut: 'Ctrl+E',
    })

    const clickLink = async (href, { type = 'click', button = 0 } = {}) => {
      let prevented = false
      const event = {
        type,
        button,
        target: { closest: (sel) => (sel === 'a' ? { getAttribute: (k) => (k === 'href' ? href : null) } : null) },
        preventDefault: () => { prevented = true },
      }
      await (type === 'auxclick' ? reader.onauxclick(event) : reader.onclick(event))
      return prevented
    }

    // 右键 auxclick (button=2) 绝不拦截也不触发打开
    assert.equal(await clickLink('https://example.com', { type: 'auxclick', button: 2 }), false)
    assert.deepEqual(openedExternal, [])

    // 中键 auxclick (button=1) 正常打开外链
    assert.equal(await clickLink('https://example.com', { type: 'auxclick', button: 1 }), true)
    assert.deepEqual(openedExternal, ['https://example.com'])

    // 非安全伪协议被拦截提示
    assert.equal(await clickLink('ftp://example.com/file.txt'), true)
    assert.equal(toasts.at(-1), '出于安全考虑，只支持打开网页、邮件或本地文档链接。')

    // 点击相对 Markdown 链接（带 #锚点）：调用解析并打开，自动进入阅读模式
    assert.equal(await clickLink('README_en.md#节二'), true)
    assert.deepEqual(resolvedCalls.at(-1), { docPath: 'D:\\repo\\README.md', href: 'README_en.md' })
    assert.equal(openedPaths.at(-1), 'D:\\repo\\README_en.md')
    assert.equal(workspace.active.name, 'README_en.md')
    assert.equal(workspace.active.reading, true)

    // 点击非 Markdown 文本链接：同样顺滑保持在阅读模式（纯文本居中阅读）
    assert.equal(await clickLink('LICENSE'), true)
    assert.equal(workspace.active.name, 'LICENSE')
    assert.equal(workspace.active.reading, true)
    assert.equal(reader.dataset.mode, 'plain')
    assert.equal(reader.children[0]?.className, 'reader-plain')
    assert.equal(reader.children[0]?.textContent, 'MIT License\n')

    // 阅读模式下切换语言（纯文本 -> Python）实时重渲为代码只读高亮视图，且保持阅读模式
    workspace.update(workspace.active, { language: 'Python', languagePinned: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(workspace.active.reading, true)
    assert.equal(reader.dataset.mode, 'code')
    assert.equal(reader.children[0]?.className, 'code-block reader-code')

    // 未保存空白草稿中点击相对链接给出保存提示，但 file:// 绝对链接可放行解析
    workspace.addBlank()
    assert.equal(await clickLink('README_en.md'), true)
    assert.equal(toasts.at(-1), '请先保存当前文档，再打开相对路径链接。')
    assert.equal(await clickLink('file:///D:/repo/LICENSE'), true)
    assert.deepEqual(resolvedCalls.at(-1), { docPath: '', href: 'file:///D:/repo/LICENSE' })

    // 阅读模式直接勾选任务清单：回写原文并保持滚动位置不变
    const taskDoc = openDocument({
      name: 'todo.md',
      path: 'D:\\repo\\todo.md',
      bytes: encode('```md\n- [ ] 代码块里的假任务\n```\n\n- [ ] 第一项\n- [x] 第二项\n', 'utf-8', '\n'),
    }).doc
    workspace.add(taskDoc)
    workspace.activate(taskDoc)
    workspace.update(taskDoc, { reading: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    reader.scrollTop = 180
    const checkbox = {
      checked: true,
      dataset: { taskIndex: '0' },
      closest: (sel) => (sel === 'input[type="checkbox"][data-task-index]' ? checkbox : null),
    }
    await reader.onchange({ target: checkbox })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(taskDoc.content.toString(), '```md\n- [ ] 代码块里的假任务\n```\n\n- [x] 第一项\n- [x] 第二项\n')
    assert.equal(reader.scrollTop, 180)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
    console.error = prevErr
  }
})

test('识别相对路径图片并排除网络、伪协议、锚点和盘符绝对路径', () => {
  for (const rel of ['./a.png', '../img/图 1.webp', 'assets/diagram.svg', 'pic.jpg?v=1']) {
    assert.equal(isRelativeImageSrc(rel), true, rel)
  }
  for (const nonRel of ['', '   ', 'https://example.com/a.png', 'http://a/b.png', '//cdn.example.com/a.png', 'data:image/png;base64,AA==', 'javascript:alert(1)', 'file:///C:/a.png', 'C:\\a.png', '#top']) {
    assert.equal(isRelativeImageSrc(nonRel), false, nonRel)
  }
})

test('异步替换阅读页中的相对路径图片，失败或脱离文档时不报错也不篡改外链', async () => {
  const makeImg = (src, isConnected = true) => ({
    src,
    isConnected,
    getAttribute: (attr) => (attr === 'src' ? src : null),
  })
  const localOk = makeImg('./assets/pic.png')
  const localMissing = makeImg('missing.png')
  const detached = makeImg('old.png', false)
  const remote = makeImg('https://example.com/logo.png')
  const dangerous = makeImg('javascript:alert(1)')
  const container = {
    querySelectorAll: () => [localOk, localMissing, detached, remote, dangerous],
  }

  const requested = []
  resolveMarkdownImages(container, async (src) => {
    requested.push(src)
    if (src === './assets/pic.png') return 'data:image/png;base64,iVBORw0KGgo='
    if (src === 'old.png') return 'data:image/png;base64,OLD='
    throw new Error('读取失败')
  })

  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(requested, ['./assets/pic.png', 'missing.png', 'old.png'])
  assert.equal(localOk.src, 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(localMissing.src, 'missing.png')
  assert.equal(detached.src, 'old.png')
  assert.equal(remote.src, 'https://example.com/logo.png')
  assert.equal(dangerous.src, 'javascript:alert(1)')
})

test('通用阅读模式渲染：纯文本防 XSS、代码高亮含复制按钮、超过 2 MB 跳过高亮', async () => {
  const prevDoc = globalThis.document
  const makeNode = (tag) => {
    const attrs = new Map()
    return {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      innerHTML: '',
      children: [],
      dataset: {},
      isConnected: true,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = [...items] },
    }
  }
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('#fragment'),
  }

  try {
    // 1. 纯文本阅读：原样写入 textContent（不执行 HTML），空文本显示温和空态
    const plainBox = makeNode('article')
    renderPlainText(plainBox, '<script>alert(1)</script>\n第二行')
    assert.equal(plainBox.children[0].className, 'reader-plain')
    assert.equal(plainBox.children[0].textContent, '<script>alert(1)</script>\n第二行')
    assert.equal(plainBox.children[0].innerHTML, '')

    renderPlainText(plainBox, '')
    assert.equal(plainBox.children[0].className, 'reader-empty')
    assert.equal(plainBox.children[0].textContent, '空白文档')

    // 2. 代码文档阅读：生成 reader-code + 复制按钮，并异步加载语言完成高亮上色
    const codeBox = makeNode('article')
    const pyDoc = openDocument({ name: 'sort.py', path: 'C:\\sort.py', bytes: encode('def add(a, b):\n    return a + b\n', 'utf-8', '\n') }).doc
    renderDocument(codeBox, pyDoc, async () => true)
    assert.equal(codeBox.dataset.mode, 'code')
    const block = codeBox.children[0]
    assert.equal(block.className, 'code-block reader-code')
    assert.equal(block.children.length, 2, '非空代码阅读视图应包含 pre 与复制按钮')
    const codeEl = block.children[0].children[0]
    assert.equal(codeEl.dataset.language, 'Python')
    await new Promise((resolve) => setTimeout(resolve, 60))
    const fragment = codeEl.children[0]
    assert.ok(fragment && fragment.children.length > 0, 'Python 代码阅读视图应异步生成语法高亮 span')

    // 3. 超过 2 MB 的代码文档：跳过语法高亮直接展示纯文本 pre/code，保证大文件瞬开
    const hugeBox = makeNode('article')
    const hugeSource = 'x = 1\n'.repeat(Math.ceil((MAX_READER_HIGHLIGHT_LENGTH + 12) / 6))
    renderCodeDocument(hugeBox, hugeSource, 'Python', async () => true)
    await new Promise((resolve) => setTimeout(resolve, 40))
    const hugeCodeEl = hugeBox.children[0].children[0].children[0]
    assert.equal(hugeCodeEl.children.length, 0, '超过 2 MB 时不得运行语法高亮替换子节点')
    assert.equal(hugeCodeEl.textContent.length, hugeSource.length)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})
