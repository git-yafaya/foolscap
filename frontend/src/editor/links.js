// 本模块为编辑区提供 Ctrl+Click 打开链接及按住 Ctrl 悬停反馈，支持 Markdown 行内/引用/自动链接与裸 URL，且不干扰非链接处的 Ctrl 多光标。
import { syntaxTree } from '@codemirror/language'
import { StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin } from '@codemirror/view'

const MAX_SCAN_HALF_WINDOW = 1024
const MAX_REF_SCAN_LINES = 5000
const MAX_REF_SCAN_DOC_LENGTH = 2_000_000

const FENCE_OPEN_RE = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/
const FENCE_CLOSE_RE = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/
const REF_DEF_LINE_RE = /^[ \t]{0,3}\[([^\]\r\n]+)\]:[ \t]*(?:<([^>\r\n]+)>|([^\s<>]+))/
const AUTOLINK_RE = /<((?:https?:\/\/|mailto:|file:\/\/\/)[^<>\s]+)>/gi
const BARE_URL_RE = /https?:\/\/[^\s<>"'`。，；！？、：（）【】《》“”‘’\u3000]+/gi
const TRAILING_PUNCT_RE = /[.,;:!?'")\]。，；！？、：）】》”’]$/
// Markdown 中紧跟在裸 URL 后的加粗、删除线标记与表格竖线不属于地址。
const MARKDOWN_URL_SPLIT_RE = /\*\*|~~|\|/
const ASCII_ALNUM_RE = /[A-Za-z0-9]/

const setHoveredLinkEffect = StateEffect.define()
const hoverMark = Decoration.mark({ class: 'cm-ctrl-link-hover' })

/** 规范化 CommonMark 引用链接标签：折叠内部空白并转小写。 */
function normalizeRefLabel(label) {
  return String(label ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** 收集单行内全部反引号行内代码区间，避免把代码里的 `[a](b)` 误识别为 Markdown 链接。 */
function collectInlineCodeRanges(line) {
  const ranges = []
  let i = 0
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 2
      continue
    }
    if (line[i] !== '`') {
      i++
      continue
    }
    let ticks = 1
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++
    const delim = '`'.repeat(ticks)
    let close = line.indexOf(delim, i + ticks)
    while (close !== -1) {
      if (line[close - 1] !== '`' && line[close + ticks] !== '`') break
      close = line.indexOf(delim, close + 1)
    }
    if (close !== -1) {
      ranges.push([i, close + ticks])
      i = close + ticks
    } else {
      i += ticks
    }
  }
  return ranges
}

const insideAnyRange = (pos, ranges) => ranges.some(([a, b]) => pos >= a && pos < b)
const overlapsAnyRange = (from, to, ranges) => ranges.some(([a, b]) => from < b && to > a)

/** 统计行内 URL 之前尚未闭合的 Markdown `_` 强调标记数量（忽略标识符内部的下划线）。 */
function countUnclosedUnderscores(prefix) {
  let open = 0
  for (const match of prefix.matchAll(/_+/g)) {
    const start = match.index
    const len = match[0].length
    const end = start + len
    if (start > 0 && prefix[start - 1] === '\\') continue
    const before = start > 0 ? prefix[start - 1] : ''
    const after = end < prefix.length ? prefix[end] : 'h'
    if (ASCII_ALNUM_RE.test(before) && ASCII_ALNUM_RE.test(after)) continue
    const canClose = before !== '' && !/\s/.test(before)
    const canOpen = !/\s/.test(after)
    if (canClose && open > 0) {
      open = Math.max(0, open - len)
    } else if (canOpen) {
      open += len
    }
  }
  return open
}

/** 裁剪裸 URL 尾部的常见中英文标点与 Markdown 强调/表格标记，同时保留成对平衡的 `(...)` 与 `[...]`（如维基百科 URL）。 */
function trimBareUrl(raw, { markdown = false, prefix = '' } = {}) {
  let url = markdown ? raw.split(MARKDOWN_URL_SPLIT_RE, 1)[0] : raw
  let openUnderscores = markdown ? countUnclosedUnderscores(prefix) : 0
  while (url.length > 0) {
    const before = url
    while (url.length > 0 && TRAILING_PUNCT_RE.test(url)) {
      const last = url[url.length - 1]
      if (last === ')') {
        const opens = (url.match(/\(/g) ?? []).length
        const closes = (url.match(/\)/g) ?? []).length
        if (closes <= opens) break
      } else if (last === ']') {
        const opens = (url.match(/\[/g) ?? []).length
        const closes = (url.match(/\]/g) ?? []).length
        if (closes <= opens) break
      }
      url = url.slice(0, -1)
    }
    if (markdown && url.length > 0) {
      const last = url[url.length - 1]
      if (last === '*' || last === '~') {
        url = url.slice(0, -1)
      } else if (last === '_' && openUnderscores > 0) {
        url = url.slice(0, -1)
        openUnderscores--
      }
    }
    if (url === before) break
  }
  return url
}

/** 解析 Markdown 行内链接的目标括号 `(...)`，支持 `<含空格路径>`、嵌套圆括号与可选标题。 */
function parseInlineDestination(line, openParen) {
  const len = line.length
  let i = openParen + 1
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++
  if (i >= len) return null

  let href = ''
  if (line[i] === '<') {
    let j = i + 1
    let buf = ''
    while (j < len && line[j] !== '>') {
      if (line[j] === '\\' && j + 1 < len) {
        buf += line[j + 1]
        j += 2
        continue
      }
      if (line[j] === '<') return null
      buf += line[j]
      j++
    }
    if (j >= len || line[j] !== '>') return null
    href = buf.trim()
    i = j + 1
  } else {
    let j = i
    let depth = 0
    let buf = ''
    while (j < len) {
      const ch = line[j]
      if (ch === '\\' && j + 1 < len) {
        buf += line[j + 1]
        j += 2
        continue
      }
      if (ch === ' ' || ch === '\t') break
      if (ch === '(') {
        depth++
        buf += ch
        j++
        continue
      }
      if (ch === ')') {
        if (depth === 0) break
        depth--
        buf += ch
        j++
        continue
      }
      buf += ch
      j++
    }
    if (depth !== 0) return null
    href = buf.trim()
    i = j
  }

  if (!href) return null
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++
  if (i < len && line[i] === ')') {
    return { href, closeParen: i }
  }

  // 允许目标后附带可选标题："title" / 'title' / (title)
  if (i < len && (line[i] === '"' || line[i] === "'" || line[i] === '(')) {
    const closeCh = line[i] === '(' ? ')' : line[i]
    i++
    while (i < len && line[i] !== closeCh) {
      if (line[i] === '\\' && i + 1 < len) i += 2
      else i++
    }
    if (i >= len || line[i] !== closeCh) return null
    i++
    while (i < len && (line[i] === ' ' || line[i] === '\t')) i++
    if (i < len && line[i] === ')') {
      return { href, closeParen: i }
    }
  }
  return null
}

/** 扫描单行内 `[...]` 的配对闭方括号位置（跳过转义与行内代码）。 */
function findMatchingBracket(line, openIdx) {
  let depth = 1
  let i = openIdx + 1
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 2
      continue
    }
    if (line[i] === '`') {
      let ticks = 1
      while (i + ticks < line.length && line[i + ticks] === '`') ticks++
      const close = line.indexOf('`'.repeat(ticks), i + ticks)
      i = close !== -1 ? close + ticks : i + ticks
      continue
    }
    if (line[i] === '[') depth++
    else if (line[i] === ']') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

/** 在文档中按需查找 Markdown 引用链接定义 `[id]: url`（跳过围栏代码块并限制扫描规模，绝不调 toString）。 */
export function findReferenceDefinition(doc, refId) {
  const target = normalizeRefLabel(refId)
  if (!doc || !target) return null
  if (typeof doc.length === 'number' && doc.length > MAX_REF_SCAN_DOC_LENGTH) return null

  let openFence = null
  let scanned = 0
  const lines = typeof doc.iterLines === 'function' ? doc.iterLines() : String(doc).split(/\r?\n/)

  for (const line of lines) {
    if (++scanned > MAX_REF_SCAN_LINES) break
    if (openFence) {
      const close = FENCE_CLOSE_RE.exec(line)
      if (close && close[1][0] === openFence.char && close[1].length >= openFence.len) {
        openFence = null
      }
      continue
    }
    const open = FENCE_OPEN_RE.exec(line)
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      openFence = { char: open[1][0], len: open[1].length }
      continue
    }
    const def = REF_DEF_LINE_RE.exec(line)
    if (!def) continue
    if (normalizeRefLabel(def[1]) === target) {
      return (def[2] ?? def[3] ?? '').trim() || null
    }
  }
  return null
}

/**
 * 在单行文本中查找覆盖指定行内偏移 offset 的链接（返回 `{ from, to, href, kind }`，偏移相对行首）。
 * Markdown 模式下支持 `[text](url)`、`![alt](url)`、`[text][ref]`/`[text][]`/`[ref]`、`[id]: url`、`<url>` 与裸 URL；
 * 非 Markdown 模式下仅识别 `<url>` 与裸 `http(s)://` URL，避免把代码中的 `fn[k](x)` 误判为 Markdown 链接。
 */
export function findLinkAtOffset(lineText, offset, { markdown = true, resolveRef = null } = {}) {
  if (typeof lineText !== 'string' || !lineText.length) return null
  if (!Number.isFinite(offset) || offset < 0 || offset > lineText.length) return null

  const links = []
  const covered = []
  const addLink = (from, to, href, kind) => {
    if (!href || to <= from) return
    links.push({ from, to, href, kind })
    covered.push([from, to])
  }

  if (markdown) {
    // 1. 引用定义行 `[id]: url`：直接点击目标 URL 即可打开
    const defMatch = REF_DEF_LINE_RE.exec(lineText)
    if (defMatch) {
      const dest = (defMatch[2] ?? defMatch[3] ?? '').trim()
      if (dest) {
        const colonIdx = lineText.indexOf(']:')
        const destStart = lineText.indexOf(dest, colonIdx + 2)
        if (destStart >= 0) {
          addLink(destStart, destStart + dest.length, dest, 'ref-def')
        }
      }
    }

    // 2. Markdown 行内链接 `[label](url)` / `![alt](url)` 与引用链接 `[label][ref]` / `[label][]` / `[ref]`
    const codeRanges = collectInlineCodeRanges(lineText)
    let i = 0
    while (i < lineText.length) {
      if (lineText[i] === '\\' && i + 1 < lineText.length) {
        i += 2
        continue
      }
      if (insideAnyRange(i, codeRanges)) {
        i++
        continue
      }
      const isImage = lineText[i] === '!' && lineText[i + 1] === '['
      const openBracket = isImage ? i + 1 : lineText[i] === '[' ? i : -1
      if (openBracket < 0) {
        i++
        continue
      }
      const closeBracket = findMatchingBracket(lineText, openBracket)
      if (closeBracket < 0) {
        i = openBracket + 1
        continue
      }
      const linkStart = isImage ? i : openBracket
      const nextIdx = closeBracket + 1

      // 2a. 行内链接 `[label](dest)`
      if (lineText[nextIdx] === '(') {
        const parsed = parseInlineDestination(lineText, nextIdx)
        if (parsed) {
          addLink(linkStart, parsed.closeParen + 1, parsed.href, isImage ? 'image' : 'inline')
          i = parsed.closeParen + 1
          continue
        }
      }

      // 2b. 引用链接 `[label][ref]` / `[label][]` / `[ref]`（仅在命中当前偏移且存在定义时解析）
      if (typeof resolveRef === 'function') {
        if (lineText[nextIdx] === '[') {
          const refClose = findMatchingBracket(lineText, nextIdx)
          if (refClose > nextIdx) {
            const linkEnd = refClose + 1
            if (offset >= linkStart && offset <= linkEnd) {
              const refText = lineText.slice(nextIdx + 1, refClose)
              const labelText = lineText.slice(openBracket + 1, closeBracket)
              const resolved = resolveRef(refText.trim() ? refText : labelText)
              if (resolved) {
                addLink(linkStart, linkEnd, resolved, 'reference')
                i = linkEnd
                continue
              }
            }
          }
        } else if (lineText[nextIdx] !== ':' && offset >= linkStart && offset <= nextIdx) {
          const labelText = lineText.slice(openBracket + 1, closeBracket)
          // 排除任务清单复选框 `[ ]` / `[x]`
          if (labelText.trim() && !/^[ xX]$/.test(labelText)) {
            const resolved = resolveRef(labelText)
            if (resolved) {
              addLink(linkStart, nextIdx, resolved, 'reference')
              i = nextIdx
              continue
            }
          }
        }
      }

      i = openBracket + 1
    }
  }

  // 3. 自动链接 `<https://...>` / `<mailto:...>` / `<file:///...>`
  AUTOLINK_RE.lastIndex = 0
  let autoMatch
  while ((autoMatch = AUTOLINK_RE.exec(lineText)) !== null) {
    const from = autoMatch.index
    const to = from + autoMatch[0].length
    if (!overlapsAnyRange(from, to, covered)) {
      addLink(from, to, autoMatch[1], 'autolink')
    }
  }

  // 4. 裸 URL `http://...` / `https://...`
  BARE_URL_RE.lastIndex = 0
  let urlMatch
  while ((urlMatch = BARE_URL_RE.exec(lineText)) !== null) {
    const cleaned = trimBareUrl(urlMatch[0], {
      markdown,
      prefix: markdown ? lineText.slice(0, urlMatch.index) : '',
    })
    const from = urlMatch.index
    const to = from + cleaned.length
    if (cleaned && !overlapsAnyRange(from, to, covered)) {
      addLink(from, to, cleaned, 'url')
    }
  }

  // 优先命中严格包含 `from <= offset < to` 的区间，其次容忍落在最后一个字符右半边的 `offset === to`。
  for (const item of links) {
    if (offset >= item.from && offset < item.to) return item
  }
  for (const item of links) {
    if (offset === item.to) return item
  }
  return null
}

/** 在 CodeMirror Text 或文档中查找覆盖绝对字符偏移 pos 的链接，超长单行仅扫描局部窗口保证 O(1) 响应。 */
export function findLinkInDoc(doc, pos, { markdown = true } = {}) {
  if (!doc || !Number.isFinite(pos) || pos < 0 || pos > doc.length) return null
  const line = doc.lineAt(pos)
  const localOffset = pos - line.from

  let sliceStart = 0
  let sliceText = line.text
  if (line.length > MAX_SCAN_HALF_WINDOW * 2) {
    sliceStart = Math.max(0, localOffset - MAX_SCAN_HALF_WINDOW)
    const sliceEnd = Math.min(line.length, localOffset + MAX_SCAN_HALF_WINDOW)
    sliceText = line.text.slice(sliceStart, sliceEnd)
  }

  const hit = findLinkAtOffset(sliceText, localOffset - sliceStart, {
    markdown,
    resolveRef: markdown ? (refId) => findReferenceDefinition(doc, refId) : null,
  })
  if (!hit) return null
  return {
    from: line.from + sliceStart + hit.from,
    to: line.from + sliceStart + hit.to,
    href: hit.href,
    kind: hit.kind,
  }
}

/** 判断鼠标事件是否满足编辑区 Ctrl+Click 打开链接的条件（排除组合键多选、非左键及输入法组字态）。 */
export function isCtrlLinkEvent(event, composing = false) {
  if (!event || composing) return false
  return Boolean((event.ctrlKey || event.metaKey) && event.button === 0 && !event.shiftKey && !event.altKey)
}

const hoveredLinkField = StateField.define({
  create: () => null,
  update(value, tr) {
    if (tr.docChanged) return null
    for (const effect of tr.effects) {
      if (effect.is(setHoveredLinkEffect)) return effect.value
    }
    return value
  },
  provide: (field) =>
    EditorView.decorations.from(field, (range) =>
      range && range.to > range.from ? Decoration.set([hoverMark.range(range.from, range.to)]) : Decoration.none,
    ),
})

/** 判断指定偏移在语法树中是否位于围栏代码块或行内代码内，避免将代码里的 `fn[k](x)` 误识别为 Markdown 链接。 */
function isInCodeNode(state, pos) {
  const tree = syntaxTree(state)
  if (!tree.length || pos > tree.length) return false
  for (let node = tree.resolveInner(pos, 0); node; node = node.parent) {
    if (node.name === 'FencedCode' || node.name === 'CodeText' || node.name === 'InlineCode') return true
  }
  return false
}

/** 创建编辑区 Ctrl+Click 打开链接扩展：按住 Ctrl 悬停显示可点击下划线，点击时打开链接且不新增多光标。 */
export function editorLinks({ onOpenLink, isMarkdown = () => true } = {}) {
  const linkAtCoords = (view, x, y) => {
    const pos = view.posAtCoords({ x, y })
    if (pos == null) return null
    const useMarkdown = Boolean(isMarkdown()) && !isInCodeNode(view.state, pos)
    const hit = findLinkInDoc(view.state.doc, pos, { markdown: useMarkdown })
    if (!hit) return null
    // 当指针落在链接右侧边缘之外（pos === hit.to）时，核对坐标是否仍在最后一个字符范围内。
    if (pos === hit.to && hit.to > hit.from) {
      const lastCharCoords = view.coordsAtPos(hit.to - 1)
      if (lastCharCoords && x > lastCharCoords.right) return null
    }
    if (pos === hit.from) {
      const firstCharCoords = view.coordsAtPos(hit.from)
      if (firstCharCoords && x < firstCharCoords.left) return null
    }
    return hit
  }

  const plugin = ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.view = view
        this.lastPointer = null
        this.pendingClick = null

        this.onKeyDown = (event) => {
          if ((event.key === 'Control' || event.key === 'Meta') && !event.shiftKey && !event.altKey && this.lastPointer) {
            this.updateHover(this.lastPointer.x, this.lastPointer.y, true)
          }
        }
        this.onKeyUp = (event) => {
          if (event.key === 'Control' || event.key === 'Meta') {
            this.clearHover()
          }
        }
        this.onBlur = () => {
          this.pendingClick = null
          this.lastPointer = null
          this.clearHover()
        }

        if (typeof window !== 'undefined') {
          window.addEventListener('keydown', this.onKeyDown)
          window.addEventListener('keyup', this.onKeyUp)
          window.addEventListener('blur', this.onBlur)
        }
      }

      setHover(next) {
        const current = this.view.state.field(hoveredLinkField, false) ?? null
        if (current?.from === next?.from && current?.to === next?.to) return
        this.view.dispatch({ effects: setHoveredLinkEffect.of(next) })
      }

      clearHover() {
        this.setHover(null)
      }

      updateHover(x, y, modifierActive) {
        if (!modifierActive || this.view.composing || this.view.compositionStarted) {
          this.clearHover()
          return
        }
        const hit = linkAtCoords(this.view, x, y)
        this.setHover(hit ? { from: hit.from, to: hit.to } : null)
      }

      destroy() {
        if (typeof window !== 'undefined') {
          window.removeEventListener('keydown', this.onKeyDown)
          window.removeEventListener('keyup', this.onKeyUp)
          window.removeEventListener('blur', this.onBlur)
        }
      }
    },
    {
      eventHandlers: {
        mousemove(event) {
          this.lastPointer = { x: event.clientX, y: event.clientY }
          const active = Boolean((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey)
          this.updateHover(event.clientX, event.clientY, active)
        },
        mouseleave() {
          this.lastPointer = null
          this.pendingClick = null
          this.clearHover()
        },
        mousedown(event, view) {
          if (!isCtrlLinkEvent(event, view.composing || view.compositionStarted)) {
            this.pendingClick = null
            return false
          }
          const hit = linkAtCoords(view, event.clientX, event.clientY)
          if (!hit) {
            this.pendingClick = null
            return false
          }
          // 拦截默认 mousedown，阻止 CodeMirror allowMultipleSelections 添加多余光标。
          event.preventDefault()
          event.stopPropagation()
          this.pendingClick = hit
          return true
        },
        mouseup(event, view) {
          if (!this.pendingClick) return false
          const expected = this.pendingClick
          this.pendingClick = null
          if (event.button !== 0 || view.composing || view.compositionStarted) return false
          const hit = linkAtCoords(view, event.clientX, event.clientY)
          if (!hit || hit.href !== expected.href) return false
          event.preventDefault()
          this.clearHover()
          onOpenLink?.(hit.href, { from: hit.from, to: hit.to, kind: hit.kind })
          return true
        },
      },
    },
  )

  return [hoveredLinkField, plugin]
}
