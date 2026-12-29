// 本模块负责查找替换面板；大文件下采用零拷贝行迭代、分块多行查找、结果缓存与时间预算防止卡顿与内存暴涨。
import {
  SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel,
  replaceAll, replaceNext, search, setSearchQuery,
} from '@codemirror/search'
import { EditorSelection, Prec } from '@codemirror/state'
import { EditorView, keymap, runScopeHandlers } from '@codemirror/view'
import { el, icon } from '../ui/dom.js'

const MAX_COUNT = 999
const DEBOUNCE_DOC_LENGTH = 1_000_000
const DEBOUNCE_DELAY_MS = 180
const LARGE_DOC_LENGTH = 2_000_000
const CHUNK_SIZE = 131_072
const MEGA_LINE_LENGTH = CHUNK_SIZE * 4
const COUNT_BUDGET_MS = 15
const BUDGET_CHECK_MASK = 255

let replaceVisible = false
// 以 state.doc 为弱键缓存匹配结果，关闭百兆大标签页后绝不强引用 Text 树，确保 GC 立即回收内存。
const matchCache = new WeakMap()

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 判断字面查找词是否不含大小写差异（如纯中文、数字、符号），可安全走原生精确匹配快路径。 */
export function isCaselessLiteral(text) {
  return typeof text === 'string' && text.length > 0 && text.toLowerCase() === text.toUpperCase()
}

/** 生成用于匹配计数缓存的查询键。 */
function queryCacheKey(query) {
  return `${query.search}\0${query.caseSensitive ? 1 : 0}\0${query.wholeWord ? 1 : 0}\0${query.regexp ? 1 : 0}\0${query.literal ? 1 : 0}`
}

/** 在按起始偏移升序排列的匹配区间中二分查找当前选区序号（从 1 开始，未命中返回 0）。 */
function findMatchIndex(offsets, from, to) {
  let lo = 0
  let hi = offsets.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const item = offsets[mid]
    if (item.from === from) return item.to === to ? mid + 1 : 0
    if (item.from < from) lo = mid + 1
    else hi = mid - 1
  }
  return 0
}

/** 在单个字符串内收集全部非重叠字面匹配偏移。 */
function collectInString(text, baseOffset, needle, exact, regex, offsets, maxMatches) {
  const len = needle.length
  let lastEnd = baseOffset
  if (exact) {
    let idx = text.indexOf(needle)
    while (idx !== -1) {
      const from = baseOffset + idx
      const to = from + len
      offsets.push({ from, to })
      lastEnd = to
      if (offsets.length > maxMatches) return { lastEnd, capped: true }
      idx = text.indexOf(needle, idx + len)
    }
    return { lastEnd, capped: false }
  }

  regex.lastIndex = 0
  for (let m = regex.exec(text); m; m = regex.exec(text)) {
    const from = baseOffset + m.index
    const to = from + m[0].length
    offsets.push({ from, to })
    lastEnd = to
    if (offsets.length > maxMatches) return { lastEnd, capped: true }
  }
  return { lastEnd, capped: false }
}

/** 在单个字符串内查找第一个字面匹配。 */
function findFirstInString(text, baseOffset, needle, exact, singleRegex) {
  if (exact) {
    const idx = text.indexOf(needle)
    return idx === -1 ? null : { from: baseOffset + idx, to: baseOffset + idx + needle.length }
  }
  const m = singleRegex.exec(text)
  return m ? { from: baseOffset + m.index, to: baseOffset + m.index + m[0].length } : null
}

/** 在单个字符串内查找最后一个字面匹配（先用快速单次测试跳过无命中行）。 */
function findLastInString(text, baseOffset, needle, exact, singleRegex, globalRegex) {
  if (exact) {
    const idx = text.lastIndexOf(needle)
    return idx === -1 ? null : { from: baseOffset + idx, to: baseOffset + idx + needle.length }
  }
  if (!singleRegex.test(text)) return null
  globalRegex.lastIndex = 0
  let found = null
  for (let m = globalRegex.exec(text); m; m = globalRegex.exec(text)) {
    found = { from: baseOffset + m.index, to: baseOffset + m.index + m[0].length }
  }
  return found
}

/** 零拷贝行迭代或分块前向字面查找，支持回绕文档开头；无全量字符串分配，适用于百兆大文件。 */
export function findLiteralNext(doc, needle, caseSensitive, startOffset) {
  const docLen = doc.length
  const len = needle.length
  if (!len || !docLen) return null
  const exact = caseSensitive || isCaselessLiteral(needle)
  const singleRegex = exact ? null : new RegExp(escapeRegExp(needle), 'i')
  const multiLine = needle.includes('\n')
  const overlap = len - 1

  const scanRange = (rangeStart, rangeEnd) => {
    if (rangeStart >= rangeEnd) return null
    if (!multiLine) {
      const iter = doc.iterRange(rangeStart, rangeEnd)
      let pos = rangeStart
      while (!iter.next().done) {
        const val = iter.value
        if (!iter.lineBreak && val.length >= len) {
          const hit = findFirstInString(val, pos, needle, exact, singleRegex)
          if (hit) return hit
        }
        pos += val.length
      }
      return null
    }

    const step = Math.max(CHUNK_SIZE, len * 2)
    let pos = rangeStart
    while (pos < rangeEnd) {
      const end = Math.min(rangeEnd, pos + step)
      const chunk = doc.sliceString(pos, end)
      const hit = findFirstInString(chunk, pos, needle, exact, singleRegex)
      if (hit) return hit
      if (end >= rangeEnd) break
      pos = end - overlap
    }
    return null
  }

  const clamped = Math.max(0, Math.min(docLen, startOffset))
  const forward = scanRange(clamped, docLen)
  if (forward) return forward
  if (clamped > 0) {
    const wrapEnd = Math.min(docLen, clamped + overlap)
    const wrapped = scanRange(0, wrapEnd)
    if (wrapped && wrapped.from < clamped) return wrapped
  }
  return null
}

/** 零拷贝行迭代或分块后向字面查找，支持回绕文档末尾；无全量字符串分配，适用于百兆大文件。 */
export function findLiteralPrevious(doc, needle, caseSensitive, endOffset) {
  const docLen = doc.length
  const len = needle.length
  if (!len || !docLen) return null
  const exact = caseSensitive || isCaselessLiteral(needle)
  const singleRegex = exact ? null : new RegExp(escapeRegExp(needle), 'i')
  const globalRegex = exact ? null : new RegExp(escapeRegExp(needle), 'gi')
  const multiLine = needle.includes('\n')
  const overlap = len - 1

  const scanBack = (rangeStart, rangeEnd) => {
    if (rangeStart >= rangeEnd) return null
    if (!multiLine) {
      const iter = doc.iterRange(rangeEnd, rangeStart)
      let pos = rangeEnd
      while (!iter.next().done) {
        const val = iter.value
        pos -= val.length
        if (!iter.lineBreak && val.length >= len) {
          const hit = findLastInString(val, pos, needle, exact, singleRegex, globalRegex)
          if (hit) return hit
        }
      }
      return null
    }

    const step = Math.max(CHUNK_SIZE, len * 2)
    let end = rangeEnd
    while (end > rangeStart) {
      const start = Math.max(rangeStart, end - step)
      const chunk = doc.sliceString(start, end)
      const hit = findLastInString(chunk, start, needle, exact, singleRegex, globalRegex)
      if (hit) return hit
      if (start <= rangeStart) break
      end = start + overlap
    }
    return null
  }

  const clamped = Math.max(0, Math.min(docLen, endOffset))
  if (clamped > 0) {
    const backward = scanBack(0, clamped)
    if (backward) return backward
  }
  if (clamped < docLen) {
    const wrapStart = Math.max(0, clamped - overlap)
    const wrapped = scanBack(wrapStart, docLen)
    if (wrapped && wrapped.to > clamped) return wrapped
  }
  return null
}

const canUseFastLiteral = (state, query) =>
  state.doc.length > LARGE_DOC_LENGTH && Boolean(query.search) && !query.regexp && !query.wholeWord

/** 跳转到下一处匹配：大文件纯字面查询走零拷贝快路径，其余交给 CodeMirror 原生查找。 */
export function searchNext(view) {
  const query = getSearchQuery(view.state)
  if (!canUseFastLiteral(view.state, query)) return findNext(view)
  const match = findLiteralNext(view.state.doc, query.search, query.caseSensitive, view.state.selection.main.to)
  if (!match) return false
  view.dispatch({
    selection: EditorSelection.range(match.from, match.to),
    effects: EditorView.scrollIntoView(match.from, { y: 'center' }),
    userEvent: 'select.search',
  })
  return true
}

/** 跳转到上一处匹配：大文件纯字面查询走零拷贝快路径，其余交给 CodeMirror 原生查找。 */
export function searchPrevious(view) {
  const query = getSearchQuery(view.state)
  if (!canUseFastLiteral(view.state, query)) return findPrevious(view)
  const match = findLiteralPrevious(view.state.doc, query.search, query.caseSensitive, view.state.selection.main.from)
  if (!match) return false
  view.dispatch({
    selection: EditorSelection.range(match.from, match.to),
    effects: EditorView.scrollIntoView(match.from, { y: 'center' }),
    userEvent: 'select.search',
  })
  return true
}

/** 统计当前查询的匹配区间并弱缓存；大文件强制遵守 15 ms 时间预算避免阻塞界面。 */
function computeMatchSummary(state, query) {
  const key = queryCacheKey(query)
  const cached = matchCache.get(state.doc)
  if (cached && cached.key === key) {
    return cached
  }

  const offsets = []
  let capped = false
  let timedOut = false
  const isLarge = state.doc.length > LARGE_DOC_LENGTH

  if (isLarge && !query.regexp && !query.wholeWord) {
    const needle = query.search
    const len = needle.length
    const exact = query.caseSensitive || isCaselessLiteral(needle)
    const globalRegex = exact ? null : new RegExp(escapeRegExp(needle), 'gi')
    const started = now()

    if (!needle.includes('\n')) {
      const iter = state.doc.iterRange(0, state.doc.length)
      const step = Math.max(CHUNK_SIZE, len * 2)
      const overlap = len - 1
      let pos = 0
      let linesChecked = 0
      while (!iter.next().done) {
        if ((++linesChecked & BUDGET_CHECK_MASK) === 0 && now() - started > COUNT_BUDGET_MS) {
          timedOut = true
          break
        }
        const val = iter.value
        if (!iter.lineBreak && val.length >= len) {
          if (val.length <= MEGA_LINE_LENGTH) {
            const res = collectInString(val, pos, needle, exact, globalRegex, offsets, MAX_COUNT)
            if (res.capped) {
              capped = true
              offsets.length = MAX_COUNT
              break
            }
          } else {
            // 极端超长单行（如 100 MiB 无换行文件）分段扫描以严格遵守时间预算。
            let local = 0
            while (local < val.length) {
              if (now() - started > COUNT_BUDGET_MS) {
                timedOut = true
                break
              }
              const localEnd = Math.min(val.length, local + step)
              const slice = val.slice(local, localEnd)
              const res = collectInString(slice, pos + local, needle, exact, globalRegex, offsets, MAX_COUNT)
              if (res.capped) {
                capped = true
                offsets.length = MAX_COUNT
                break
              }
              if (localEnd >= val.length) break
              local = Math.max(res.lastEnd - pos, localEnd - overlap)
            }
            if (capped || timedOut) break
          }
        }
        pos += val.length
      }
    } else {
      const docLen = state.doc.length
      const step = Math.max(CHUNK_SIZE, len * 2)
      const overlap = len - 1
      let pos = 0
      while (pos < docLen) {
        if (now() - started > COUNT_BUDGET_MS) {
          timedOut = true
          break
        }
        const end = Math.min(docLen, pos + step)
        const chunk = state.doc.sliceString(pos, end)
        const res = collectInString(chunk, pos, needle, exact, globalRegex, offsets, MAX_COUNT)
        if (res.capped) {
          capped = true
          offsets.length = MAX_COUNT
          break
        }
        if (end >= docLen) break
        pos = Math.max(res.lastEnd, end - overlap)
      }
    }
  } else {
    const cursor = query.getCursor(state)
    const started = isLarge ? now() : 0
    for (let match = cursor.next(); !match.done; match = cursor.next()) {
      if (offsets.length >= MAX_COUNT) {
        capped = true
        break
      }
      offsets.push({ from: match.value.from, to: match.value.to })
      if (isLarge && now() - started > COUNT_BUDGET_MS) {
        timedOut = true
        break
      }
    }
  }

  const entry = { key, offsets, capped, timedOut }
  matchCache.set(state.doc, entry)
  return entry
}

/** 计算查找计数文本（如 "3/12"、"999+"、"回车查找"、"无结果"）。 */
export function describeMatches(state, query) {
  if (!query.search) return ''
  if (!query.valid) return '表达式有误'
  const summary = computeMatchSummary(state, query)
  if (summary.timedOut) return summary.offsets.length ? `${summary.offsets.length}+` : '回车查找'
  if (summary.capped) return `${MAX_COUNT}+`
  if (!summary.offsets.length) return '无结果'
  const { from, to } = state.selection.main
  const current = findMatchIndex(summary.offsets, from, to)
  return current ? `${current}/${summary.offsets.length}` : `${summary.offsets.length}`
}

const iconButton = (name, label, onclick) => {
  const button = el('button', { className: 'icon-button', title: label, onclick, aria: { label } })
  button.innerHTML = icon(name)
  return button
}

function createPanel(view) {
  let debounceTimer = null
  const initialQuery = getSearchQuery(view.state)
  // 独立记录用户的“区分大小写”偏好，使纯中文等无大小写查询可以静默走原生精确匹配而不误亮 Aa 按钮。
  let userCaseSensitive =
    initialQuery.caseSensitive && (initialQuery.regexp || !isCaselessLiteral(initialQuery.search))

  const clearDebounce = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
  }

  const scheduleCommit = () => {
    clearDebounce()
    if (view.state.doc.length > DEBOUNCE_DOC_LENGTH) {
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        commit()
      }, DEBOUNCE_DELAY_MS)
      return
    }
    commit()
  }

  const flushCommit = () => {
    clearDebounce()
    commit()
  }

  const field = (label, props) => el('input', { placeholder: label, spellcheck: false, oninput: scheduleCommit, aria: { label }, ...props })
  const find = field('查找')
  // CodeMirror 靠这个属性找到该聚焦的输入框。
  find.setAttribute('main-field', 'true')
  const replacement = field('替换为')
  const count = el('span', { className: 'search-count', aria: { live: 'polite' } })
  const toggle = (text, label, onToggle) => {
    const button = el('button', { className: 'search-toggle', textContent: text, title: label, aria: { label, pressed: 'false' } })
    button.onclick = () => {
      const next = button.getAttribute('aria-pressed') !== 'true'
      button.setAttribute('aria-pressed', String(next))
      onToggle?.(next)
      flushCommit()
    }
    return button
  }
  const caseSensitive = toggle('Aa', '区分大小写', (next) => { userCaseSensitive = next })
  const wholeWord = toggle('ab', '全词匹配')
  const regexp = toggle('.*', '正则表达式')
  const replaceRow = el(
    'div',
    { className: 'search-row' },
    el('div', { className: 'search-field' }, replacement),
    el('button', { className: 'button', textContent: '替换', onclick: () => { flushCommit(); replaceNext(view) } }),
    el('button', { className: 'button', textContent: '全部替换', onclick: () => { flushCommit(); replaceAll(view) } }),
  )
  const dom = el(
    'div',
    { className: 'search', role: 'search' },
    el(
      'div',
      { className: 'search-row' },
      el('div', { className: 'search-field' }, find, count, caseSensitive, wholeWord, regexp),
      iconButton('up', '上一个', () => { flushCommit(); searchPrevious(view) }),
      iconButton('down', '下一个', () => { flushCommit(); searchNext(view) }),
      iconButton('close', '关闭查找', () => { clearDebounce(); closeSearchPanel(view) }),
    ),
    replaceRow,
  )

  function commit() {
    const isRegexp = regexp.getAttribute('aria-pressed') === 'true'
    const isWholeWord = wholeWord.getAttribute('aria-pressed') === 'true'
    const effectiveCaseSensitive = userCaseSensitive || (!isRegexp && isCaselessLiteral(find.value))
    const query = new SearchQuery({
      search: find.value,
      replace: replacement.value,
      caseSensitive: effectiveCaseSensitive,
      wholeWord: isWholeWord,
      regexp: isRegexp,
      // 普通查找按字面匹配，避免把输入的 \n 当成换行。
      literal: !isRegexp,
    })
    if (!query.eq(getSearchQuery(view.state))) view.dispatch({ effects: setSearchQuery.of(query) })
  }

  function show(state) {
    const query = getSearchQuery(state)
    if (find.value !== query.search) find.value = query.search
    if (replacement.value !== query.replace) replacement.value = query.replace
    if (query.regexp || !isCaselessLiteral(query.search)) {
      userCaseSensitive = query.caseSensitive
    }
    caseSensitive.setAttribute('aria-pressed', String(userCaseSensitive))
    wholeWord.setAttribute('aria-pressed', String(query.wholeWord))
    regexp.setAttribute('aria-pressed', String(query.regexp))
    replaceRow.hidden = !replaceVisible || state.readOnly
    count.textContent = describeMatches(state, query)
  }

  dom.onkeydown = (event) => {
    if (event.key === 'F3') flushCommit()
    if (runScopeHandlers(view, event, 'search-panel')) event.preventDefault()
    else if (event.key === 'Enter' && event.target === find) {
      event.preventDefault()
      flushCommit()
      ;(event.shiftKey ? searchPrevious : searchNext)(view)
    } else if (event.key === 'Enter' && event.target === replacement) {
      event.preventDefault()
      flushCommit()
      replaceNext(view)
    }
  }

  show(view.state)
  return {
    dom,
    top: true,
    mount: () => find.select(),
    destroy: () => clearDebounce(),
    update: (update) => {
      const queryChanged = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setSearchQuery)))
      if (update.docChanged || update.selectionSet || queryChanged) show(update.state)
    },
  }
}

export const searchPanel = () => [
  search({ top: true, createPanel }),
  Prec.high(
    keymap.of([
      { key: 'F3', run: searchNext, shift: searchPrevious, scope: 'editor search-panel', preventDefault: true },
    ]),
  ),
]

/** 打开查找；withReplace 为真时连替换一起显示。 */
export function openSearch(view, withReplace) {
  replaceVisible = withReplace
  openSearchPanel(view)
  // 面板可能早已打开，补发一次当前条件，让替换行按新状态显示。
  view.dispatch({ effects: setSearchQuery.of(getSearchQuery(view.state)) })
}
