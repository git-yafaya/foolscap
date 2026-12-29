// 本模块统一识别 YAML Frontmatter 并基于 Marked GFM 词法结果精确定位任务复选框偏移，保证阅读编号与源码写回完全一致且保留原换行符。
import { Marked } from 'marked'

const FM_OPEN_RE = /^---[ \t]*\r?\n/
const FM_CLOSE_RE = /^---[ \t]*$/
const FM_KEY_RE = /^(?!---[ \t]*$)(?!-[ \t])[^\s#:][^:\r\n]*:(?:[ \t](.*)|[ \t]*)$/
const FM_COMMENT_RE = /^[ \t]*#/
const FM_INDENT_RE = /^[ \t]+\S/
const FM_SEQ_RE = /^-[ \t]+\S/

const LIST_ITEM_BULLET_RE = /^([ \t]*(?:[-*+]|\d{1,9}[.)]))([ \t]*)(.*)$/
const LIST_ITEM_TASK_PREFIX_RE = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)(\[[ xX]\])(?=[ \t]|$)/
const CHECKBOX_TOKEN_RE = /^\[[ xX]\][ \t]*/
const VALID_CHECKBOX_RE = /^\[[ xX]\]$/
const BLOCKQUOTE_START_RE = /^[ ]{0,3}>/

const gfmMarked = new Marked({ gfm: true })

/** 严格识别位于全文首行的 YAML Frontmatter，普通分隔线（---）不会误判。 */
export function matchFrontmatter(source) {
  const text = String(source ?? '')
  const open = FM_OPEN_RE.exec(text)
  if (!open) return ''

  let pos = open[0].length
  let lineIndex = 0
  let hasKey = false
  let allowZeroIndentSeq = false

  while (pos <= text.length) {
    let lineEnd = text.indexOf('\n', pos)
    let nextPos
    if (lineEnd === -1) {
      lineEnd = text.length
      nextPos = text.length + 1
    } else {
      nextPos = lineEnd + 1
      if (lineEnd > pos && text[lineEnd - 1] === '\r') lineEnd -= 1
    }

    const line = text.slice(pos, lineEnd)
    if (FM_CLOSE_RE.test(line)) {
      if (!hasKey) return ''
      return text.slice(0, Math.min(nextPos, text.length))
    }

    if (line.trim() === '') {
      // 首行即空行，说明是普通水平分隔线 ---，不是 YAML 头部。
      if (lineIndex === 0) return ''
      lineIndex++
      pos = nextPos
      continue
    }

    if (FM_COMMENT_RE.test(line)) {
      lineIndex++
      pos = nextPos
      continue
    }

    const keyMatch = FM_KEY_RE.exec(line)
    if (keyMatch) {
      hasKey = true
      allowZeroIndentSeq = !keyMatch[1] || keyMatch[1].trim() === ''
      lineIndex++
      pos = nextPos
      continue
    }

    if (hasKey && (FM_INDENT_RE.test(line) || (allowZeroIndentSeq && FM_SEQ_RE.test(line)))) {
      lineIndex++
      pos = nextPos
      continue
    }

    return ''
  }

  return ''
}

/** 剥离全文首行的有效 YAML Frontmatter，保留其余 Markdown 文本不变。 */
export function stripFrontmatter(source) {
  const text = String(source ?? '')
  const fm = matchFrontmatter(text)
  return fm ? text.slice(fm.length) : text
}

/** 将 Markdown 片段的 CRLF/CR 规整为 LF（与 Marked 预处理一致），并保留逐字符原偏移映射表。 */
function normalizeWithMap(source, startOffset) {
  const out = []
  const map = []
  for (let i = startOffset; i < source.length; i++) {
    const ch = source[i]
    if (ch === '\r') {
      out.push('\n')
      map.push(i)
      if (source[i + 1] === '\n') i++
    } else {
      out.push(ch)
      map.push(i)
    }
  }
  map.push(source.length)
  return { text: out.join(''), map }
}

/** 计算字符串自指定起始列起占用的 CommonMark 视觉列宽（制表符按 4 列对齐）。 */
function visualWidth(str, startCol = 0) {
  let col = startCol
  for (let i = 0; i < str.length; i++) {
    col += str[i] === '\t' ? 4 - (col % 4) : 1
  }
  return col - startCol
}

/** 从行首剥离最多 targetCols 列视觉缩进，保留剩余文本及其原偏移映射。 */
function stripColumnsFromLine(line, lineBaseOffset, targetCols, parentMap, outChars, outMap) {
  let col = 0
  let i = 0
  while (i < line.length && col < targetCols) {
    const ch = line[i]
    if (ch === ' ') {
      col += 1
      i += 1
    } else if (ch === '\t') {
      const step = 4 - (col % 4)
      if (col + step <= targetCols) {
        col += step
        i += 1
      } else {
        // 制表符跨过缩进边界时，把多出的虚拟空格映射回该制表符自身偏移。
        const leftover = col + step - targetCols
        const srcIdx = parentMap[lineBaseOffset + i]
        for (let k = 0; k < leftover; k++) {
          outChars.push(' ')
          outMap.push(srcIdx)
        }
        col = targetCols
        i += 1
      }
    } else {
      break
    }
  }
  for (; i < line.length; i++) {
    outChars.push(line[i])
    outMap.push(parentMap[lineBaseOffset + i])
  }
}

/** 按 Marked 引用块规则剥离每行前缀 `>`，生成带精确原偏移映射的内层文本。 */
function stripBlockquoteWithMap(raw, parentMap, baseLocalOffset) {
  const outChars = []
  const outMap = []
  const lines = raw.split('\n')
  let localPos = 0

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]
    const lineOffset = baseLocalOffset + localPos
    if (BLOCKQUOTE_START_RE.test(line)) {
      const gtIdx = line.indexOf('>')
      let col = visualWidth(line.slice(0, gtIdx + 1), 0)
      let start = gtIdx + 1
      if (line[start] === ' ') {
        start += 1
      } else if (line[start] === '\t') {
        const step = 4 - (col % 4)
        const srcIdx = parentMap[lineOffset + start]
        for (let k = 0; k < step - 1; k++) {
          outChars.push(' ')
          outMap.push(srcIdx)
        }
        start += 1
      }
      for (let i = start; i < line.length; i++) {
        outChars.push(line[i])
        outMap.push(parentMap[lineOffset + i])
      }
    } else {
      for (let i = 0; i < line.length; i++) {
        outChars.push(line[i])
        outMap.push(parentMap[lineOffset + i])
      }
    }
    if (li < lines.length - 1) {
      outChars.push('\n')
      outMap.push(parentMap[lineOffset + line.length])
    }
    localPos += line.length + 1
  }
  outMap.push(parentMap[baseLocalOffset + raw.length])
  return { text: outChars.join(''), map: outMap }
}

/** 按 Marked 列表项规则剥离首行标记与续行缩进，生成带精确原偏移映射的内层文本。 */
function stripListItemWithMap(raw, parentMap, baseLocalOffset) {
  const outChars = []
  const outMap = []
  const lines = raw.split('\n')
  const firstLine = lines[0] ?? ''
  const bulletMatch = LIST_ITEM_BULLET_RE.exec(firstLine)
  let contentIndent = 2

  if (bulletMatch) {
    const [, bullet, ws, rest] = bulletMatch
    const bulletCols = visualWidth(bullet, 0)
    const wsCols = visualWidth(ws, bulletCols)
    if (!rest) {
      contentIndent = bulletCols + 1
    } else if (wsCols > 4) {
      contentIndent = bulletCols + 1
      stripColumnsFromLine(firstLine, baseLocalOffset, contentIndent, parentMap, outChars, outMap)
    } else {
      contentIndent = bulletCols + wsCols
      const restStart = bullet.length + ws.length
      for (let i = restStart; i < firstLine.length; i++) {
        outChars.push(firstLine[i])
        outMap.push(parentMap[baseLocalOffset + i])
      }
    }
  } else {
    for (let i = 0; i < firstLine.length; i++) {
      outChars.push(firstLine[i])
      outMap.push(parentMap[baseLocalOffset + i])
    }
  }

  let localPos = firstLine.length + 1
  for (let li = 1; li < lines.length; li++) {
    outChars.push('\n')
    outMap.push(parentMap[baseLocalOffset + localPos - 1])
    const line = lines[li]
    stripColumnsFromLine(line, baseLocalOffset + localPos, contentIndent, parentMap, outChars, outMap)
    localPos += line.length + 1
  }
  outMap.push(parentMap[baseLocalOffset + raw.length])
  return { text: outChars.join(''), map: outMap }
}

/** 递归遍历 Marked 词法树，按渲染顺序收集全部 GFM 任务复选框的精确原文偏移。 */
function walkTaskTokens(tokens, text, map, baseOffset, source, tasks) {
  let cursor = 0
  for (const token of tokens) {
    if (!token) continue
    if (token.type === 'checkbox') {
      const cbMatch = CHECKBOX_TOKEN_RE.exec(text.slice(cursor))
      if (cbMatch) cursor += cbMatch[0].length
      continue
    }

    const raw = typeof token.raw === 'string' ? token.raw : ''
    let start = cursor
    if (raw) {
      const found = text.indexOf(raw, cursor)
      if (found !== -1) {
        start = found
        cursor = found + raw.length
      } else if (token.type === 'paragraph' || token.type === 'text') {
        const cbMatch = CHECKBOX_TOKEN_RE.exec(text.slice(cursor))
        if (cbMatch) {
          const stripped = raw.replace(CHECKBOX_TOKEN_RE, '')
          const afterCb = cursor + cbMatch[0].length
          const found2 = stripped ? text.indexOf(stripped, afterCb) : afterCb
          if (found2 !== -1) {
            start = cursor
            cursor = found2 + stripped.length
          }
        }
      }
    }

    if (token.type === 'blockquote' && Array.isArray(token.tokens) && raw) {
      const sub = stripBlockquoteWithMap(raw, map, baseOffset + start)
      walkTaskTokens(token.tokens, sub.text, sub.map, 0, source, tasks)
      continue
    }

    if (token.type === 'list' && Array.isArray(token.items) && raw) {
      let itemCursor = 0
      for (const item of token.items) {
        const itemRaw = typeof item.raw === 'string' ? item.raw : ''
        if (!itemRaw) continue
        const itemPos = raw.indexOf(itemRaw, itemCursor)
        if (itemPos === -1) continue
        itemCursor = itemPos + itemRaw.length
        const itemLocalStart = start + itemPos

        if (item.task) {
          const m = LIST_ITEM_TASK_PREFIX_RE.exec(itemRaw)
          if (m) {
            const openLocal = baseOffset + itemLocalStart + m[1].length
            const from = map[openLocal]
            const to = map[openLocal + 2] + 1
            if (to === from + 3 && VALID_CHECKBOX_RE.test(source.slice(from, to))) {
              tasks.push({ from, to, checked: Boolean(item.checked) })
            }
          }
        }

        if (Array.isArray(item.tokens) && item.tokens.length) {
          const sub = stripListItemWithMap(itemRaw, map, baseOffset + itemLocalStart)
          walkTaskTokens(item.tokens, sub.text, sub.map, 0, source, tasks)
        }
      }
    }
  }
}

/** 使用 Marked GFM 词法器提取源码中全部有效任务复选框的精确偏移与初始勾选态。 */
export function extractMarkdownTasks(source, { stripFrontmatter: allowFrontmatter = true, tokens: prelexed } = {}) {
  const text = String(source ?? '')
  const fmLen = allowFrontmatter ? matchFrontmatter(text).length : 0
  const { text: norm, map } = normalizeWithMap(text, fmLen)
  const tokens = prelexed ?? gfmMarked.lexer(norm)
  const tasks = []
  walkTaskTokens(tokens, norm, map, 0, text, tasks)
  return tasks
}

/**
 * 定位 Markdown 源码中第 taskIndex 个（从 0 开始）GFM 任务复选框的精确编辑区间 `{ from, to, insert }`。
 * 修改前严格校验目标切片仍为 `[ ]`/`[x]`/`[X]`，越界或失配时抛出明确中文错误。
 */
export function findMarkdownTaskEdit(source, taskIndex, checked, { stripFrontmatter: allowFrontmatter = true } = {}) {
  const text = String(source ?? '')
  if (!Number.isInteger(taskIndex) || taskIndex < 0) {
    throw new Error('无效的任务清单编号，无法修改原文档。')
  }
  const tasks = extractMarkdownTasks(text, { stripFrontmatter: allowFrontmatter })
  const target = tasks[taskIndex]
  if (!target) {
    throw new Error('无法定位要勾选的任务项，原文档内容可能已变化。')
  }
  const slice = text.slice(target.from, target.to)
  if (!VALID_CHECKBOX_RE.test(slice)) {
    throw new Error('原文档对应位置已不是任务复选框，已取消修改。')
  }
  return {
    from: target.from,
    to: target.to,
    insert: checked ? '[x]' : '[ ]',
  }
}

/**
 * 切换 Markdown 源码中第 taskIndex 个（从 0 开始）GFM 任务项的勾选状态。
 * 仅替换目标方括号内的单个字符，完整保留其余文本、缩进与 CRLF/LF 换行符；越界或非法序号返回原文不变。
 */
export function toggleMarkdownTask(source, taskIndex, checked, { stripFrontmatter: allowFrontmatter = true } = {}) {
  const text = String(source ?? '')
  if (!Number.isInteger(taskIndex) || taskIndex < 0) return text
  const tasks = extractMarkdownTasks(text, { stripFrontmatter: allowFrontmatter })
  const target = tasks[taskIndex]
  if (!target) return text
  const slice = text.slice(target.from, target.to)
  if (!VALID_CHECKBOX_RE.test(slice)) return text
  const insert = checked ? '[x]' : '[ ]'
  return text.slice(0, target.from) + insert + text.slice(target.to)
}
