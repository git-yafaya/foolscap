// 本模块负责按文件名选择语法高亮；新增后缀或语言都加在这里。
import { insertNewlineAndIndent } from '@codemirror/commands'
import { LanguageDescription, LanguageSupport, StreamLanguage } from '@codemirror/language'
import { languages as bundled } from '@codemirror/language-data'
import { Prec } from '@codemirror/state'
import { keymap } from '@codemirror/view'

/** 现成语言包没有批处理，这里补一个只管上色的简单版本。 */
const batch = StreamLanguage.define({
  name: 'batch',
  token(stream) {
    if (stream.sol()) {
      stream.eatSpace()
      if (stream.match(/^(@?rem\b|::).*/i)) return 'comment'
      if (stream.match(/^:[^\s:]+/)) return 'labelName'
    }
    if (stream.match(/^"[^"]*"?/)) return 'string'
    if (stream.match(/^(%%?~?\w+%?|%[^%\s]+%|![^!\s]+!|%\*)/)) return 'variableName.special'
    if (stream.match(/^@?(if|else|not|exist|defined|errorlevel|for|in|do|goto|call|exit|set|setlocal|endlocal|echo|pause|start|shift|cd|copy|del|move|mkdir|rmdir|type|equ|neq|lss|leq|gtr|geq|nul)\b/i)) return 'keyword'
    if (stream.match(/^\d+\b/)) return 'number'
    if (!stream.match(/^\w+/)) stream.next()
    return null
  },
  languageData: { commentTokens: { line: 'rem ' } },
})

export const MARKDOWN = 'Markdown'

// 行尾只有“2024.”“1)”这类标记、后面没有空格，前面可以有引用符号或上层列表标记。
const BARE_ORDERED_MARKER_RE = /(?:^|[ \t>])\d+[.)]$/

/** 判断光标是否停在行尾，且前面正是没有空格的标记。 */
const isAfterBareMarker = (state, { empty, head }) => {
  const line = state.doc.lineAt(head)
  return empty && head === line.to && BARE_ORDERED_MARKER_RE.test(line.text)
}

/**
 * 包装自带的 Markdown 回车：标记后没有空格时按正文处理，避免把“2024.”当成空列表项删掉。
 * 先在副本里把末尾的点或括号换成等长字母，算出正文该如何换行，再把同一处改动用到原文。
 */
const keepBareMarkerOnEnter = (continueMarkup) => (view) => {
  const { state } = view
  const changes = state.selection.ranges
    .filter((range) => isAfterBareMarker(state, range))
    .map(({ head }) => ({ from: head - 1, to: head, insert: 'x' }))
  if (!changes.length) return continueMarkup(view)
  if (state.readOnly) return false
  const asText = state.update({ changes }).state
  const continued = continueMarkup({
    state: asText,
    dispatch: (tr) => view.dispatch(state.update({
      changes: tr.changes,
      selection: tr.newSelection,
      scrollIntoView: true,
      userEvent: 'input',
    })),
  })
  return continued || insertNewlineAndIndent(view)
}

/** 包装自带的 Markdown 退格：标记后没有空格时交给默认退格，只删一个字符。 */
const keepBareMarkerOnBackspace = (deleteMarkup) => (view) =>
  !view.state.selection.ranges.some((range) => isAfterBareMarker(view.state, range)) && deleteMarkup(view)

// 自带的 Markdown 不认任务清单和表格，代码块也不上色，这里换成完整配置。
const markdown = LanguageDescription.of({
  name: MARKDOWN,
  extensions: ['md', 'markdown', 'mkd', 'mdx'],
  async load() {
    const { deleteMarkupBackward, insertNewlineContinueMarkup, markdown, markdownLanguage } =
      await import('@codemirror/lang-markdown')
    const support = markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage, addKeymap: false })
    // 按键与优先级同自带的 markdownKeymap，只多一层对无空格标记的保护。
    const keys = Prec.high(keymap.of([
      { key: 'Enter', run: keepBareMarkerOnEnter(insertNewlineContinueMarkup) },
      { key: 'Backspace', run: keepBareMarkerOnBackspace(deleteMarkupBackward) },
    ]))
    return new LanguageSupport(support.language, [support.support, keys])
  },
})

export const languages = [
  ...bundled.filter((language) => language.name !== MARKDOWN),
  markdown,
  LanguageDescription.of({
    name: 'Batch',
    alias: ['bat', 'cmd'],
    extensions: ['bat', 'cmd'],
    support: new LanguageSupport(batch),
  }),
].sort((a, b) => a.name.localeCompare(b.name, 'en'))

export const findLanguage = (name) => languages.find((language) => language.name === name) ?? null

/** 覆盖 @codemirror/language-data 中首项非常用后缀或空后缀表的语言，确保默认保存后缀符合习惯。 */
export const PREFERRED_EXTENSIONS = {
  Python: 'py',
  LaTeX: 'tex',
  APL: 'apl',
  Brainfuck: 'bf',
  'Common Lisp': 'lisp',
  Fortran: 'f90',
  NSIS: 'nsi',
  Pascal: 'pas',
  SystemVerilog: 'sv',
  XQuery: 'xq',
  Mathematica: 'wl',
  Cypher: 'cypher',
  'MariaDB SQL': 'sql',
  'MS SQL': 'sql',
  MySQL: 'sql',
  PostgreSQL: 'sql',
  SQLite: 'sql',
  'Angular Template': 'html',
  HTTP: 'http',
  sTeX: 'tex',
  Nginx: 'conf',
  Asterisk: 'conf',
  EBNF: 'ebnf',
  Esper: 'epl',
  FCL: 'fcl',
  'RPM Changes': 'changes',
  TiddlyWiki: 'tid',
}

const EXTRA_EXTENSIONS = {
  XML: ['xaml', 'csproj', 'vcxproj', 'vbproj', 'props', 'targets', 'config', 'resx', 'plist', 'manifest', 'rss'],
  JSON: ['jsonc', 'json5', 'webmanifest', 'code-workspace'],
  'Properties files': ['conf', 'cfg', 'env', 'editorconfig', 'gitconfig', 'reg', 'inf', 'url', 'desktop'],
  Shell: ['zsh', 'bashrc', 'zshrc', 'profile'],
}

const extraByExtension = new Map(
  Object.entries(EXTRA_EXTENSIONS).flatMap(([name, extensions]) => extensions.map((ext) => [ext, name])),
)

/** 按文件名匹配语言，不认识时返回 null，按纯文本处理。 */
export function matchLanguage(filename) {
  // Windows 上常见 .JSON 这类大写后缀，原样匹配不到时再按小写找一次。
  const lower = filename.toLowerCase()
  return (
    LanguageDescription.matchFilename(languages, filename) ??
    LanguageDescription.matchFilename(languages, lower) ??
    findLanguage(extraByExtension.get(/\.([^.]+)$/.exec(lower)?.[1]))
  )
}

/** 按代码块开头写的语言匹配，既认 python 这类名称，也认 py 这类后缀。 */
export function matchCodeLanguage(name) {
  return name ? LanguageDescription.matchLanguageName(languages, name, false) ?? matchLanguage(`.${name}`) : null
}

/** 返回指定语言保存时推荐的标准小写后缀（不含点）；纯文本或无标准后缀语言回退为 txt。 */
export function preferredExtension(languageName) {
  if (!languageName) return 'txt'
  if (Object.hasOwn(PREFERRED_EXTENSIONS, languageName)) return PREFERRED_EXTENSIONS[languageName]
  const exts = findLanguage(languageName)?.extensions ?? []
  const clean = exts
    .map((ext) => String(ext ?? '').trim().replace(/^\.+/, ''))
    .filter(Boolean)
  const lowerMatch = clean.find((ext) => /^[a-z0-9][a-z0-9_-]*$/.test(ext))
  if (lowerMatch) return lowerMatch
  return clean[0] ? clean[0].toLowerCase() : 'txt'
}

/** 判断文件名后缀是否已与目标语言一致（不区分大小写，兼容同语言多后缀与 SQL 方言）。 */
export function doesFilenameMatchLanguage(filename, languageName) {
  const name = String(filename ?? '').trim()
  if (!name) return false
  if (languageName === null || languageName === undefined || languageName === '') {
    return matchLanguage(name) === null
  }
  if (matchLanguage(name)?.name === languageName) return true
  const ext = preferredExtension(languageName)
  return Boolean(ext) && name.toLowerCase().endsWith(`.${ext.toLowerCase()}`)
}

/** 安全替换文件名末尾后缀；保留 .env 等前导点文件名，无后缀时直接追加 .ext。 */
export function replaceFilenameExtension(filename, ext) {
  const cleanExt = String(ext ?? '').trim().replace(/^\.+/, '')
  const name = String(filename ?? '').trim()
  if (!name || !cleanExt) return name
  const dot = name.lastIndexOf('.')
  // 仅当点号前存在非点主体字符且后缀为常规扩展名字符时才替换，避免误截 .env 或版本号空格文本。
  if (dot > 0 && name.slice(0, dot).replace(/\.+$/, '').length > 0) {
    const tail = name.slice(dot + 1)
    if (!tail) return `${name}${cleanExt}`
    if (/^[a-zA-Z0-9_-]+$/.test(tail)) return `${name.slice(0, dot)}.${cleanExt}`
  }
  return `${name}.${cleanExt}`
}
