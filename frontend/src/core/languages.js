// 本模块负责按文件名选择语法高亮；新增后缀或语言都加在这里。
import { LanguageDescription, LanguageSupport, StreamLanguage } from '@codemirror/language'
import { languages as bundled } from '@codemirror/language-data'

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

// 自带的 Markdown 不认任务清单和表格，代码块也不上色，这里换成完整配置。
const markdown = LanguageDescription.of({
  name: MARKDOWN,
  extensions: ['md', 'markdown', 'mkd', 'mdx'],
  async load() {
    const { markdown, markdownLanguage } = await import('@codemirror/lang-markdown')
    return markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage })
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
