// 本模块在 Markdown 源码中精确切换指定序号的 GFM 任务复选框，跳过 YAML 头部与围栏代码块并完整保留原换行符。

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/
const QUOTE_PREFIX_RE = /^[ \t]{0,3}>[ \t]?/
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/
const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/
const LIST_ITEM_RE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/
const TASK_ITEM_RE = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])(\][ \t]+\S)/

/** 剥离行首连续引用前缀（>），返回引用层级、剩余内容与前缀字符数。 */
function stripQuotes(line, maxDepth = Infinity) {
  let rest = line
  let depth = 0
  while (depth < maxDepth) {
    const match = rest.match(QUOTE_PREFIX_RE)
    if (!match) break
    depth += 1
    rest = rest.slice(match[0].length)
  }
  return { depth, rest, prefixLen: line.length - rest.length }
}

/** 计算行首空白对应的 CommonMark 缩进宽度（制表符按 4 列计）。 */
function indentWidth(line) {
  let width = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 4 - (width % 4)
    else break
  }
  return width
}

/**
 * 切换 Markdown 源码中第 taskIndex 个（从 0 开始）GFM 任务项的勾选状态。
 * 仅替换目标方括号内的单个字符，完整保留其余文本、缩进与 CRLF/LF 换行符。
 */
export function toggleMarkdownTask(source, taskIndex, checked) {
  const text = String(source ?? '')
  if (!Number.isInteger(taskIndex) || taskIndex < 0) return text

  const nextChar = checked ? 'x' : ' '
  const frontmatter = text.match(FRONTMATTER_RE)
  let pos = frontmatter ? frontmatter[0].length : 0

  let fence = null
  let inList = false
  let seen = 0

  while (pos < text.length) {
    let lineEnd = text.indexOf('\n', pos)
    let nextPos
    if (lineEnd === -1) {
      lineEnd = text.length
      nextPos = text.length
    } else {
      nextPos = lineEnd + 1
      if (lineEnd > pos && text[lineEnd - 1] === '\r') lineEnd -= 1
    }

    const line = text.slice(pos, lineEnd)
    const quoted = stripQuotes(line)

    if (fence) {
      if (quoted.depth >= fence.quoteDepth) {
        const inner = stripQuotes(line, fence.quoteDepth).rest
        const closeMatch = inner.match(FENCE_CLOSE_RE)
        if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.len) {
          fence = null
        }
        pos = nextPos
        continue
      }
      // 引用块提前结束时，其内部的围栏代码块随之关闭。
      fence = null
    }

    const rest = quoted.rest
    const isIndentedCode = !inList && indentWidth(rest) >= 4

    if (!isIndentedCode) {
      const openMatch = rest.match(FENCE_OPEN_RE)
      if (openMatch) {
        const marker = openMatch[2]
        const info = openMatch[3]
        if (!(marker[0] === '`' && info.includes('`'))) {
          fence = { char: marker[0], len: marker.length, quoteDepth: quoted.depth }
          pos = nextPos
          continue
        }
      }
    }

    if (rest.trim() === '') {
      pos = nextPos
      continue
    }

    if (!isIndentedCode && LIST_ITEM_RE.test(rest)) {
      inList = true
      const taskMatch = rest.match(TASK_ITEM_RE)
      if (taskMatch) {
        if (seen === taskIndex) {
          const charPos = pos + quoted.prefixLen + taskMatch[1].length
          return text.slice(0, charPos) + nextChar + text.slice(charPos + 1)
        }
        seen += 1
      }
    } else if (indentWidth(rest) < 4) {
      inList = false
    }

    pos = nextPos
  }

  return text
}
