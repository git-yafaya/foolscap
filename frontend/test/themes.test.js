import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_CUSTOM_COLORS,
  MIN_CONTRAST,
  PALETTES,
  contrastRatio,
  isDarkColor,
  isValidPaletteId,
  luminance,
  normalizeHex,
  sanitizeCustomColors,
} from '../src/core/themes.js'

const MIN_INK_CONTRAST = 10

test('normalizeHex 支持 3/6 位、去空格、大小写并拒绝非法颜色', () => {
  assert.equal(normalizeHex('#F3F6F1'), '#f3f6f1')
  assert.equal(normalizeHex('  2f7A5c  '), '#2f7a5c')
  assert.equal(normalizeHex('#AbC'), '#aabbcc')
  assert.equal(normalizeHex(' 0f8 '), '#00ff88')
  assert.equal(normalizeHex('#000000'), '#000000')

  for (const invalid of ['', '   ', '#', '#12', '#1234', '#12345', '#1234567', '#12345678', '##ffffff', '#gggggg', 'red', null, undefined, 123, {}]) {
    assert.equal(normalizeHex(invalid), null, `应拒绝：${String(invalid)}`)
  }
})

test('luminance 与 contrastRatio 符合 WCAG 2.1 定义', () => {
  assert.equal(luminance('#000000'), 0)
  assert.equal(luminance('#ffffff'), 1)
  assert.equal(luminance('fff'), 1)
  assert.ok(Math.abs(luminance('#ff0000') - 0.2126) < 1e-6)
  assert.ok(Math.abs(luminance('#00ff00') - 0.7152) < 1e-6)
  assert.ok(Math.abs(luminance('#0000ff') - 0.0722) < 1e-6)
  assert.throws(() => luminance('not-a-color'), RangeError)

  assert.equal(contrastRatio('#000000', '#ffffff'), 21)
  assert.equal(contrastRatio('#ffffff', '#ffffff'), 1)
  assert.equal(contrastRatio('#f3f6f1', '#1d2b2a'), contrastRatio('#1d2b2a', '#f3f6f1'))
})

test('isDarkColor 按 0.35 相对亮度阈值区分深浅色', () => {
  assert.equal(isDarkColor('#000000'), true)
  assert.equal(isDarkColor('#171d1c'), true)
  assert.equal(isDarkColor('#808080'), true)
  assert.equal(isDarkColor('#a6a6a6'), false)
  assert.equal(isDarkColor('#f3f6f1'), false)
  assert.equal(isDarkColor('#ffffff'), false)
})

test('sanitizeCustomColors 逐项规范化并回退，且返回新对象', () => {
  const input = { paper: ' #FFF ', ink: '222', accent: 'invalid' }
  const fallback = { paper: '#111111', ink: '#eeeeee', accent: '#355c7d' }
  const sanitized = sanitizeCustomColors(input, fallback)
  assert.deepEqual(sanitized, { paper: '#ffffff', ink: '#222222', accent: '#355c7d' })
  assert.notEqual(sanitized, input)
  assert.notEqual(sanitized, fallback)

  // 无效输入与无效回退均退回到 DEFAULT_CUSTOM_COLORS
  assert.deepEqual(sanitizeCustomColors(null), DEFAULT_CUSTOM_COLORS)
  assert.notEqual(sanitizeCustomColors(null), DEFAULT_CUSTOM_COLORS)
  assert.deepEqual(sanitizeCustomColors('bad', { paper: 'oops' }), DEFAULT_CUSTOM_COLORS)
})

test('isValidPaletteId 只放行内置主题与 custom', () => {
  assert.equal(isValidPaletteId('custom'), true)
  for (const id of ['foolscap', 'ivory', 'rice', 'moonlight', 'snow']) {
    assert.equal(isValidPaletteId(id), true)
  }
  for (const invalid of ['', 'unknown', 'default', 'toString', null, undefined, 42]) {
    assert.equal(isValidPaletteId(invalid), false)
  }
})

test('所有内置调色板深浅色均通过 WCAG 对比度与格式校验', () => {
  assert.deepEqual(
    PALETTES.map((palette) => palette.id),
    ['foolscap', 'ivory', 'rice', 'moonlight', 'snow'],
  )

  for (const palette of PALETTES) {
    assert.ok(palette.label.length > 0, `${palette.id} 缺少名称`)
    assert.equal(isDarkColor(palette.light.paper), false, `${palette.id} light.paper 应为浅色`)
    assert.equal(isDarkColor(palette.dark.paper), true, `${palette.id} dark.paper 应为深色`)

    for (const mode of ['light', 'dark']) {
      const { paper, ink, accent } = palette[mode]
      for (const [role, hex] of Object.entries({ paper, ink, accent })) {
        assert.equal(normalizeHex(hex), hex, `${palette.id}.${mode}.${role} 应为小写 #rrggbb`)
      }
      const inkContrast = contrastRatio(paper, ink)
      const accentContrast = contrastRatio(paper, accent)
      assert.ok(inkContrast >= MIN_INK_CONTRAST, `${palette.id}.${mode} 正文对比度 ${inkContrast.toFixed(2)} 低于 ${MIN_INK_CONTRAST}`)
      assert.ok(accentContrast >= MIN_CONTRAST, `${palette.id}.${mode} 点缀对比度 ${accentContrast.toFixed(2)} 低于 ${MIN_CONTRAST}`)
    }
  }

  assert.ok(contrastRatio(DEFAULT_CUSTOM_COLORS.paper, DEFAULT_CUSTOM_COLORS.ink) >= MIN_INK_CONTRAST)
  assert.ok(contrastRatio(DEFAULT_CUSTOM_COLORS.paper, DEFAULT_CUSTOM_COLORS.accent) >= MIN_CONTRAST)
})
