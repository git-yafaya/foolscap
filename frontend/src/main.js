// 本模块是入口：管理标签页，并把编辑区、菜单、状态栏和文件操作接在一起。
import {
  createBlank, fromDraft, isDirty, isPristine, markSaved, openDocument, reopenWithEncoding, snapshot, toDraft,
} from './document.js'
import { createEditor } from './editor.js'
import { ENCODINGS, LINE_ENDINGS } from './encoding.js'
import { languages } from './languages.js'
import * as platform from './platform.js'
import { openSearch } from './search.js'
import { closeMenu, confirmDialog, el, icon, moveIndicator, openMenu, segmented, toast } from './ui.js'

const DRAFT_DELAY = 600
const FONT = { min: 10, max: 32, default: 15 }
const UNTITLED = '未命名'
const PLAIN_TEXT = '纯文本'
const MARKDOWN = 'Markdown'

const $ = (id) => document.getElementById(id)
const labelOf = (list, id) => list.find((item) => item.id === id).label

const preferences = {
  theme: 'system', fontSize: FONT.default, wrap: true, lineNumbers: true, ...(await platform.load('preferences')),
}
let docs = []
let active = null
let draftTimer
let draftFailed = false

/** 界面触发的异步操作统一在这里报错，不让失败悄悄过去。 */
const attempt = (action) => async (...args) => {
  try {
    return await action(...args)
  } catch (error) {
    console.error(error)
    toast(error.message)
  }
}

const copyCode = attempt(async (text) => {
  try {
    await platform.copyText(text)
  } catch (cause) {
    throw new Error('无法写入剪贴板，请选中代码后按 Ctrl+C 复制。', { cause })
  }
  return true
})

const editor = createEditor($('editor'), {
  copy: copyCode,
  onUpdate: (doc) => {
    renderTab(doc)
    renderStatus()
    scheduleDrafts()
  },
})

// —— 标签页 ——

function addDocument(doc) {
  const label = el('button', { className: 'tab-label', onclick: () => activate(doc, true) })
  const close = el('button', { className: 'tab-close', onclick: () => closeDocument(doc) })
  close.innerHTML = icon('close')
  doc.tab = el('div', { className: 'tab' }, label, close)
  doc.tab.onauxclick = ({ button }) => button === 1 && closeDocument(doc)
  $('tabs').append(doc.tab)
  docs.push(doc)
  editor.load(doc)
  loadLanguage(doc, doc.language)
  renderTab(doc)
}

function renderTab(doc) {
  const [label, close] = doc.tab.children
  const dirty = isDirty(doc)
  if (label.textContent !== doc.name) {
    label.textContent = doc.name
    placeTabIndicator(false)
  }
  label.title = doc.path ?? doc.name
  doc.tab.classList.toggle('dirty', dirty)
  close.setAttribute('aria-label', `关闭 ${doc.name}${dirty ? '（未保存）' : ''}`)
  if (doc === active) document.title = `${doc.name} - 稿纸`
}

function placeTabIndicator(animate) {
  if (active) moveIndicator($('tabs').querySelector('.indicator'), active.tab, animate)
  renderTabFades()
}

const TAB_FADE = 28

/** 标签放不下时，让还有内容的那一侧渐隐，提示可以滚动。 */
function renderTabFades() {
  const tabs = $('tabs')
  const hiddenRight = tabs.scrollWidth - tabs.clientWidth - tabs.scrollLeft
  tabs.style.setProperty('--fade-left', `${Math.min(TAB_FADE, tabs.scrollLeft)}px`)
  tabs.style.setProperty('--fade-right', `${Math.min(TAB_FADE, Math.max(0, hiddenRight))}px`)
}

function activate(doc, animate = false) {
  closeMenu()
  if (doc !== active) {
    if (active?.reading) active.readerScroll = $('reader').scrollTop
    active?.tab.firstChild.removeAttribute('aria-current')
    active = doc
    doc.tab.firstChild.setAttribute('aria-current', 'true')
    editor.show(doc)
    renderMode()
    doc.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    placeTabIndicator(animate)
    renderTab(doc)
    renderStatus()
    scheduleDrafts()
  }
  focusContent()
}

function newDocument() {
  const names = new Set(docs.map((doc) => doc.name))
  let name = UNTITLED
  for (let i = 2; names.has(name); i++) name = `${UNTITLED} ${i}`
  const doc = createBlank(name)
  addDocument(doc)
  activate(doc)
}

async function closeDocument(doc) {
  if (isDirty(doc)) {
    activate(doc)
    const choice = await confirmDialog({
      title: `保存对“${doc.name}”的更改？`,
      message: '不保存的话，这些更改会丢失。',
      actions: [
        { id: 'discard', label: '不保存', kind: 'danger' },
        { id: 'cancel', label: '取消' },
        { id: 'save', label: '保存', kind: 'primary' },
      ],
    })
    if (choice === 'cancel' || (choice === 'save' && !(await save(doc)))) return focusContent()
  }
  const index = docs.indexOf(doc)
  if (index < 0) return
  docs.splice(index, 1)
  doc.tab.remove()
  if (!docs.length) newDocument()
  else if (doc === active) activate(docs[Math.min(index, docs.length - 1)])
  placeTabIndicator(false)
  scheduleDrafts()
}

function cycleTabs(step) {
  activate(docs.at((docs.indexOf(active) + step) % docs.length), true)
}

// —— Markdown 阅读模式 ——

const modeSwitch = segmented({
  label: '显示方式',
  value: 'edit',
  options: [{ id: 'edit', label: '编辑' }, { id: 'read', label: '阅读' }],
  onChange: (mode) => setReading(mode === 'read'),
})
modeSwitch.title = 'Ctrl+E'

const canRead = (doc) => doc.language === MARKDOWN

const focusContent = () => (active.reading ? $('reader') : editor.view).focus()

function setReading(reading) {
  if (reading === active.reading || !canRead(active)) return
  Object.assign(active, { reading, readerScroll: null })
  renderMode()
  scheduleDrafts()
  focusContent()
}

/** 让切换按钮、阅读页与当前文档一致。阅读页盖在编辑区上面，编辑位置因此不会丢。 */
const renderMode = attempt(async () => {
  const doc = active
  if (!canRead(doc)) doc.reading = false
  $('mode').hidden = !canRead(doc)
  if (canRead(doc)) modeSwitch.setValue(doc.reading ? 'read' : 'edit')
  $('editor').inert = doc.reading
  $('reader').hidden = !doc.reading
  renderStatus()
  if (!doc.reading) return
  const { renderMarkdown } = await import('./reader.js')
  // 加载期间可能已换到别的标签页或切回编辑。
  if (doc !== active || !doc.reading) return
  const reader = $('reader')
  renderMarkdown(reader, doc.content.toString(), copyCode)
  const { scrollTop, scrollHeight, clientHeight } = editor.view.scrollDOM
  const progress = scrollTop / Math.max(1, scrollHeight - clientHeight)
  reader.scrollTop = doc.readerScroll ?? progress * (reader.scrollHeight - reader.clientHeight)
})

const openReaderLink = attempt(async (event) => {
  const href = event.target.closest('a')?.getAttribute('href')
  if (href == null) return
  // 不能让链接把软件自己的页面换掉。
  event.preventDefault()
  if (/^(https?:|mailto:)/i.test(href)) return platform.openLink(href)
  if (!href.startsWith('#')) throw new Error('暂不支持打开指向本地文件的链接。')
  const { scrollToHeading } = await import('./reader.js')
  scrollToHeading($('reader'), href)
})

/** 查找在原文里进行，阅读时先切回编辑。 */
function startSearch(withReplace) {
  setReading(false)
  openSearch(editor.view, withReplace)
}

// —— 文件 ——

const loadLanguage = attempt(async (doc, name) => {
  try {
    await editor.setLanguage(doc, name)
  } catch (cause) {
    throw new Error(`无法加载 ${name} 的语法高亮，已按纯文本显示。`, { cause })
  }
})

function openAll(files) {
  if (!files.length) return
  const blank = docs.length === 1 && isPristine(docs[0]) ? docs[0] : null
  let last
  for (const file of files) {
    const opened = file.path && docs.find((doc) => doc.path === file.path)
    if (opened) {
      last = opened
      continue
    }
    const { doc, mixedEol } = openDocument(file)
    addDocument(doc)
    last = doc
    if (doc.lossy) toast(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
    else if (mixedEol) toast(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
  }
  activate(last)
  if (blank) closeDocument(blank)
}

const openFiles = attempt(async () => openAll(await platform.openFiles()))
const openDropped = attempt(async (files) => openAll(await platform.readFiles(files)))

/** 返回是否真的存好了，关闭标签页前要靠它判断。 */
const save = attempt(async (doc, saveAs = false) => {
  if (doc.lossy) throw new Error('这个文件的编码无法识别，保存会损坏原文件。请先在右下角更换编码。')
  const pending = snapshot(doc)
  const name = doc.path || doc.bytes || /\.\w+$/.test(doc.name) ? doc.name : `${doc.name}.txt`
  const target = await platform.saveFile({ name, path: doc.path, bytes: pending.bytes, saveAs })
  if (!target) return false
  const language = doc.language
  markSaved(doc, pending, target)
  if (doc.language !== language) loadLanguage(doc, doc.language)
  if (doc === active) renderMode()
  renderTab(doc)
  renderStatus()
  scheduleDrafts()
  return true
})

// —— 草稿与偏好 ——

async function saveDrafts() {
  clearTimeout(draftTimer)
  // 只读的无法识别文件没有可丢的改动，不进草稿。
  const kept = docs.filter((doc) => !doc.lossy)
  try {
    await platform.store('drafts', { docs: kept.map(toDraft), active: kept.indexOf(active) })
    draftFailed = false
  } catch (error) {
    console.error(error)
    if (!draftFailed) toast('内容太大，无法自动保留草稿，请及时保存文件。')
    draftFailed = true
  }
}

function scheduleDrafts() {
  clearTimeout(draftTimer)
  draftTimer = setTimeout(saveDrafts, DRAFT_DELAY)
}

async function restoreDrafts() {
  const drafts = await platform.load('drafts')
  if (!drafts?.docs.length) return newDocument()
  for (const draft of drafts.docs) addDocument(fromDraft(draft))
  activate(docs[drafts.active] ?? docs[0])
}

function setPreference(key, value) {
  preferences[key] = value
  applyPreferences()
  attempt(() => platform.store('preferences', preferences))()
}

function applyPreferences() {
  document.documentElement.dataset.theme = preferences.theme
  document.documentElement.style.setProperty('--font-size', `${preferences.fontSize}px`)
  editor.setPreferences(preferences)
  editor.view.requestMeasure()
}

function zoom(step) {
  const size = step ? preferences.fontSize + step : FONT.default
  setPreference('fontSize', Math.min(FONT.max, Math.max(FONT.min, size)))
}

// —— 状态栏与菜单 ——

function renderStatus() {
  const { doc, selection } = active.state
  const line = doc.lineAt(selection.main.head)
  const selected = selection.ranges.reduce((sum, range) => sum + range.to - range.from, 0)
  $('position').hidden = active.reading
  $('position').textContent = `第 ${line.number} 行，第 ${selection.main.head - line.from + 1} 列`
  $('count').textContent = selected ? `已选 ${selected} 个字符` : `${doc.length} 个字符`
  setStatusButton('language', '语言', active.language ?? PLAIN_TEXT)
  setStatusButton('encoding', '编码', labelOf(ENCODINGS, active.encoding))
  setStatusButton('eol', '换行符', labelOf(LINE_ENDINGS, active.eol))
}

function setStatusButton(id, label, value) {
  $(id).textContent = value
  $(id).setAttribute('aria-label', `${label}：${value}`)
}

function openLanguageMenu({ currentTarget }) {
  const doc = active
  const choose = (name) => {
    doc.languagePinned = true
    loadLanguage(doc, name)
    renderMode()
    scheduleDrafts()
  }
  const items = [{ label: PLAIN_TEXT, checked: !doc.language, run: () => choose(null) }]
  for (const { name } of languages) items.push({ label: name, checked: doc.language === name, run: () => choose(name) })
  openMenu(currentTarget, items, { filter: '搜索语言' })
}

/** 改编码或换行符后刷新未保存标记。 */
function changeFormat(doc, change) {
  Object.assign(doc, change)
  renderTab(doc)
  renderStatus()
  scheduleDrafts()
}

function openEncodingMenu({ currentTarget }) {
  const doc = active
  const reopen = (encoding) => {
    reopenWithEncoding(doc, encoding)
    editor.load(doc)
    loadLanguage(doc, doc.language)
    renderMode()
    changeFormat(doc, {})
    if (doc.lossy) toast('这种编码也无法正确读取，文件仍为只读。')
  }
  const items = []
  if (!doc.lossy) {
    items.push({ heading: '保存时使用' })
    for (const { id, label } of ENCODINGS) {
      items.push({ label, checked: doc.encoding === id, run: () => changeFormat(doc, { encoding: id }) })
    }
  }
  if (doc.bytes && !isDirty(doc)) {
    items.push({ heading: '显示乱码时，重新读取为' })
    for (const { id, label } of ENCODINGS) {
      items.push({ label, checked: false, disabled: doc.encoding === id, run: () => reopen(id) })
    }
  }
  openMenu(currentTarget, items)
}

function openEolMenu({ currentTarget }) {
  const doc = active
  openMenu(currentTarget, LINE_ENDINGS.map(({ id, label, hint }) => (
    { label, hint, checked: doc.eol === id, disabled: doc.lossy, run: () => changeFormat(doc, { eol: id }) }
  )))
}

function fontStepper() {
  const value = el('output', { textContent: preferences.fontSize })
  const step = (text, label, amount) =>
    el('button', {
      textContent: text,
      aria: { label },
      onclick: () => {
        zoom(amount)
        value.textContent = preferences.fontSize
      },
    })
  return el('div', { className: 'stepper' }, step('−', '减小字号', -1), value, step('+', '增大字号', 1))
}

const menuRow = (label, control) => el('div', { className: 'menu-row' }, el('span', { textContent: label }), control)

function openMainMenu({ currentTarget }) {
  openMenu(currentTarget, [
    { label: '新建', hint: 'Ctrl+N', run: newDocument },
    { label: '打开…', hint: 'Ctrl+O', run: openFiles },
    { label: '保存', hint: 'Ctrl+S', run: () => save(active) },
    { label: '另存为…', hint: 'Ctrl+Shift+S', run: () => save(active, true) },
    'separator',
    { label: '查找', hint: 'Ctrl+F', run: () => startSearch(false) },
    { label: '替换', hint: 'Ctrl+H', run: () => startSearch(true) },
    'separator',
    { label: '阅读模式', hint: 'Ctrl+E', checked: active.reading, disabled: !canRead(active), run: () => setReading(!active.reading) },
    { label: '自动换行', checked: preferences.wrap, run: () => setPreference('wrap', !preferences.wrap) },
    { label: '显示行号', checked: preferences.lineNumbers, run: () => setPreference('lineNumbers', !preferences.lineNumbers) },
    'separator',
    menuRow('字号', fontStepper()),
    menuRow('外观', segmented({
      label: '外观',
      value: preferences.theme,
      options: [{ id: 'system', label: '跟随系统' }, { id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }],
      onChange: (theme) => setPreference('theme', theme),
    })),
  ])
}

// —— 快捷键与启动 ——

const SHORTCUTS = {
  n: newDocument,
  t: newDocument,
  o: openFiles,
  s: () => save(active),
  'shift+s': () => save(active, true),
  w: () => closeDocument(active),
  e: () => setReading(!active.reading),
  f: () => startSearch(false),
  h: () => startSearch(true),
  tab: () => cycleTabs(1),
  'shift+tab': () => cycleTabs(-1),
  '=': () => zoom(1),
  'shift++': () => zoom(1),
  '-': () => zoom(-1),
  0: () => zoom(0),
}

window.addEventListener('keydown', (event) => {
  // 带 Alt 的组合留给输入法和 AltGr 键盘。
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return
  const run = SHORTCUTS[`${event.shiftKey ? 'shift+' : ''}${event.key.toLowerCase()}`]
  if (!run) return
  event.preventDefault()
  event.stopPropagation()
  if (document.querySelector('dialog[open]')) return
  closeMenu()
  run()
}, true)

window.addEventListener('dragover', (event) => {
  if (event.dataTransfer.types.includes('Files')) event.preventDefault()
}, true)
window.addEventListener('drop', (event) => {
  if (!event.dataTransfer.files.length) return
  // 抢在编辑区之前处理，否则文件内容会被插进正文。
  event.preventDefault()
  event.stopPropagation()
  openDropped(event.dataTransfer.files)
}, true)

window.addEventListener('pagehide', saveDrafts)
window.addEventListener('beforeunload', (event) => {
  saveDrafts()
  if (draftFailed && docs.some(isDirty)) event.preventDefault()
})

for (const button of document.querySelectorAll('[data-icon]')) button.innerHTML = icon(button.dataset.icon)
$('new').onclick = newDocument
$('open').onclick = openFiles
$('tabs').onscroll = renderTabFades
$('tabs').onwheel = ({ deltaX, deltaY }) => $('tabs').scrollBy({ left: deltaX || deltaY })
new ResizeObserver(renderTabFades).observe($('tabs'))
$('menu').onclick = openMainMenu
$('language').onclick = openLanguageMenu
$('encoding').onclick = openEncodingMenu
$('eol').onclick = openEolMenu
$('window-controls').hidden = !platform.windowControls.visible
$('window-controls').onclick = ({ target }) => platform.windowControls[target.closest('button')?.dataset.action]?.()

$('mode').append(modeSwitch)
$('reader').onclick = openReaderLink
$('reader').onauxclick = openReaderLink

applyPreferences()
await restoreDrafts()
document.fonts.ready.then(() => placeTabIndicator(false))
