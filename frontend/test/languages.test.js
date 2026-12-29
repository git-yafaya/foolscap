import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PREFERRED_EXTENSIONS,
  doesFilenameMatchLanguage,
  languages,
  preferredExtension,
  replaceFilenameExtension,
} from '../src/core/languages.js'

test('preferredExtension 覆盖易错语言、空后缀表语言、常规语言与纯文本', () => {
  const expected = {
    Python: 'py',
    Markdown: 'md',
    Lua: 'lua',
    'C++': 'cpp',
    'C#': 'cs',
    JavaScript: 'js',
    TypeScript: 'ts',
    HTML: 'html',
    YAML: 'yaml',
    Batch: 'bat',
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
    PostgreSQL: 'sql',
    MySQL: 'sql',
    SQLite: 'sql',
    'MS SQL': 'sql',
    'MariaDB SQL': 'sql',
    'Angular Template': 'html',
    HTTP: 'http',
    sTeX: 'tex',
    Nginx: 'conf',
    Asterisk: 'conf',
    Dockerfile: 'txt',
    未知语言: 'txt',
  }
  for (const [lang, ext] of Object.entries(expected)) {
    assert.equal(preferredExtension(lang), ext, lang)
  }
  assert.equal(preferredExtension(null), 'txt')
  assert.equal(preferredExtension(undefined), 'txt')
  assert.equal(preferredExtension(''), 'txt')

  // 全部内置语言均应返回合法小写无点后缀，绝不返回空值或 BUILD 这类非后缀词
  for (const lang of languages) {
    const ext = preferredExtension(lang.name)
    assert.match(ext, /^[a-z0-9][a-z0-9_-]*$/, `${lang.name} -> ${ext}`)
    assert.notEqual(ext, 'BUILD', lang.name)
  }
  assert.equal(PREFERRED_EXTENSIONS.Python, 'py')
})

test('doesFilenameMatchLanguage 识别同语言多后缀、大小写、SQL 方言与纯文本', () => {
  assert.equal(doesFilenameMatchLanguage('notes.txt', null), true)
  assert.equal(doesFilenameMatchLanguage('notes.log', null), true)
  assert.equal(doesFilenameMatchLanguage('README', null), true)
  assert.equal(doesFilenameMatchLanguage('notes.lua', null), false)

  assert.equal(doesFilenameMatchLanguage('config.yml', 'YAML'), true)
  assert.equal(doesFilenameMatchLanguage('config.YAML', 'YAML'), true)
  assert.equal(doesFilenameMatchLanguage('page.htm', 'HTML'), true)
  assert.equal(doesFilenameMatchLanguage('run.cmd', 'Batch'), true)
  assert.equal(doesFilenameMatchLanguage('query.sql', 'PostgreSQL'), true)
  assert.equal(doesFilenameMatchLanguage('query.SQL', 'MySQL'), true)
  assert.equal(doesFilenameMatchLanguage('Dockerfile', 'Dockerfile'), true)
  assert.equal(doesFilenameMatchLanguage('.env', 'Properties files'), true)

  assert.equal(doesFilenameMatchLanguage('.env', 'Lua'), false)
  assert.equal(doesFilenameMatchLanguage('notes.txt', 'Lua'), false)
  assert.equal(doesFilenameMatchLanguage('未命名', 'Markdown'), false)
  assert.equal(doesFilenameMatchLanguage('', 'Markdown'), false)
})

test('replaceFilenameExtension 安全替换常规后缀并保护前导点文件与无后缀名称', () => {
  assert.equal(replaceFilenameExtension('未命名', 'md'), '未命名.md')
  assert.equal(replaceFilenameExtension('未命名 2', 'lua'), '未命名 2.lua')
  assert.equal(replaceFilenameExtension('notes.txt', 'lua'), 'notes.lua')
  assert.equal(replaceFilenameExtension('notes.TXT', '.py'), 'notes.py')
  assert.equal(replaceFilenameExtension('archive.tar.gz', 'json'), 'archive.tar.json')
  assert.equal(replaceFilenameExtension('app.code-workspace', 'json'), 'app.json')
  assert.equal(replaceFilenameExtension('.env', 'lua'), '.env.lua')
  assert.equal(replaceFilenameExtension('.gitignore', 'txt'), '.gitignore.txt')
  assert.equal(replaceFilenameExtension('.env.local', 'lua'), '.env.lua')
  assert.equal(replaceFilenameExtension('v1.0 笔记', 'md'), 'v1.0 笔记.md')
  assert.equal(replaceFilenameExtension('notes.', 'lua'), 'notes.lua')
})
