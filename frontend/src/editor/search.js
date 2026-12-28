// 本模块负责查找替换面板，查找逻辑全部交给 CodeMirror。
import {
  SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel,
  replaceAll, replaceNext, search, setSearchQuery,
} from '@codemirror/search'
import { runScopeHandlers } from '@codemirror/view'
import { el, icon } from '../ui/dom.js'

const MAX_COUNT = 999
let replaceVisible = false

const iconButton = (name, label, onclick) => {
  const button = el('button', { className: 'icon-button', title: label, onclick, aria: { label } })
  button.innerHTML = icon(name)
  return button
}

function createPanel(view) {
  const field = (label, props) => el('input', { placeholder: label, spellcheck: false, oninput: commit, aria: { label }, ...props })
  const find = field('查找')
  // CodeMirror 靠这个属性找到该聚焦的输入框。
  find.setAttribute('main-field', 'true')
  const replacement = field('替换为')
  const count = el('span', { className: 'search-count', aria: { live: 'polite' } })
  const toggle = (text, label) => {
    const button = el('button', { className: 'search-toggle', textContent: text, title: label, aria: { label, pressed: 'false' } })
    button.onclick = () => {
      button.setAttribute('aria-pressed', button.ariaPressed !== 'true')
      commit()
    }
    return button
  }
  const caseSensitive = toggle('Aa', '区分大小写')
  const wholeWord = toggle('ab', '全词匹配')
  const regexp = toggle('.*', '正则表达式')
  const replaceRow = el(
    'div',
    { className: 'search-row' },
    el('div', { className: 'search-field' }, replacement),
    el('button', { className: 'button', textContent: '替换', onclick: () => replaceNext(view) }),
    el('button', { className: 'button', textContent: '全部替换', onclick: () => replaceAll(view) }),
  )
  const dom = el(
    'div',
    { className: 'search', role: 'search' },
    el(
      'div',
      { className: 'search-row' },
      el('div', { className: 'search-field' }, find, count, caseSensitive, wholeWord, regexp),
      iconButton('up', '上一个', () => findPrevious(view)),
      iconButton('down', '下一个', () => findNext(view)),
      iconButton('close', '关闭查找', () => closeSearchPanel(view)),
    ),
    replaceRow,
  )

  function commit() {
    const query = new SearchQuery({
      search: find.value,
      replace: replacement.value,
      caseSensitive: caseSensitive.ariaPressed === 'true',
      wholeWord: wholeWord.ariaPressed === 'true',
      regexp: regexp.ariaPressed === 'true',
      // 普通查找按字面匹配，避免把输入的 \n 当成换行。
      literal: regexp.ariaPressed !== 'true',
    })
    if (!query.eq(getSearchQuery(view.state))) view.dispatch({ effects: setSearchQuery.of(query) })
  }

  function show(state) {
    const query = getSearchQuery(state)
    if (find.value !== query.search) find.value = query.search
    if (replacement.value !== query.replace) replacement.value = query.replace
    caseSensitive.setAttribute('aria-pressed', query.caseSensitive)
    wholeWord.setAttribute('aria-pressed', query.wholeWord)
    regexp.setAttribute('aria-pressed', query.regexp)
    replaceRow.hidden = !replaceVisible || state.readOnly
    count.textContent = describeMatches(state, query)
  }

  dom.onkeydown = (event) => {
    if (runScopeHandlers(view, event, 'search-panel')) event.preventDefault()
    else if (event.key === 'Enter' && event.target === find) {
      event.preventDefault()
      ;(event.shiftKey ? findPrevious : findNext)(view)
    } else if (event.key === 'Enter' && event.target === replacement) {
      event.preventDefault()
      replaceNext(view)
    }
  }

  show(view.state)
  return {
    dom,
    top: true,
    mount: () => find.select(),
    update: (update) => {
      const queryChanged = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setSearchQuery)))
      if (update.docChanged || update.selectionSet || queryChanged) show(update.state)
    },
  }
}

function describeMatches(state, query) {
  if (!query.search) return ''
  if (!query.valid) return '表达式有误'
  const { from, to } = state.selection.main
  const cursor = query.getCursor(state)
  let total = 0
  let current = 0
  for (let match = cursor.next(); !match.done; match = cursor.next()) {
    if (++total > MAX_COUNT) return `${MAX_COUNT}+`
    if (match.value.from === from && match.value.to === to) current = total
  }
  if (!total) return '无结果'
  return current ? `${current}/${total}` : `${total}`
}

export const searchPanel = () => search({ top: true, createPanel })

/** 打开查找；withReplace 为真时连替换一起显示。 */
export function openSearch(view, withReplace) {
  replaceVisible = withReplace
  openSearchPanel(view)
  // 面板可能早已打开，补发一次当前条件，让替换行按新状态显示。
  view.dispatch({ effects: setSearchQuery.of(getSearchQuery(view.state)) })
}
