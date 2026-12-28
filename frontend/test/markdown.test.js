import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isRelativeImageSrc, resolveMarkdownImages, slugOf, toHtml } from '../src/views/markdown.js'

test('支持任务清单和表格，不显示开头的 YAML', () => {
  const html = toHtml('---\ntitle: 甲\n---\n- [x] 订票\n\n| 名 |\n| - |\n| 乙 |\n')
  assert.match(html, /checkbox/)
  assert.match(html, /<td>乙<\/td>/)
  assert.doesNotMatch(html, /title/)
})

test('代码块内容和语言名都会转义', () => {
  const html = toHtml('```js"onx=1\n<b>&\n```\n')
  assert.match(html, /data-language="js&quot;onx=1"/)
  assert.match(html, /&lt;b&gt;&amp;/)
})

test('标题锚点', () => {
  assert.equal(slugOf('快速 开始：Setup!'), '快速-开始setup')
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
