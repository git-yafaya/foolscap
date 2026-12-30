import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isWinDrivePath, isWinUncPath, isWindowsPath, normalizePathKey, samePath } from '../src/core/paths.js'
import * as platform from '../src/platform.js'

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

test('#57 core/paths.js 统一支持 Windows 盘符与 UNC 共享路径，同时保持 isWinDrivePath 仅匹配盘符', () => {
  // isWinDrivePath 绝不放行 UNC 路径，保持 Markdown 相对/本地链接安全拦截
  assert.equal(isWinDrivePath('C:\\docs\\a.md'), true)
  assert.equal(isWinDrivePath('d:/docs/a.md'), true)
  assert.equal(isWinDrivePath('\\\\NAS\\Share\\a.md'), false)
  assert.equal(isWinDrivePath('//nas/share/a.md'), false)

  // isWinUncPath 仅匹配合法 \\server\share... 或 //server/share...，排除设备路径与无共享名路径
  assert.equal(isWinUncPath('\\\\NAS\\Share\\a.md'), true)
  assert.equal(isWinUncPath('  //nas/share/sub/A.MD  '), true)
  assert.equal(isWinUncPath('\\\\server\\share'), true)
  assert.equal(isWinUncPath('\\\\.\\COM1'), false)
  assert.equal(isWinUncPath('\\\\?\\C:\\a.md'), false)
  assert.equal(isWinUncPath('\\\\server'), false)
  assert.equal(isWinUncPath('///a/b'), false)
  assert.equal(isWinUncPath('/Users/demo/a.md'), false)
  assert.equal(isWinUncPath('C:\\a.md'), false)
  assert.equal(isWinUncPath(null), false)

  // isWindowsPath 覆盖盘符与 UNC 两者
  assert.equal(isWindowsPath('C:\\a.md'), true)
  assert.equal(isWindowsPath('\\\\NAS\\Share\\a.md'), true)
  assert.equal(isWindowsPath('/Users/demo/a.md'), false)
  assert.equal(isWindowsPath('\\\\.\\pipe\\test'), false)

  // normalizePathKey / samePath 统一处理盘符与 UNC 的大小写与斜杠方向
  assert.equal(normalizePathKey('\\\\NAS\\Share\\Doc.MD'), '\\\\nas\\share\\doc.md')
  assert.equal(normalizePathKey('  //nas/share/Doc.MD  '), '\\\\nas\\share\\doc.md')
  assert.equal(samePath('\\\\NAS\\Share\\a.md', '\\\\nas\\share\\A.MD'), true)
  assert.equal(samePath('//NAS/Share/a.md', '\\\\nas\\share\\a.md'), true)
  assert.equal(samePath('\\\\NAS\\Share\\a.md', '\\\\NAS\\Share\\b.md'), false)
  assert.equal(samePath('\\\\.\\pipe\\foo', '\\\\.\\PIPE\\FOO'), false)
  assert.equal(samePath('/Users/Demo/a.md', '/Users/demo/a.md'), false)
})

test('#57 platform.js 浏览器回退路径去重与 core/paths.js 行为逐项一致，且业务模块无重复 UNC 正则', async () => {
  // 1. 验证 src/ 下除 core/paths.js 与受架构约束零依赖的 platform.js 外，无重复 WIN_UNC_PATH_RE
  const hits = []
  for (const rel of readdirSync(SRC_DIR, { recursive: true })) {
    if (!rel.endsWith('.js')) continue
    const text = readFileSync(join(SRC_DIR, rel), 'utf8')
    if (text.includes('WIN_UNC_PATH_RE')) hits.push(rel.replaceAll('\\', '/'))
  }
  assert.deepEqual(hits.sort(), ['core/paths.js', 'platform.js'])

  // 2. 对比 platform.patchPreferences 的 __recentAdd/__recentRemove 去重结果与 core/paths.js samePath
  const pairs = [
    ['C:\\Work\\Note.md', 'c:/work/note.md'],
    ['\\\\NAS\\Share\\Doc.md', '\\\\nas\\share\\DOC.MD'],
    ['//NAS/Share/Sub/A.txt', '\\\\nas\\share\\sub\\a.txt'],
    ['\\\\NAS\\Share\\a.md', '\\\\NAS\\Share\\b.md'],
    ['\\\\.\\pipe\\test', '\\\\.\\PIPE\\TEST'],
    ['\\\\?\\C:\\a.md', '\\\\?\\c:\\a.md'],
    ['/Users/Demo/File.md', '/Users/demo/File.md'],
    ['/Users/Demo/File.md', '/Users/Demo/File.md'],
  ]

  const prevStorage = globalThis.localStorage
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
  }
  try {
    for (const [a, b] of pairs) {
      store.clear()
      await platform.patchPreferences({ __recentAdd: a })
      const added = await platform.patchPreferences({ __recentAdd: b })
      const expectedSame = samePath(a, b)
      assert.equal(
        added.recentFiles.length === 1,
        expectedSame,
        `__recentAdd 去重结果应与 samePath(${a}, ${b})=${expectedSame} 一致`,
      )
      const afterRemove = await platform.patchPreferences({ __recentRemove: a })
      assert.equal(
        afterRemove.recentFiles.length === 0,
        expectedSame,
        `__recentRemove 移除结果应与 samePath(${a}, ${b})=${expectedSame} 一致`,
      )
    }
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  }
})
