// 本模块负责主题调色板数据、十六进制颜色规范化与 WCAG 对比度计算。

export const MIN_CONTRAST = 4.5

const DARK_LUMINANCE_THRESHOLD = 0.35
const SRGB_LINEAR_THRESHOLD = 0.04045
const SRGB_LINEAR_SCALE = 12.92
const SRGB_GAMMA_OFFSET = 0.055
const SRGB_GAMMA_SCALE = 1.055
const SRGB_GAMMA = 2.4
const LUMA_R = 0.2126
const LUMA_G = 0.7152
const LUMA_B = 0.0722
const CONTRAST_OFFSET = 0.05
const HEX_PATTERN = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i

export const PALETTES = [
  { id: 'foolscap', label: '稿纸', light: { paper: '#f3f6f1', ink: '#1d2b2a', accent: '#2f7a5c' }, dark: { paper: '#171d1c', ink: '#dbe4df', accent: '#56bb8e' } },
  { id: 'ivory', label: '象牙白', light: { paper: '#faf7f0', ink: '#2b2620', accent: '#9a5b25' }, dark: { paper: '#1e1b18', ink: '#e8e1d5', accent: '#d89a5b' } },
  { id: 'rice', label: '宣纸', light: { paper: '#f3ede0', ink: '#28231e', accent: '#a33e35' }, dark: { paper: '#1c1916', ink: '#e4dccf', accent: '#df7568' } },
  { id: 'moonlight', label: '月白', light: { paper: '#f2f5f9', ink: '#1c2532', accent: '#2b5f9e' }, dark: { paper: '#151a22', ink: '#dae2ec', accent: '#6aa3e8' } },
  { id: 'snow', label: '净白', light: { paper: '#ffffff', ink: '#1b1d1f', accent: '#355c7d' }, dark: { paper: '#141517', ink: '#e5e7eb', accent: '#7aa2c7' } },
]

export const DEFAULT_CUSTOM_COLORS = { paper: '#faf7f0', ink: '#2b2620', accent: '#9a5b25' }

/** 规范化 3 位或 6 位十六进制颜色，无效时返回 null。 */
export function normalizeHex(value) {
  if (typeof value !== 'string') return null
  const match = HEX_PATTERN.exec(value.trim())
  if (!match) return null
  const raw = match[1].toLowerCase()
  const full = raw.length === 3 ? raw.replace(/./g, (ch) => ch + ch) : raw
  return `#${full}`
}

/** 将单个 8 位 sRGB 通道值转为线性光强度。 */
function linearChannel(byte) {
  const srgb = byte / 255
  return srgb <= SRGB_LINEAR_THRESHOLD
    ? srgb / SRGB_LINEAR_SCALE
    : ((srgb + SRGB_GAMMA_OFFSET) / SRGB_GAMMA_SCALE) ** SRGB_GAMMA
}

/** 按 WCAG 2.1 计算 sRGB 相对亮度，范围为 0 到 1。 */
export function luminance(hex) {
  const normalized = normalizeHex(hex)
  if (!normalized) throw new RangeError(`无效的颜色值：${hex}`)
  const value = Number.parseInt(normalized.slice(1), 16)
  const r = linearChannel((value >> 16) & 0xff)
  const g = linearChannel((value >> 8) & 0xff)
  const b = linearChannel(value & 0xff)
  return LUMA_R * r + LUMA_G * g + LUMA_B * b
}

/** 按 WCAG 2.1 计算两个颜色之间的对比度。 */
export function contrastRatio(hexA, hexB) {
  const lumA = luminance(hexA)
  const lumB = luminance(hexB)
  const lighter = Math.max(lumA, lumB)
  const darker = Math.min(lumA, lumB)
  return (lighter + CONTRAST_OFFSET) / (darker + CONTRAST_OFFSET)
}

/** 判断颜色是否偏暗，用于自定义调色盘推导深浅配色方案。 */
export function isDarkColor(hex) {
  return luminance(hex) < DARK_LUMINANCE_THRESHOLD
}

/** 清理并补全自定义三色对象，始终返回新的 { paper, ink, accent }。 */
export function sanitizeCustomColors(input, fallback = DEFAULT_CUSTOM_COLORS) {
  const source = input && typeof input === 'object' ? input : {}
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_CUSTOM_COLORS
  return {
    paper: normalizeHex(source.paper) ?? normalizeHex(base.paper) ?? DEFAULT_CUSTOM_COLORS.paper,
    ink: normalizeHex(source.ink) ?? normalizeHex(base.ink) ?? DEFAULT_CUSTOM_COLORS.ink,
    accent: normalizeHex(source.accent) ?? normalizeHex(base.accent) ?? DEFAULT_CUSTOM_COLORS.accent,
  }
}

/** 判断主题标识是否为内置调色板或自定义调色盘。 */
export function isValidPaletteId(id) {
  return id === 'custom' || PALETTES.some((palette) => palette.id === id)
}
