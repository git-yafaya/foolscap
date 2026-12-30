// 验证编辑模式 Ctrl+Click 链接解析/多光标保护，以及阅读与编辑双模式统一的本地链接路由（.html#N01 / .pdf#page=22 / .md#章节）。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { Text } from '@codemirror/state'
import { openDocument } from '../src/core/document.js'
import { encode } from '../src/core/encoding.js'
import { createWorkspace } from '../src/core/workspace.js'
import {
  findLinkAtOffset,
  findLinkInDoc,
  findReferenceDefinition,
  isCtrlLinkEvent,
} from '../src/editor/links.js'
import { createContent } from '../src/views/content.js'
import { createLinkHandler } from '../src/views/link-handler.js'

test('editor/links: 覆盖行内链接、带空格 <> 路径、平衡括号、引用链接、自动链接与中英文标点裁剪', () => {
  // 1. 真实文献笔记行内链接（含中文文件名、#page=22、#N01、多个链接并排）
  const line = '[打开本地 PDF](foo.pdf) | [表 2](foo.pdf#page=22) | [全部资料](../00_从这里开始.md) | [离线阅读](../00_离线阅读.html#N01)'
  assert.equal(findLinkAtOffset(line, 2)?.href, 'foo.pdf')
  assert.equal(findLinkAtOffset(line, line.indexOf('foo.pdf') + 3)?.href, 'foo.pdf')
  // 两个链接之间的普通分隔符不是链接，确保 Ctrl+Click 仍可添加多光标
  assert.equal(findLinkAtOffset(line, line.indexOf(' | ') + 1), null)
  assert.equal(findLinkAtOffset(line, line.indexOf('表 2'))?.href, 'foo.pdf#page=22')
  assert.equal(findLinkAtOffset(line, line.indexOf('全部资料'))?.href, '../00_从这里开始.md')
  assert.equal(findLinkAtOffset(line, line.indexOf('离线阅读'))?.href, '../00_离线阅读.html#N01')

  // 2. 尖括号含空格路径、可选标题、平衡括号（维基百科与带括号 PDF）与图片链接
  const angleLine = '见 [说明](<../my docs/00 离线阅读.html#N01> "标题") 与 [Wiki](https://en.wikipedia.org/wiki/Foo_(bar))'
  assert.equal(findLinkAtOffset(angleLine, angleLine.indexOf('说明'))?.href, '../my docs/00 离线阅读.html#N01')
  assert.equal(
    findLinkAtOffset(angleLine, angleLine.indexOf('Wiki'))?.href,
    'https://en.wikipedia.org/wiki/Foo_(bar)',
  )
  const pdfParenLine = '[论文](paper_(2025).pdf#page=22) 与 ![图 1](./assets/fig1.png)'
  assert.equal(findLinkAtOffset(pdfParenLine, 1)?.href, 'paper_(2025).pdf#page=22')
  assert.equal(findLinkAtOffset(pdfParenLine, pdfParenLine.indexOf('图 1'))?.href, './assets/fig1.png')

  // 3. 自动链接 <https://...> / <mailto:...> / <file:///...> 与裸 URL 标点裁剪
  const autoLine = '主页 <https://example.com/a> 邮件 <mailto:hi@example.com> 本地 <file:///D:/docs/a.pdf#page=3>'
  assert.equal(findLinkAtOffset(autoLine, autoLine.indexOf('https://'))?.href, 'https://example.com/a')
  assert.equal(findLinkAtOffset(autoLine, autoLine.indexOf('mailto:'))?.href, 'mailto:hi@example.com')
  assert.equal(findLinkAtOffset(autoLine, autoLine.indexOf('file:///'))?.href, 'file:///D:/docs/a.pdf#page=3')

  const bareLine = '参考（https://example.com/docs_(v2)），以及 https://zh.wikipedia.org/wiki/稿纸。还有 (https://example.com/test)'
  assert.equal(
    findLinkAtOffset(bareLine, bareLine.indexOf('https://example.com/docs'))?.href,
    'https://example.com/docs_(v2)',
  )
  assert.equal(
    findLinkAtOffset(bareLine, bareLine.indexOf('https://zh.wikipedia.org'))?.href,
    'https://zh.wikipedia.org/wiki/稿纸',
  )
  assert.equal(
    findLinkAtOffset(bareLine, bareLine.indexOf('https://example.com/test'))?.href,
    'https://example.com/test',
  )

  // 加粗、删除线、斜体标记（含外侧尾标点与外侧括号）与表格竖线不属于裸网址；合法下划线与平衡括号及非 Markdown 保留原样
  for (const wrapped of [
    '**https://a.com/x**',
    '~~https://a.com/x~~',
    '*https://a.com/x*',
    '_https://a.com/x_',
    '~https://a.com/x~',
    '*https://a.com/x*,',
    '_https://a.com/x_.',
    '~https://a.com/x~;',
    '__https://a.com/x__.',
    '_参考 https://a.com/x_.',
    '(*https://a.com/x*)',
    '*(https://a.com/x)*,',
    '**https://a.com/x**后面',
    '|https://a.com/x|b|',
  ]) {
    assert.equal(findLinkAtOffset(wrapped, wrapped.indexOf('https') + 3)?.href, 'https://a.com/x', wrapped)
  }
  assert.equal(findLinkAtOffset('https://a.com/foo_bar', 3)?.href, 'https://a.com/foo_bar')
  assert.equal(findLinkAtOffset('_https://a.com/foo_bar_.', 4)?.href, 'https://a.com/foo_bar')
  assert.equal(findLinkAtOffset('https://a.com/x_', 3)?.href, 'https://a.com/x_')
  assert.equal(findLinkAtOffset('_已闭合_ https://a.com/x_.', 10)?.href, 'https://a.com/x_')
  assert.equal(findLinkAtOffset('https://a.com/a_b*c', 3)?.href, 'https://a.com/a_b*c')
  assert.equal(
    findLinkAtOffset('*https://en.wikipedia.org/wiki/Foo_(bar)*,', 4)?.href,
    'https://en.wikipedia.org/wiki/Foo_(bar)',
  )
  assert.equal(
    findLinkAtOffset('_https://en.wikipedia.org/wiki/Foo_(bar)_.', 4)?.href,
    'https://en.wikipedia.org/wiki/Foo_(bar)',
  )
  assert.equal(findLinkAtOffset('https://a.com/x**', 3, { markdown: false })?.href, 'https://a.com/x**')
  assert.equal(findLinkAtOffset('*https://a.com/x*,', 4, { markdown: false })?.href, 'https://a.com/x*')

  // 4. 行内代码里的 `[假链接](a.md)` 不被识别；非 Markdown 代码里的 `fn[k](x)` 不被误判，但裸 URL 仍可打开
  const codeLine = '行内 `[假链接](a.md)` 之外才是普通文字'
  assert.equal(findLinkAtOffset(codeLine, codeLine.indexOf('假链接'), { markdown: true }), null)

  const jsLine = 'handlers[key](arg) // see https://example.com/api.'
  assert.equal(findLinkAtOffset(jsLine, jsLine.indexOf('key'), { markdown: false }), null)
  assert.equal(findLinkAtOffset(jsLine, jsLine.indexOf('https://'), { markdown: false })?.href, 'https://example.com/api')
})

test('editor/links: 引用链接 [label][ref] / [label][] / [ref] 解析跳过代码块，任务复选框与无定义方括号不误判', () => {
  const doc = Text.of([
    '查看 [论文][paper-ref]、[离线文档][]、[附录索引]，以及 [普通未定义] 和 - [ ] 任务。',
    '',
    '```md',
    '[paper-ref]: should-not-match.pdf',
    '```',
    '',
    '[Paper-Ref]: <../papers/study 2025.pdf#page=22>',
    '[离线文档]: ../00_离线阅读.html#N01',
    '[附录索引]: #附录',
  ])

  assert.equal(findReferenceDefinition(doc, 'paper-ref'), '../papers/study 2025.pdf#page=22')
  assert.equal(findReferenceDefinition(doc, '离线文档'), '../00_离线阅读.html#N01')
  assert.equal(findReferenceDefinition(doc, '不存在'), null)

  const line0 = doc.line(1).text
  assert.equal(findLinkInDoc(doc, line0.indexOf('论文'))?.href, '../papers/study 2025.pdf#page=22')
  assert.equal(findLinkInDoc(doc, line0.indexOf('离线文档'))?.href, '../00_离线阅读.html#N01')
  assert.equal(findLinkInDoc(doc, line0.indexOf('附录索引'))?.href, '#附录')
  assert.equal(findLinkInDoc(doc, line0.indexOf('普通未定义')), null)
  assert.equal(findLinkInDoc(doc, line0.indexOf('[ ]') + 1), null)

  // 直接 Ctrl+Click 引用定义行的目标 URL 也可打开
  const defLine = doc.line(8)
  assert.equal(findLinkInDoc(doc, defLine.from + defLine.text.indexOf('../00'))?.href, '../00_离线阅读.html#N01')

  // Ctrl+Click 事件判定：排除 Shift/Alt 组合、非左键与输入法组字态
  assert.equal(isCtrlLinkEvent({ ctrlKey: true, button: 0, shiftKey: false, altKey: false }, false), true)
  assert.equal(isCtrlLinkEvent({ metaKey: true, button: 0, shiftKey: false, altKey: false }, false), true)
  assert.equal(isCtrlLinkEvent({ ctrlKey: false, metaKey: false, button: 0 }, false), false)
  assert.equal(isCtrlLinkEvent({ ctrlKey: true, button: 2 }, false), false)
  assert.equal(isCtrlLinkEvent({ ctrlKey: true, button: 0, shiftKey: true }, false), false)
  assert.equal(isCtrlLinkEvent({ ctrlKey: true, button: 0, altKey: true }, false), false)
  assert.equal(isCtrlLinkEvent({ ctrlKey: true, button: 0 }, true), false)
})

test('views/link-handler & content: 阅读模式普通点击与 Ctrl+Click 路由、编辑模式同文/跨文 #章节跳转与外部 PDF/HTML 路由', async () => {
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const toasts = []
  const makeNode = (tag) => {
    const attrs = new Map()
    return {
      tagName: tag.toUpperCase(),
      hidden: false,
      inert: false,
      scrollTop: 0,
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

  try {
    const workspace = createWorkspace()
    const noteDoc = openDocument({
      name: 'note.md',
      path: 'D:\\notes\\sub\\note.md',
      bytes: encode('# 开头\n\n第 3 行正文\n\n## 附录\n\n结尾内容\n', 'utf-8', '\n'),
    }).doc
    workspace.add(noteDoc)
    workspace.activate(noteDoc)

    const editorJumps = []
    const openedExternalUrls = []
    const openLocalLinkCalls = []
    const openedEditorPaths = []

    const fakeEditor = {
      focus() {},
      scrollProgress: () => 0,
      goToLine(line, col = 1) {
        editorJumps.push({ doc: workspace.active.name, line, col })
      },
    }

    const contentView = createContent({
      workspace,
      editor: fakeEditor,
      copy: async () => true,
      openLink: async (url) => openedExternalUrls.push(url),
      openLocalLink: async (docPath, rawHref, preferEditor) => {
        openLocalLinkCalls.push({ docPath, rawHref, preferEditor })
        if (rawHref.includes('.pdf')) return { action: 'external' }
        if (rawHref.includes('.html')) {
          return preferEditor
            ? { action: 'editor', path: 'D:\\notes\\00_离线阅读.html' }
            : { action: 'external' }
        }
        if (rawHref.includes('00_从这里开始.md')) {
          return { action: 'editor', path: 'D:\\notes\\00_从这里开始.md' }
        }
        return null
      },
      openLocalFile: async (targetPath) => {
        openedEditorPaths.push(targetPath)
        const name = targetPath.split('\\').at(-1)
        const text = name.endsWith('.md')
          ? '# 首页\n\n正文\n\n## 节二\n内容\n'
          : '<!doctype html><html><body id="N01">离线内容</body></html>\n'
        const nextDoc = openDocument({ name, path: targetPath, bytes: encode(text, 'utf-8', '\n') }).doc
        workspace.add(nextDoc)
        workspace.activate(nextDoc)
      },
      shortcut: 'Ctrl+E',
    })

    const clickReaderLink = async (href, { ctrlKey = false, metaKey = false } = {}) => {
      let prevented = false
      await reader.onclick({
        type: 'click',
        button: 0,
        ctrlKey,
        metaKey,
        target: { closest: (sel) => (sel === 'a' ? { getAttribute: (k) => (k === 'href' ? href : null) } : null) },
        preventDefault: () => { prevented = true },
      })
      return prevented
    }

    // 1. 阅读模式普通点击 .html#N01 -> preferEditor=false -> 系统浏览器打开，不切标签页
    workspace.update(noteDoc, { reading: true })
    assert.equal(await clickReaderLink('../00_离线阅读.html#N01'), true)
    assert.deepEqual(openLocalLinkCalls.at(-1), {
      docPath: 'D:\\notes\\sub\\note.md',
      rawHref: '../00_离线阅读.html#N01',
      preferEditor: false,
    })
    assert.equal(openedEditorPaths.length, 0)
    assert.equal(workspace.active, noteDoc)

    // 2. 阅读模式普通点击 .pdf#page=22 -> preferEditor=false -> 外部打开，不报二进制文本错
    assert.equal(await clickReaderLink('foo.pdf#page=22'), true)
    assert.deepEqual(openLocalLinkCalls.at(-1), {
      docPath: 'D:\\notes\\sub\\note.md',
      rawHref: 'foo.pdf#page=22',
      preferEditor: false,
    })
    assert.equal(openedEditorPaths.length, 0)

    // 3. 阅读模式 Ctrl+Click .html#N01 -> preferEditor=true -> 在稿纸编辑模式打开 HTML 源码
    assert.equal(await clickReaderLink('../00_离线阅读.html#N01', { ctrlKey: true }), true)
    assert.deepEqual(openLocalLinkCalls.at(-1), {
      docPath: 'D:\\notes\\sub\\note.md',
      rawHref: '../00_离线阅读.html#N01',
      preferEditor: true,
    })
    assert.equal(workspace.active.name, '00_离线阅读.html')
    assert.equal(workspace.active.reading, false)

    // 4. 编辑模式 Ctrl+Click：切回 note.md 编辑态测试同文 #附录、跨文 .md#节二、外链与 .html#N01
    workspace.activate(noteDoc)
    workspace.update(noteDoc, { reading: false })

    await contentView.openHref('#附录', { preferEditor: false, sourceMode: 'edit' })
    assert.deepEqual(editorJumps.at(-1), { doc: 'note.md', line: 5, col: 1 })

    await contentView.openHref('#不存在章节', { preferEditor: false, sourceMode: 'edit' })
    assert.match(toasts.at(-1), /未找到章节/)

    await contentView.openHref('https://example.com', { preferEditor: false, sourceMode: 'edit' })
    assert.deepEqual(openedExternalUrls, ['https://example.com'])

    // 编辑模式 Ctrl+Click .html#N01 -> preferEditor=false -> 外部浏览器打开
    await contentView.openHref('../00_离线阅读.html#N01', { preferEditor: false, sourceMode: 'edit' })
    assert.equal(openLocalLinkCalls.at(-1).preferEditor, false)
    assert.equal(workspace.active, noteDoc)

    // 编辑模式 Ctrl+Click ../00_从这里开始.md#节二 -> 在编辑模式打开目标 Markdown 并跳到第 5 行（## 节二）
    await contentView.openHref('../00_从这里开始.md#节二', { preferEditor: false, sourceMode: 'edit' })
    assert.equal(workspace.active.name, '00_从这里开始.md')
    assert.equal(workspace.active.reading, false)
    assert.deepEqual(editorJumps.at(-1), { doc: '00_从这里开始.md', line: 5, col: 1 })

    // 5. 直接测试 createLinkHandler 安全协议拦截与未保存文档相对路径拦截
    const handler = createLinkHandler({
      workspace,
      editor: fakeEditor,
      openLink: async () => {},
      openLocalLink: async () => null,
      openLocalFile: async () => {},
    })
    await assert.rejects(handler.openHref('javascript:alert(1)'), /出于安全考虑/)
    workspace.addBlank()
    await assert.rejects(handler.openHref('../00_离线阅读.html#N01'), /请先保存当前文档/)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
  }
})

test('styles/editor.css 的 Ctrl 悬停链接样式遵守半透明 color-mix 约定且 editor.js/main.js 正确接入', async () => {
  const css = await readFile(new URL('../src/styles/editor.css', import.meta.url), 'utf8')
  assert.match(css, /\.cm-editor\s+\.cm-ctrl-link-hover\s*\{[\s\S]*?cursor:\s*pointer;[\s\S]*?color-mix\(in oklab,\s*transparent,\s*var\(--accent\)/)

  const editorSrc = await readFile(new URL('../src/editor/editor.js', import.meta.url), 'utf8')
  assert.match(editorSrc, /editorLinks\(\{\s*onOpenLink,\s*isMarkdown:/)

  const mainSrc = await readFile(new URL('../src/main.js', import.meta.url), 'utf8')
  assert.match(mainSrc, /onOpenLink:\s*guard\(\(href\)\s*=>\s*contentView\?\.openHref\?\.\(href,\s*\{\s*preferEditor:\s*false,\s*sourceMode:\s*'edit'\s*\}\)\)/)
  assert.match(mainSrc, /openLocalLink:\s*platform\.openLocalLink/)
})
