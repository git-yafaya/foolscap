// 本模块定义内置可按需下载的免费商用开源字体目录、字体偏好校验与 CSS 字体回退栈构建。

export const DEFAULT_FONT_ID = 'default'

export const DEFAULT_FONT_STACK =
  "'Cascadia Mono', Consolas, ui-monospace, Menlo, 'Microsoft YaHei UI', 'PingFang SC', monospace"

const FALLBACK_FONT_STACK = "'Cascadia Mono', Consolas, 'Microsoft YaHei UI', 'PingFang SC', monospace"

const MAX_FONT_FAMILY_LENGTH = 128
const MAX_FONT_LABEL_LENGTH = 128
const MAX_FONT_ID_LENGTH = 128

/** 精选免费商用开源字体清单（按需下载到本地数据目录，不随安装包打包）。 */
export const MANAGED_FONTS = [
  {
    id: 'lxgw-wenkai-mono',
    label: '霞鹜文楷等宽',
    family: 'LXGW WenKai Mono',
    license: 'SIL OFL 1.1',
    sizeHint: '14 MB',
    category: 'cjk',
    description: '温润书卷感的中文等宽楷体，兼顾 Markdown 写作与代码对齐。',
  },
  {
    id: 'lxgw-neozhisong',
    label: '霞鹜新致宋',
    family: 'LXGW Neo ZhiSong',
    license: 'SIL OFL 1.1',
    sizeHint: '4.3 MB',
    category: 'cjk',
    description: '清雅古典的书版宋体，适合长文笔记与 Markdown 阅读写作。',
  },
  {
    id: 'jetbrains-mono',
    label: 'JetBrains Mono',
    family: 'JetBrains Mono',
    license: 'SIL OFL 1.1',
    sizeHint: '0.3 MB',
    category: 'mono',
    description: '高 x-height 开源编程等宽字体，代码符号清晰易辨。',
  },
  {
    id: 'ibm-plex-mono',
    label: 'IBM Plex Mono',
    family: 'IBM Plex Mono',
    license: 'SIL OFL 1.1',
    sizeHint: '0.2 MB',
    category: 'mono',
    description: '克制利落的工业风等宽字体，适合技术文档与代码混排。',
  },
]

export const DEFAULT_FONT_PREF = {
  source: 'builtin',
  id: DEFAULT_FONT_ID,
  family: '',
  label: '',
}

const MANAGED_FONT_MAP = new Map(MANAGED_FONTS.map((font) => [font.id, font]))

/** 清理单个字体元数据字段，去掉控制字符并限制最大长度。 */
function cleanText(raw, maxLength) {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength)
}

/** 按 id 查找内置可按需下载字体；找不到返回 null。 */
export function getManagedFont(id) {
  if (typeof id !== 'string') return null
  return MANAGED_FONT_MAP.get(id.trim()) ?? null
}

/** 将字体族名转义并包裹双引号，确保可安全拼入 CSS font-family。 */
export function quoteFontFamily(family) {
  const cleaned = cleanText(family, MAX_FONT_FAMILY_LENGTH)
  if (!cleaned) return ''
  return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** 校验并规范化字体偏好，始终返回新对象；非法或缺失字段回退为默认字体。 */
export function sanitizeFontPreference(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_FONT_PREF }

  const source = cleanText(raw.source, 16)
  if (source === 'builtin') return { ...DEFAULT_FONT_PREF }

  if (source === 'managed') {
    const match = getManagedFont(raw.id)
    if (!match) return { ...DEFAULT_FONT_PREF }
    return { source: 'managed', id: match.id, family: match.family, label: match.label }
  }

  if (source === 'system') {
    const family = cleanText(raw.family, MAX_FONT_FAMILY_LENGTH)
    if (!family) return { ...DEFAULT_FONT_PREF }
    const id = cleanText(raw.id, MAX_FONT_ID_LENGTH) || family
    const label = cleanText(raw.label, MAX_FONT_LABEL_LENGTH) || family
    return { source: 'system', id, family, label }
  }

  if (source === 'imported') {
    const id = cleanText(raw.id, MAX_FONT_ID_LENGTH)
    const family = cleanText(raw.family, MAX_FONT_FAMILY_LENGTH)
    if (!id || !family) return { ...DEFAULT_FONT_PREF }
    const label = cleanText(raw.label, MAX_FONT_LABEL_LENGTH) || family
    return { source: 'imported', id, family, label }
  }

  return { ...DEFAULT_FONT_PREF }
}

/** 根据字体偏好构建完整的 CSS font-family 回退栈。 */
export function buildFontStack(fontPref) {
  const pref = sanitizeFontPreference(fontPref)
  if (pref.source === 'builtin' || !pref.family) return DEFAULT_FONT_STACK
  const quoted = quoteFontFamily(pref.family)
  return quoted ? `${quoted}, ${FALLBACK_FONT_STACK}` : DEFAULT_FONT_STACK
}

/** 返回用于界面展示的字体名称。 */
export function fontDisplayLabel(fontPref) {
  const pref = sanitizeFontPreference(fontPref)
  if (pref.source === 'builtin') return '默认字体'
  return pref.label || pref.family || '默认字体'
}

/** 比较两份字体偏好是否指向同一字体选择。 */
export function isSameFontPref(a, b) {
  const left = sanitizeFontPreference(a)
  const right = sanitizeFontPreference(b)
  return left.source === right.source && left.id === right.id && left.family === right.family
}
