import assert from 'node:assert/strict'
import { test } from 'node:test'
import DOMPurify from 'dompurify'
import { openDocument } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { createWorkspace } from '../src/core/workspace.js'
import { createContent } from '../src/views/content.js'
import {
  LARGE_READER_THRESHOLD,
  MAX_READER_HIGHLIGHT_LENGTH,
  READER_PAGE_CHARS,
  findHeadingInMarkdown,
  getReaderPageRange,
  isRelativeImageSrc,
  renderCodeDocument,
  renderDocument,
  renderMarkdown,
  renderPlainText,
  resolveMarkdownImages,
  scrollToHeading,
  slugOf,
  toHtml,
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

test('#42 以分隔线 --- 开头的 Markdown 完整显示，真正 YAML 仍隐藏，且大文档第 2 页起不误剥离 ---', () => {
  // 1. 复现用例：分隔线开头 + 空行 + 正文 + 分隔线 + 第二节
  const hrStart = '---\n\n第一节正文\n\n---\n\n第二节\n'
  const hrHtml = toHtml(hrStart)
  assert.match(hrHtml, /<hr/)
  assert.match(hrHtml, /第一节正文/)
  assert.match(hrHtml, /第二节/)

  // 2. 无空行但内容不是 YAML key: value（普通正文、全角冒号、URL）也不剥离
  assert.match(toHtml('---\n普通句子正文\n---\n后文\n'), /普通句子正文/)
  assert.match(toHtml('---\n注意：全角冒号不是 YAML\n---\n后文\n'), /全角冒号不是 YAML/)
  assert.match(toHtml('---\nhttps://example.com\n---\n后文\n'), /example\.com/)

  // 3. 真正的 YAML frontmatter（单行键值、嵌套列表、注释、零缩进数组）仍然隐藏
  const realYaml = '---\n# 注释\ntitle: 稿纸\ntags:\n- 写作\n- 工具\nmeta:\n  lang: zh\n---\n# 正文\n'
  const yamlHtml = toHtml(realYaml)
  assert.match(yamlHtml, /<h1>正文<\/h1>/)
  assert.doesNotMatch(yamlHtml, /meta/)
  assert.doesNotMatch(yamlHtml, /写作/)

  // 4. 分页第 2 页起即使开头恰好是 ---\ntitle: x\n--- 也绝不按 YAML 剥离
  const page2Html = toHtml('---\ntitle: 非首页\n---\n后续内容\n', { stripFrontmatter: false })
  assert.match(page2Html, /title: 非首页/)
  assert.match(page2Html, /后续内容/)
})

test('#43 大文档分页阅读：分页避开围栏代码块、超长代码块跨页补齐标记，且跨页 #章节 链接精准翻页并提示缺失标题', async () => {
  // 1. 围栏代码块横跨 120 KB 分页线：分页边界自动前移至代码块起点，避免代码与后续标题错乱
  const lead = '第一页普通段落内容。'.repeat(11_990) + '\n\n' // ~119,902 chars
  const fenceBlock = '```js\n' + 'const x = 1;\n'.repeat(200) + '```\n\n# 后面的标题\n\n'
  const tail = '收尾正文内容。'.repeat(30_000) + '\n\n# 附录\n\n附录正文\n'
  const fullMd = lead + fenceBlock + tail
  assert.ok(fullMd.length > LARGE_READER_THRESHOLD)

  const doc = openDocument({ name: 'book.md', path: 'D:\\book.md', bytes: encode(fullMd, 'utf-8', '\n') }).doc
  const p0 = getReaderPageRange(doc.content, 0, { markdown: true })
  const p1 = getReaderPageRange(doc.content, 1, { markdown: true })
  assert.equal(p0.to, p1.from, '相邻页必须严丝合缝')
  const fenceStart = fullMd.indexOf('```js\n')
  assert.equal(p0.to, fenceStart, '分页边界落在代码块内时应前移到代码块开头')
  assert.equal(p0.closeFenceSuffix, '')
  assert.equal(p1.openFencePrefix, '')

  const page1Html = toHtml(doc.content.sliceString(p1.from, p1.to), { stripFrontmatter: false })
  assert.match(page1Html, /<code data-language="js">/)
  assert.match(page1Html, /<h1>后面的标题<\/h1>/)

  // 2. 单个代码块超过一整页（> 120 KB）无法避开时，第 2 页渲染自动补上开围栏且其后标题正常渲染为 <h1>
  const hugeFencePrefix = '# 开篇\n\n```python\n'
  const hugeFenceBody = 'print("hello world")\n'.repeat(7000) // ~147 KB
  const hugeFenceTail = '```\n\n# 跨页后的正常标题\n\n' + '续写段落。\n'.repeat(30_000)
  const hugeFenceDoc = openDocument({
    name: 'huge-code.md',
    path: 'D:\\huge-code.md',
    bytes: encode(hugeFencePrefix + hugeFenceBody + hugeFenceTail, 'utf-8', '\n'),
  }).doc
  const hp0 = getReaderPageRange(hugeFenceDoc.content, 0, { markdown: true })
  const hp1 = getReaderPageRange(hugeFenceDoc.content, 1, { markdown: true })
  assert.equal(hp0.to, hp1.from)
  assert.equal(hp0.closeFenceSuffix, '\n```')
  assert.equal(hp1.openFencePrefix, '```python\n')
  const hp1Rendered = toHtml(
    `${hp1.openFencePrefix}${hugeFenceDoc.content.sliceString(hp1.from, hp1.to)}${hp1.closeFenceSuffix}`,
    { stripFrontmatter: false },
  )
  assert.match(hp1Rendered, /<code data-language="python">/)
  assert.match(hp1Rendered, /<h1>跨页后的正常标题<\/h1>/)

  // 3. findHeadingInMarkdown 跨页扫描标题：忽略代码块中的假标题，支持重复标题 -1/-2 跨页映射局部 slug
  const tocMd =
    '[去附录](#附录)\n\n# 备注\n\n```md\n# 附录\n# 备注\n```\n\n' +
    '填充段落内容。'.repeat(25_000) +
    '\n\n## **备注**\n\n' +
    '第二部分内容。'.repeat(25_000) +
    '\n\n# 附录\n\n末尾\n'
  const tocDoc = openDocument({ name: 'toc.md', path: 'D:\\toc.md', bytes: encode(tocMd, 'utf-8', '\n') }).doc
  const hitAppendix = findHeadingInMarkdown(tocDoc.content, '#附录')
  assert.ok(hitAppendix && hitAppendix.page > 0, '应定位到后方分页中的真实 #附录 而非代码块里的假标题')
  assert.equal(hitAppendix.pageLocalSlug, '附录')

  const hitDup = findHeadingInMarkdown(tocDoc.content, '#备注-1')
  assert.ok(hitDup && hitDup.page > 0, '重复标题 #备注-1 应命中跨页的 ## **备注**')
  assert.equal(hitDup.pageLocalSlug, '备注', '目标页内仅出现一次，局部锚点应为 #备注')
  assert.equal(findHeadingInMarkdown(tocDoc.content, '#不存在的标题'), null)

  // 4. 在 content 视图中点击跨页 #附录 链接自动翻页并滚动，点击缺失锚点给出中文提示
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const prevSanitize = DOMPurify.sanitize
  const toasts = []
  const scrolledHeadings = []
  let renderedPageHtml = ''
  DOMPurify.sanitize = (html) => {
    renderedPageHtml = String(html)
    return { tagName: '#fragment', children: [] }
  }
  const makeNode = (tag) => {
    const attrs = new Map()
    return {
      tagName: tag.toUpperCase(),
      hidden: false,
      inert: false,
      scrollTop: 0,
      scrollHeight: 800,
      clientHeight: 400,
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
      querySelectorAll(sel) {
        if (sel === 'h1, h2, h3, h4, h5, h6') {
          return [...renderedPageHtml.matchAll(/<h[1-6]>([\s\S]*?)<\/h[1-6]>/g)].map((m) => ({
            textContent: m[1].replace(/<[^>]+>/g, '').trim(),
            scrollIntoView: () => scrolledHeadings.push(m[1].replace(/<[^>]+>/g, '').trim()),
          }))
        }
        return []
      },
      querySelector: () => null,
    }
  }
  const reader = makeNode('article')
  const editorEl = makeNode('div')
  const modeEl = makeNode('div')
  globalThis.document = {
    body: { append(node) { if (node.className === 'toast') toasts.push(node.textContent) } },
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => ({ reader, editor: editorEl, mode: modeEl }[id] ?? null),
    querySelector: () => null,
  }
  globalThis.requestAnimationFrame = () => {}

  let contentView
  try {
    const ws = createWorkspace()
    ws.add(tocDoc)
    ws.activate(tocDoc)
    contentView = createContent({
      workspace: ws,
      editor: { focus() {}, scrollProgress: () => 0 },
      copy: async () => true,
      shortcut: 'Ctrl+E',
    })
    ws.update(tocDoc, { reading: true })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(contentView.getViewState(tocDoc).readerPage, 0)

    const clickAnchor = async (href) => {
      await reader.onclick({
        type: 'click',
        button: 0,
        target: { closest: (sel) => (sel === 'a' ? { getAttribute: (k) => (k === 'href' ? href : null) } : null) },
        preventDefault() {},
      })
    }

    await clickAnchor('#附录')
    assert.equal(contentView.getViewState(tocDoc).readerPage, hitAppendix.page)
    assert.ok(scrolledHeadings.includes('附录'))

    await clickAnchor('#备注-1')
    assert.equal(contentView.getViewState(tocDoc).readerPage, hitDup.page)
    assert.ok(scrolledHeadings.includes('备注'))

    await clickAnchor('#没有这个章节')
    assert.match(toasts.at(-1), /未找到章节/)
  } finally {
    if (prevSanitize === undefined) delete DOMPurify.sanitize
    else DOMPurify.sanitize = prevSanitize
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
  }
})

test('#44 大文档打印“全部内容”等待代码上色与本地图片完成（单图失败不阻塞打印），等待期间提示“正在准备打印…”', async () => {
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame

  const makeNode = (tag) => {
    const attrs = new Map()
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      hidden: false,
      inert: false,
      scrollTop: 0,
      scrollHeight: 800,
      clientHeight: 400,
      isConnected: true,
      children: [],
      dataset: {},
      style: { setProperty() {} },
      classList: { toggle() {} },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      append(...items) {
        for (const item of items) {
          if (item && typeof item === 'object') item.parentElement = node
          this.children.push(item)
        }
      },
      replaceChildren(...items) {
        this.children = []
        this.append(...items)
      },
      replaceWith(next) {
        if (!this.parentElement) return
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) {
          next.parentElement = this.parentElement
          this.parentElement.children[idx] = next
        }
      },
      remove() {
        if (!this.parentElement) return
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) this.parentElement.children.splice(idx, 1)
      },
      focus() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    }
    return node
  }

  const bodyEl = makeNode('body')
  const reader = makeNode('article')
  const editorEl = makeNode('div')
  const modeEl = makeNode('div')
  const toasts = []
  const origBodyAppend = bodyEl.append.bind(bodyEl)
  bodyEl.append = (...items) => {
    for (const item of items) {
      if (item?.className === 'toast') toasts.push(item.textContent)
    }
    origBodyAppend(...items)
  }

  globalThis.document = {
    body: bodyEl,
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('#fragment'),
    getElementById: (id) => ({ reader, editor: editorEl, mode: modeEl }[id] ?? null),
    querySelector: (sel) => (sel === '.toast' ? bodyEl.children.find((c) => c.className === 'toast') ?? null : null),
  }
  globalThis.requestAnimationFrame = (cb) => { cb(); return 1 }

  try {
    // 1. 直接验证 resolveMarkdownImages 与 renderCodeDocument 返回的 Promise 等待全部异步任务（单图失败不拒）
    const okImg = { src: './ok.png', isConnected: true, getAttribute: () => './ok.png' }
    const badImg = { src: './bad.png', isConnected: true, getAttribute: () => './bad.png' }
    const imgBox = { querySelectorAll: () => [okImg, badImg] }
    await resolveMarkdownImages(imgBox, async (src) => {
      await new Promise((r) => setTimeout(r, 15))
      if (src === './bad.png') throw new Error('文件不存在')
      return 'data:image/png;base64,OK=='
    })
    assert.equal(okImg.src, 'data:image/png;base64,OK==')
    assert.equal(badImg.src, './bad.png')

    // 2. 验证大代码文档在 print() 选“全部内容”时，printPage() 调用瞬间已完成语法上色并清理“正在准备打印…”提示
    const bigPy = 'def calc(x):\n    return x + 1\n'.repeat(12_000) // ~348 KB > LARGE_READER_THRESHOLD
    const pyDoc = openDocument({ name: 'big.py', path: 'D:\\big.py', bytes: encode(bigPy, 'utf-8', '\n') }).doc
    const ws = createWorkspace()
    ws.add(pyDoc)
    ws.activate(pyDoc)

    let highlightedAtPrint = 0
    let toastVisibleAtPrint = false
    const contentView = createContent({
      workspace: ws,
      editor: { focus() {}, scrollProgress: () => 0 },
      copy: async () => true,
      confirm: async () => 'all',
      printPage: () => {
        const codeEl = reader.children[0]?.children[0]?.children[0]
        highlightedAtPrint = codeEl?.children?.[0]?.children?.length ?? 0
        toastVisibleAtPrint = Boolean(globalThis.document.querySelector('.toast'))
      },
      shortcut: 'Ctrl+E',
    })
    ws.update(pyDoc, { reading: true })
    await new Promise((r) => setTimeout(r, 30))
    reader.scrollTop = 310

    await contentView.print()
    assert.ok(highlightedAtPrint > 0, '打印全部内容触发 printPage() 时代码块必须已完成语法上色')
    assert.ok(toasts.includes('正在准备打印…'), '等待准备打印期间应提示“正在准备打印…”')
    assert.equal(toastVisibleAtPrint, false, '打开打印窗口前应移除“正在准备打印…”提示条以免印到纸上')
    assert.equal(reader.scrollTop, 310, '打印结束后应还原滚动位置')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
  }
})
