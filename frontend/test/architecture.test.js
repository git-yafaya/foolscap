// 守住模块边界：谁能依赖谁写在这里，违反时测试失败。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src', import.meta.url))

const ALLOWED = {
  core: ['core'],
  app: ['app', 'core'],
  ui: ['ui'],
  editor: ['editor', 'core', 'ui'],
  views: ['views', 'core', 'ui'],
  'platform.js': [],
  'main.js': ['app', 'core', 'editor', 'platform.js', 'ui', 'views'],
}

const files = readdirSync(SRC, { recursive: true }).filter((file) => file.endsWith('.js'))
const layerOf = (file) => file.split(sep)[0]
const sourceOf = (file) => readFileSync(join(SRC, file), 'utf8')
const importsOf = (file) =>
  [...sourceOf(file).matchAll(/(?:from|import)\s*\(?\s*'(\.[^']+)'/g)].map(([, path]) => relative(SRC, join(SRC, dirname(file), path)))

test('依赖只能朝规定的方向', () => {
  for (const file of files) {
    const allowed = ALLOWED[layerOf(file)]
    assert.ok(allowed, `${file} 不属于任何一层，请先在 ALLOWED 里登记`)
    for (const target of importsOf(file)) {
      assert.ok(allowed.includes(layerOf(target)), `${file} 不能依赖 ${target}`)
    }
  }
})

test('模块之间没有循环依赖', () => {
  const done = new Set()
  const visit = (file, path) => {
    assert.ok(!path.includes(file), `循环依赖：${[...path, file].join(' → ')}`)
    if (done.has(file)) return
    for (const target of importsOf(file)) visit(target, [...path, file])
    done.add(file)
  }
  for (const file of files) visit(file, [])
})

const MAX_MAIN_LINES = 220

test('core 和 app 不碰界面，系统功能只在 platform.js 使用', () => {
  for (const file of files) {
    const source = sourceOf(file)
    if (['core', 'app'].includes(layerOf(file))) {
      assert.doesNotMatch(source, /\b(window|document)\.(?!js\b)/, `${file} 直接使用了界面`)
    }
    if (file !== 'platform.js') {
      assert.doesNotMatch(source, /localStorage|navigator\.clipboard|window\.(open|runtime|go)\b/, `${file} 绕过了 platform.js`)
    }
  }
})

test('main.js 保持精简组装入口（不超过 220 行）', () => {
  const lines = sourceOf('main.js').split(/\r?\n/).length
  assert.ok(lines <= MAX_MAIN_LINES, `main.js 当前为 ${lines} 行，超过上限 ${MAX_MAIN_LINES} 行；请将业务逻辑抽到 app/ 或 views/`)
})
