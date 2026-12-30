// 测试智能输入辅助：反引号与括号配对、选区包裹、三反引号围栏补全、粘贴 URL 两步撤销、以及任务列表回车续行。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { closeBrackets, insertBracket } from '@codemirror/autocomplete'
import { defaultKeymap, history, undo } from '@codemirror/commands'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState } from '@codemirror/state'
import { keymap, runScopeHandlers } from '@codemirror/view'
import { findLanguage } from '../src/core/languages.js'
import {
  COMPOSITION_GRACE_MS,
  createPairingInputHandler,
  handleBacktickBackspace,
  handleSmartEnter,
  handleSmartInput,
  handleSmartPaste,
  smartInput,
  smartPairing,
} from '../src/editor/smart-input.js'

const markdownSupport = await findLanguage('Markdown').load()
const javascriptSupport = await findLanguage('JavaScript').load()

/** 创建带完整扩展与可变状态的测试编辑容器，模拟真实按键、粘贴与撤销。 */
function createHarness(doc, { support = markdownSupport, selection = null, readOnly = false } = {}) {
  let state = EditorState.create({
    doc,
    selection: selection ?? EditorSelection.cursor(doc.length),
    extensions: [
      support,
      history(),
      smartInput(),
      smartPairing(),
      closeBrackets(),
      keymap.of(defaultKeymap),
      EditorState.allowMultipleSelections.of(true),
      EditorState.readOnly.of(readOnly),
    ],
  })
  ensureSyntaxTree(state, state.doc.length, 5000)

  const dispatch = (tr) => {
    state = tr instanceof Object && 'state' in tr && tr.state ? tr.state : state.update(tr).state
    ensureSyntaxTree(state, state.doc.length, 5000)
  }

  const view = {
    get state() { return state },
    composing: false,
    dispatch,
  }

  /** 模拟用户输入一串字符（逐字经过 smartInput -> closeBrackets -> 普通插入）。 */
  const type = (chars) => {
    for (const ch of chars) {
      const { from, to } = state.selection.main
      const smartTr = handleSmartInput(state, from, to, ch)
      if (smartTr) {
        dispatch(smartTr)
        continue
      }
      const bracketTr = insertBracket(state, ch)
      if (bracketTr) {
        dispatch(bracketTr)
        continue
      }
      dispatch(state.update(state.replaceSelection(ch), { userEvent: 'input.type' }))
    }
  }

  const enter = () => handleSmartEnter({ state, dispatch })
  const backspace = () => handleBacktickBackspace({ state, dispatch })
  /** 按编辑器实际的按键优先级派发，经过语言包自带按键与默认按键。 */
  const press = (key, keyCode) => runScopeHandlers(view, { key, keyCode }, 'editor')
  const paste = (text) => {
    let prevented = false
    const event = {
      clipboardData: { getData: (mime) => (mime === 'text/plain' ? text : '') },
      preventDefault: () => { prevented = true },
    }
    const handled = handleSmartPaste(view, event)
    return { handled, prevented }
  }
  const runUndo = () => undo({ state, dispatch })

  return {
    get state() { return state },
    get text() { return state.doc.toString() },
    get cursor() { return state.selection.main.head },
    get selected() { return state.sliceDoc(state.selection.main.from, state.selection.main.to) },
    view,
    type,
    enter,
    backspace,
    press,
    paste,
    undo: runUndo,
  }
}

test('Markdown 与纯文本自动配对反引号和括号，但不自动配对单引号以免破坏英文缩写', () => {
  // Markdown 中输入 ` 自动补全成对并支持顺手越过与 Backspace 成对删除
  const md = createHarness('使用')
  md.type('`')
  assert.equal(md.text, '使用``')
  assert.equal(md.cursor, 3)
  md.type('git`')
  assert.equal(md.text, '使用`git`')
  assert.equal(md.cursor, 7)

  const pairDel = createHarness('')
  pairDel.type('`')
  assert.equal(pairDel.text, '``')
  assert.equal(pairDel.backspace(), true)
  assert.equal(pairDel.text, '')

  // 英文缩写 don't / it's 与空格后单引号在 Markdown 与纯文本下均不产生双单引号
  const contraction = createHarness('')
  contraction.type("don't it's 'ok")
  assert.equal(contraction.text, "don't it's 'ok")

  const plain = createHarness('', { support: [] })
  plain.type("don't (`code`)")
  assert.equal(plain.text, "don't (`code`)")
})

test('非空选区支持括号/引号/反引号包裹，Markdown 正文额外支持 * -> ** 与 ~ -> ~~ 连续叠加', () => {
  const wrapParen = createHarness('稿纸', { selection: EditorSelection.range(0, 2) })
  wrapParen.type('(')
  assert.equal(wrapParen.text, '(稿纸)')
  assert.equal(wrapParen.selected, '稿纸')

  const wrapCode = createHarness('code', { selection: EditorSelection.range(0, 4) })
  wrapCode.type('`')
  assert.equal(wrapCode.text, '`code`')
  assert.equal(wrapCode.selected, 'code')

  // Markdown 中连按两次 * 得到 **粗体**，连按两次 ~ 得到 ~~删除线~~
  const wrapStar = createHarness('重点', { selection: EditorSelection.range(0, 2) })
  wrapStar.type('*')
  assert.equal(wrapStar.text, '*重点*')
  assert.equal(wrapStar.selected, '重点')
  wrapStar.type('*')
  assert.equal(wrapStar.text, '**重点**')
  assert.equal(wrapStar.selected, '重点')

  const wrapTilde = createHarness('旧文', { selection: EditorSelection.range(0, 2) })
  wrapTilde.type('~')
  assert.equal(wrapTilde.text, '~旧文~')
  wrapTilde.type('~')
  assert.equal(wrapTilde.text, '~~旧文~~')

  // JavaScript 中按 * 不应包裹选区，而是正常替换；但括号/引号/反引号仍正常包裹
  const jsWrap = createHarness('val', { support: javascriptSupport, selection: EditorSelection.range(0, 3) })
  jsWrap.type("'")
  assert.equal(jsWrap.text, "'val'")
  const jsStar = createHarness('a', { support: javascriptSupport, selection: EditorSelection.range(0, 1) })
  assert.equal(handleSmartInput(jsStar.state, 0, 1, '*'), null)
})

test('三反引号状态机平滑迁移 ` -> `` -> ``` 并自动闭合围栏，支持输入语言后回车进入中间行', () => {
  const h = createHarness('')
  h.type('`')
  assert.equal(h.text, '``')
  assert.equal(h.cursor, 1)

  h.type('`')
  assert.equal(h.text, '``')
  assert.equal(h.cursor, 2)

  h.type('`')
  assert.equal(h.text, '```\n```')
  assert.equal(h.cursor, 3)

  h.type('python')
  assert.equal(h.text, '```python\n```')
  assert.equal(h.cursor, 9)

  assert.equal(h.enter(), true)
  assert.equal(h.text, '```python\n\n```')
  assert.equal(h.cursor, 10)

  // 引用块内同样保留 > 前缀
  const quoted = createHarness('> ')
  quoted.type('```js')
  assert.equal(quoted.text, '> ```js\n> ```')
  assert.equal(quoted.enter(), true)
  assert.equal(quoted.text, '> ```js\n> \n> ```')
  assert.equal(quoted.cursor, 10)

  // 粘贴/手动写了未闭合围栏 ```go 后按回车，自动补闭合围栏并落入中间行
  const unclosed = createHarness('```go')
  assert.equal(unclosed.enter(), true)
  assert.equal(unclosed.text, '```go\n\n```')
  assert.equal(unclosed.cursor, 6)

  // 已处于未闭合围栏内手动补写尾栏 ``` 时，不会再次展开多余围栏
  const manualClose = createHarness('```js\nconst a = 1\n')
  manualClose.type('```')
  assert.equal(manualClose.text, '```js\nconst a = 1\n```')
  assert.equal(manualClose.enter(), false)
})

test('Markdown 选中文本粘贴 URL 自动转为链接并支持两步独立撤销，不误触 URL/代码/多行选区', () => {
  const h = createHarness('参考 稿纸 文档', { selection: EditorSelection.range(3, 5) })
  const res = h.paste('https://example.com')
  assert.deepEqual(res, { handled: true, prevented: true })
  assert.equal(h.text, '参考 [稿纸](https://example.com) 文档')

  // 第一次 Ctrl+Z 退回裸 URL，第二次 Ctrl+Z 恢复原文字
  assert.equal(h.undo(), true)
  assert.equal(h.text, '参考 https://example.com 文档')
  assert.equal(h.undo(), true)
  assert.equal(h.text, '参考 稿纸 文档')

  // 选中内容本身已是 URL 时直接替换，不包成嵌套链接
  const overUrl = createHarness('https://old.example.com', { selection: EditorSelection.range(0, 23) })
  const urlRes = overUrl.paste('https://new.example.com')
  assert.deepEqual(urlRes, { handled: true, prevented: true })
  assert.equal(overUrl.text, 'https://new.example.com')

  // 位于行内代码或围栏代码块内粘贴 URL 时直接替换，不转为 Markdown 链接
  const inInline = createHarness('`code`', { selection: EditorSelection.range(1, 5) })
  assert.deepEqual(inInline.paste('https://example.com'), { handled: true, prevented: true })
  assert.equal(inInline.text, '`https://example.com`')

  const inFence = createHarness('```js\nfoo\n```', { selection: EditorSelection.range(6, 9) })
  assert.deepEqual(inFence.paste('https://example.com'), { handled: true, prevented: true })
  assert.equal(inFence.text, '```js\nhttps://example.com\n```')

  // 多行选区粘贴 URL 时直接替换，不生成跨行损坏链接
  const multiLine = createHarness('第一行\n第二行', { selection: EditorSelection.range(0, 7) })
  assert.deepEqual(multiLine.paste('https://example.com'), { handled: true, prevented: true })
  assert.equal(multiLine.text, 'https://example.com')

  // 粘贴非 URL 文本时交回默认粘贴流程
  const nonUrl = createHarness('稿纸', { selection: EditorSelection.range(0, 2) })
  assert.deepEqual(nonUrl.paste('普通文本'), { handled: false, prevented: false })
})

test('Markdown 任务列表回车续行（重置勾选态与有序递增）以及空列表项回车退出', () => {
  // 已勾选任务回车 -> 自动生成未勾选 [ ]，再次回车清空退出
  const task = createHarness('- [x] 第一项')
  assert.equal(task.enter(), true)
  assert.equal(task.text, '- [x] 第一项\n- [ ] ')
  assert.equal(task.enter(), true)
  assert.equal(task.text, '- [x] 第一项\n')

  // 有序任务列表 1. [ ] a 回车 -> 2. [ ] 
  const ordered = createHarness('1. [ ] 第一步')
  assert.equal(ordered.enter(), true)
  assert.equal(ordered.text, '1. [ ] 第一步\n2. [ ] ')

  // 引用内的任务列表保留 > 前缀，空项回车退回 > 
  const quoted = createHarness('> - [x] 待办')
  assert.equal(quoted.enter(), true)
  assert.equal(quoted.text, '> - [x] 待办\n> - [ ] ')
  assert.equal(quoted.enter(), true)
  assert.equal(quoted.text, '> - [x] 待办\n> ')

  // 空无序/有序列表项按回车直接清空退出
  const emptyBullet = createHarness('- ')
  assert.equal(emptyBullet.enter(), true)
  assert.equal(emptyBullet.text, '')

  // 围栏代码块内形似任务的文本不触发任务续行
  const codeTask = createHarness('```md\n- [x] 代码内示例\n```', { selection: EditorSelection.cursor(17) })
  assert.equal(codeTask.enter(), false)
})

test('只读或输入法组字期间不拦截智能输入与粘贴', () => {
  const ro = createHarness('稿纸', { selection: EditorSelection.range(0, 2), readOnly: true })
  assert.equal(handleSmartInput(ro.state, 0, 2, '*'), null)
  assert.equal(ro.enter(), false)
  assert.equal(ro.backspace(), false)
  assert.deepEqual(ro.paste('https://example.com'), { handled: false, prevented: false })

  const composing = createHarness('稿纸', { selection: EditorSelection.range(0, 2) })
  composing.view.composing = true
  assert.deepEqual(composing.paste('https://example.com'), { handled: false, prevented: false })
})

test('输入法括号自动补全防撞车：2 字符成对提交、compositionend 30ms 宽限期、以及紧随右括号吸收', () => {
  // 1. 输入法一次性提交成对 2 字符 () / （） / “” 时，绝不二次补全
  const pairCommit = createHarness('')
  assert.equal(handleSmartInput(pairCommit.state, 0, 0, '()'), null)
  assert.equal(handleSmartInput(pairCommit.state, 0, 0, '（）'), null)
  assert.equal(handleSmartInput(pairCommit.state, 0, 0, '“”'), null)

  // 2. compositionend 后 30ms 宽限期内提交单字符 (，直接按原样落字并拦截后续 closeBrackets
  let clock = 1000
  let lastCompAt = 995
  const guardHandler = createPairingInputHandler({
    getLastCompositionAt: () => lastCompAt,
    now: () => clock,
  })
  const imeGrace = createHarness('')
  assert.equal(guardHandler(imeGrace.view, 0, 0, '('), true)
  assert.equal(imeGrace.text, '(')
  assert.equal(imeGrace.cursor, 1)

  // 超过 30ms 后恢复正常智能配对与反引号补全
  clock = lastCompAt + COMPOSITION_GRACE_MS + 5
  const afterGrace = createHarness('')
  assert.equal(guardHandler(afterGrace.view, 0, 0, '`'), true)
  assert.equal(afterGrace.text, '``')
  assert.equal(afterGrace.cursor, 1)

  // 3. 输入法先发 ( 再发 ) 模拟成对输入时，closeBrackets 越过已有 ) 而非产生 ())
  const typeOver = createHarness('')
  typeOver.type('(')
  assert.equal(typeOver.text, '()')
  assert.equal(typeOver.cursor, 1)
  typeOver.type(')')
  assert.equal(typeOver.text, '()')
  assert.equal(typeOver.cursor, 2)
})

test('#45 只有数字加点/孤立符号的行按回车绝不误删，嵌套空清单逐级回退，上方新建代码块正常补全结尾，且不干扰输入法选词回车', () => {
  // 1. 纯数字加点/括号或孤立连字符按回车不被清空（handleSmartEnter 返回 false 交由默认换行）
  for (const sample of ['2024.', '12.', '1)', '-', '*', '+', '价格\n12.', '价格\n12. ']) {
    const h = createHarness(sample)
    assert.equal(h.enter(), false, `不应拦截并清空：${JSON.stringify(sample)}`)
    assert.equal(h.text, sample)
  }

  // 2. 嵌套空无序/任务/引用/制表符清单：每按一次回车只退一级，到最外层再清空
  const nested2 = createHarness('- a\n  - ')
  assert.equal(nested2.enter(), true)
  assert.equal(nested2.text, '- a\n- ')
  assert.equal(nested2.enter(), true)
  assert.equal(nested2.text, '- a\n')

  const nested3 = createHarness('- a\n  - b\n    - ')
  assert.equal(nested3.enter(), true)
  assert.equal(nested3.text, '- a\n  - b\n  - ')
  assert.equal(nested3.enter(), true)
  assert.equal(nested3.text, '- a\n  - b\n- ')
  assert.equal(nested3.enter(), true)
  assert.equal(nested3.text, '- a\n  - b\n')

  const nestedTask = createHarness('- [ ] a\n  - [ ] ')
  assert.equal(nestedTask.enter(), true)
  assert.equal(nestedTask.text, '- [ ] a\n- [ ] ')
  assert.equal(nestedTask.enter(), true)
  assert.equal(nestedTask.text, '- [ ] a\n')

  const nestedQuote = createHarness('> - a\n>   - ')
  assert.equal(nestedQuote.enter(), true)
  assert.equal(nestedQuote.text, '> - a\n> - ')
  assert.equal(nestedQuote.enter(), true)
  assert.equal(nestedQuote.text, '> - a\n> ')

  const nestedTab = createHarness('- a\n\t- ')
  assert.equal(nestedTab.enter(), true)
  assert.equal(nestedTab.text, '- a\n- ')
  assert.equal(nestedTab.enter(), true)
  assert.equal(nestedTab.text, '- a\n')

  // 3. 在已有代码块上方新建 ```js 并回车时，自动补全结尾而不吞并下方正文与代码块
  const aboveLangBlock = createHarness('```js\n\n中间正文\n\n```py\nprint(1)\n```', {
    selection: EditorSelection.cursor(5),
  })
  assert.equal(aboveLangBlock.enter(), true)
  assert.equal(aboveLangBlock.text, '```js\n\n```\n\n中间正文\n\n```py\nprint(1)\n```')
  assert.equal(aboveLangBlock.cursor, 6)

  // 下方是成对的无语言代码块时同样必须补全结尾
  const abovePlainBlock = createHarness('```js\n\n正文\n\n```\nfoo\n```', {
    selection: EditorSelection.cursor(5),
  })
  assert.equal(abovePlainBlock.enter(), true)
  assert.equal(abovePlainBlock.text, '```js\n\n```\n\n正文\n\n```\nfoo\n```')

  // 自身已闭合且下方另有代码块时，只换行落入中间行、不重复生成尾栏
  const alreadyClosed = createHarness('```js\nconst x = 1\n```\n\n```py\nprint(1)\n```', {
    selection: EditorSelection.cursor(5),
  })
  assert.equal(alreadyClosed.enter(), true)
  assert.equal(alreadyClosed.text, '```js\n\nconst x = 1\n```\n\n```py\nprint(1)\n```')

  // 4. 中文输入法组字/选词期间按回车绝不拦截
  const imeTask = createHarness('- [ ] 选词中')
  assert.equal(handleSmartEnter({ state: imeTask.state, dispatch: imeTask.view.dispatch, composing: true }), false)
  assert.equal(handleSmartEnter({ state: imeTask.state, dispatch: imeTask.view.dispatch, compositionStarted: true }), false)
  assert.equal(imeTask.text, '- [ ] 选词中')

  const imeFence = createHarness('```js')
  assert.equal(handleSmartEnter({ state: imeFence.state, dispatch: imeFence.view.dispatch, composing: true }), false)
  assert.equal(imeFence.text, '```js')
})

test('#45 完整按键链路：标记后没有空格的行按回车保留内容，列表续写、退出与退格行为不变', () => {
  const pressEnter = (doc, options) => {
    const h = createHarness(doc, options)
    h.press('Enter', 13)
    return h
  }
  const cases = [
    // 标记后没有空格：保留内容并换行，外层引用和列表照常续写
    ['2024.', '2024.\n'],
    ['12.', '12.\n'],
    ['1)', '1)\n'],
    ['-', '-\n'],
    ['# 题\n\n2024.', '# 题\n\n2024.\n'],
    ['- a\n\n12.', '- a\n\n12.\n'],
    ['价格\n2024.', '价格\n2024.\n'],
    ['1. a\n2. b\n3.', '1. a\n2. b\n3.\n'],
    ['- 2024.', '- 2024.\n- '],
    ['1. 2024.', '1. 2024.\n2. '],
    ['> 2024.', '> 2024.\n> '],
    ['```\n2024.', '```\n2024.\n'],
    // 正常续写
    ['- a', '- a\n- '],
    ['1. a', '1. a\n2. '],
    ['1) a', '1) a\n2) '],
    ['> 引用', '> 引用\n> '],
    ['- [x] a', '- [x] a\n- [ ] '],
    ['```js', '```js\n\n```'],
    // 带空格的空列表项逐级退出
    ['1. ', ''],
    ['1. a\n2. ', '1. a\n'],
    ['- a\n  - ', '- a\n- '],
  ]
  for (const [before, after] of cases) {
    assert.equal(pressEnter(before).text, after, JSON.stringify(before))
  }

  // 光标落在新行，一次撤销即可还原
  const undone = pressEnter('2024.')
  assert.equal(undone.cursor, 6)
  undone.undo()
  assert.equal(undone.text, '2024.')

  // 多光标各自换行
  const multi = pressEnter('2024.\n\n12.', {
    selection: EditorSelection.create([EditorSelection.cursor(5), EditorSelection.cursor(10)]),
  })
  assert.equal(multi.text, '2024.\n\n\n12.\n')

  // 只读文件不改动
  assert.equal(pressEnter('2024.', { readOnly: true }).text, '2024.')
})

test('#45 完整按键链路：标记后没有空格时退格只删一个字符，带空格的标记仍整块删除', () => {
  const pressBackspace = (doc, options) => {
    const h = createHarness(doc, options)
    h.press('Backspace', 8)
    return h
  }
  const cases = [
    // 标记后没有空格：只删最后一个字符
    ['2024.', '2024'],
    ['12.', '12'],
    ['1)', '1'],
    ['# 题\n\n2024.', '# 题\n\n2024'],
    ['- a\n\n12.', '- a\n\n12'],
    ['1. a\n2. b\n3.', '1. a\n2. b\n3'],
    ['- 2024.', '- 2024'],
    ['1. 2024.', '1. 2024'],
    ['> 2024.', '> 2024'],
    // 带空格的标记保持语言包原有行为
    ['- ', ''],
    ['1. ', ''],
    ['> ', ''],
    ['1. a\n2. ', '1. a\n   '],
    ['- a\n- ', '- a\n  '],
    ['- a\n  - ', '- a\n  '],
    ['> - ', '> '],
    ['- a', '- '],
  ]
  for (const [before, after] of cases) {
    assert.equal(pressBackspace(before).text, after, JSON.stringify(before))
  }

  // 多光标各删一个字符
  const multi = pressBackspace('2024.\n\n12.', {
    selection: EditorSelection.create([EditorSelection.cursor(5), EditorSelection.cursor(10)]),
  })
  assert.equal(multi.text, '2024\n\n12')

  // 只读文件不改动
  assert.equal(pressBackspace('2024.', { readOnly: true }).text, '2024.')
})
