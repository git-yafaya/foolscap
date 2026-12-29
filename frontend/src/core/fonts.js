// 本模块定义内置开源字体目录、中英文分槽字体偏好校验、快捷搭配逻辑与 CSS 字体回退栈构建。

export const DEFAULT_FONT_ID = 'default'
export const DEFAULT_CJK_FONT_ID = 'default-cjk'
export const DEFAULT_LATIN_FONT_ID = 'default-latin'
export const FOLLOW_CJK_FONT_ID = 'follow-cjk'
export const IMPORTED_FONT_PREFIX = '__FoolscapImported_'

/** 拉丁字母、数字、常用代码符号与数学箭头范围，排除中文标点、汉字与全角字符。 */
export const LATIN_UNICODE_RANGE =
  'U+0000-024F, U+0250-02AF, U+1E00-1EFF, U+2000-206F, U+2070-209F, U+20A0-20CF, U+2100-214F, U+2190-21FF, U+2200-22FF'

export const DEFAULT_LATIN_FALLBACK_STACK = "'Cascadia Mono', Consolas, ui-monospace, Menlo"
export const DEFAULT_CJK_FALLBACK_STACK = "'Microsoft YaHei UI', 'PingFang SC', monospace"
export const DEFAULT_FONT_STACK = `${DEFAULT_LATIN_FALLBACK_STACK}, ${DEFAULT_CJK_FALLBACK_STACK}`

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

export const DEFAULT_CJK_SLOT = {
  source: 'builtin',
  id: DEFAULT_CJK_FONT_ID,
  family: '',
  label: '',
}

export const DEFAULT_LATIN_SLOT = {
  source: 'builtin',
  id: DEFAULT_LATIN_FONT_ID,
  family: '',
  label: '',
}

export const FOLLOW_LATIN_SLOT = {
  source: 'follow',
  id: FOLLOW_CJK_FONT_ID,
  family: '',
  label: '',
}

export const DEFAULT_FONT_PREF = {
  cjk: { ...DEFAULT_CJK_SLOT },
  latin: { ...DEFAULT_LATIN_SLOT },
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

/** 为已导入本地字体生成基于唯一 ID 的 CSS 字体族名，避免同族不同字重注册冲突。 */
export function importedFontCssFamily(id) {
  const cleaned = cleanText(id, MAX_FONT_ID_LENGTH)
  return cleaned ? `${IMPORTED_FONT_PREFIX}${cleaned}` : ''
}

/** 解析单个槽位在 CSS font-family 中使用的字体族名（已导入字体始终按 ID 隔离）。 */
function slotCssFamily(slot) {
  if (!slot || slot.source === 'builtin' || slot.source === 'follow') return ''
  if (slot.source === 'imported' && slot.id) return importedFontCssFamily(slot.id)
  return slot.family
}

/** 规范化单个字体槽位（cjk 或 latin）；非法字段回退为对应槽位默认值。 */
export function sanitizeFontSlot(raw, slotKind = 'cjk') {
  const fallback = slotKind === 'latin' ? DEFAULT_LATIN_SLOT : DEFAULT_CJK_SLOT
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...fallback }

  const source = cleanText(raw.source, 16)
  if (source === 'builtin') return { ...fallback }
  if (source === 'follow' && slotKind === 'latin') return { ...FOLLOW_LATIN_SLOT }

  if (source === 'managed') {
    const match = getManagedFont(raw.id)
    if (!match) return { ...fallback }
    return { source: 'managed', id: match.id, family: match.family, label: match.label }
  }

  if (source === 'system') {
    const family = cleanText(raw.family, MAX_FONT_FAMILY_LENGTH)
    if (!family) return { ...fallback }
    const id = cleanText(raw.id, MAX_FONT_ID_LENGTH) || family
    const label = cleanText(raw.label, MAX_FONT_LABEL_LENGTH) || family
    return { source: 'system', id, family, label }
  }

  if (source === 'imported') {
    const id = cleanText(raw.id, MAX_FONT_ID_LENGTH)
    const family = cleanText(raw.family, MAX_FONT_FAMILY_LENGTH)
    if (!id || !family) return { ...fallback }
    const label = cleanText(raw.label, MAX_FONT_LABEL_LENGTH) || family
    return { source: 'imported', id, family, label }
  }

  return { ...fallback }
}

/** 深拷贝并返回规范化的双槽字体偏好。 */
export function cloneFontPreference(pref) {
  const clean = sanitizeFontPreference(pref)
  return {
    cjk: { ...clean.cjk },
    latin: { ...clean.latin },
  }
}

/** 校验并规范化字体偏好，兼容 v0.4.0 旧版单槽格式，始终返回新对象。 */
export function sanitizeFontPreference(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { cjk: { ...DEFAULT_CJK_SLOT }, latin: { ...DEFAULT_LATIN_SLOT } }
  }

  // 新版双槽结构 { cjk, latin }
  if ('cjk' in raw || 'latin' in raw) {
    return {
      cjk: sanitizeFontSlot(raw.cjk, 'cjk'),
      latin: sanitizeFontSlot(raw.latin, 'latin'),
    }
  }

  // 兼容 v0.4.0 单槽结构 { source, id, family, label }
  const source = cleanText(raw.source, 16)
  if (source === 'managed') {
    const match = getManagedFont(raw.id)
    if (!match) return { cjk: { ...DEFAULT_CJK_SLOT }, latin: { ...DEFAULT_LATIN_SLOT } }
    const slot = { source: 'managed', id: match.id, family: match.family, label: match.label }
    if (match.category === 'cjk') {
      return { cjk: slot, latin: { ...FOLLOW_LATIN_SLOT } }
    }
    return { cjk: { ...DEFAULT_CJK_SLOT }, latin: slot }
  }

  if (source === 'system' || source === 'imported') {
    const slot = sanitizeFontSlot(raw, 'cjk')
    if (slot.source === 'builtin') {
      return { cjk: { ...DEFAULT_CJK_SLOT }, latin: { ...DEFAULT_LATIN_SLOT } }
    }
    return { cjk: slot, latin: { ...FOLLOW_LATIN_SLOT } }
  }

  return { cjk: { ...DEFAULT_CJK_SLOT }, latin: { ...DEFAULT_LATIN_SLOT } }
}

/** 判断两个单槽配置是否指向同一字体。 */
function isSameSlot(a, b) {
  return a.source === b.source && a.id === b.id && a.family === b.family
}

/** 判断字体偏好是否完全处于默认状态。 */
export function isDefaultFontPref(fontPref) {
  const { cjk, latin } = sanitizeFontPreference(fontPref)
  return cjk.source === 'builtin' && latin.source === 'builtin'
}

/** 在快捷下拉菜单中选择预设字体时智能更新对应槽位并保留另一侧的自定义搭配。 */
export function applyQuickFontChoice(currentPref, choice) {
  const current = sanitizeFontPreference(currentPref)
  if (
    choice == null ||
    choice === DEFAULT_FONT_ID ||
    choice?.source === 'builtin' ||
    choice?.id === DEFAULT_FONT_ID
  ) {
    return { cjk: { ...DEFAULT_CJK_SLOT }, latin: { ...DEFAULT_LATIN_SLOT } }
  }

  const managedId = typeof choice === 'string' ? choice : choice?.id
  const managed = getManagedFont(managedId)
  if (!managed) return current

  const slot = { source: 'managed', id: managed.id, family: managed.family, label: managed.label }
  if (managed.category === 'cjk') {
    // 选等宽中文楷体且英文尚未单独指定时，让英文默认跟随中文；若用户已选过专属英文字体则原样保留。
    const nextLatin =
      current.latin.source === 'builtin' && managed.id === 'lxgw-wenkai-mono'
        ? { ...FOLLOW_LATIN_SLOT }
        : { ...current.latin }
    return { cjk: slot, latin: nextLatin }
  }

  return { cjk: { ...current.cjk }, latin: slot }
}

/** 判断当前搭配是否需要对英文字体做 unicode-range 隔离（避免英文字体抢占中文字符）。 */
export function needsLatinIsolation(fontPref) {
  const { cjk, latin } = sanitizeFontPreference(fontPref)
  if (latin.source === 'follow') return false
  if (cjk.source === 'builtin' && latin.source === 'builtin') return false
  if (cjk.source !== 'builtin' && latin.source !== 'builtin' && isSameSlot(cjk, latin)) return false
  return true
}

/** 根据双槽字体偏好构建完整的 CSS --font-text 回退栈。 */
export function buildFontStack(fontPref, { isolatedLatinFamily = '' } = {}) {
  const { cjk, latin } = sanitizeFontPreference(fontPref)
  const isoLatin = quoteFontFamily(isolatedLatinFamily)
  const cjkQuoted = cjk.source !== 'builtin' ? quoteFontFamily(slotCssFamily(cjk)) : ''
  const latinQuoted =
    latin.source !== 'builtin' && latin.source !== 'follow' ? quoteFontFamily(slotCssFamily(latin)) : ''

  if (cjk.source === 'builtin' && latin.source === 'builtin') {
    return DEFAULT_FONT_STACK
  }

  if (latin.source === 'follow') {
    return cjkQuoted ? `${cjkQuoted}, ${DEFAULT_FONT_STACK}` : DEFAULT_CJK_FALLBACK_STACK
  }

  if (latin.source === 'builtin') {
    if (isoLatin) return `${isoLatin}, ${cjkQuoted}, ${DEFAULT_FONT_STACK}`
    return `'Cascadia Mono', Consolas, ${cjkQuoted}, ui-monospace, Menlo, ${DEFAULT_CJK_FALLBACK_STACK}`
  }

  if (cjkQuoted && isSameSlot(cjk, latin)) {
    return `${cjkQuoted}, ${DEFAULT_FONT_STACK}`
  }

  const primaryLatin = isoLatin || latinQuoted
  if (!primaryLatin) {
    return cjkQuoted ? `${cjkQuoted}, ${DEFAULT_FONT_STACK}` : DEFAULT_FONT_STACK
  }

  if (cjkQuoted) {
    return `${primaryLatin}, ${cjkQuoted}, ${DEFAULT_FONT_STACK}`
  }

  return `${primaryLatin}, 'Microsoft YaHei UI', 'PingFang SC', 'Cascadia Mono', Consolas, monospace`
}

/** 返回单个槽位的易读名称，用于标签页徽章与搭配说明。 */
export function fontSlotLabel(slot, slotKind = 'cjk') {
  const clean = sanitizeFontSlot(slot, slotKind)
  if (slotKind === 'latin') {
    if (clean.source === 'builtin') return '默认等宽（Cascadia Mono）'
    if (clean.source === 'follow') return '跟随中文字体'
    return clean.label || clean.family
  }
  if (clean.source === 'builtin') return '默认中文（微软雅黑）'
  return clean.label || clean.family
}

/** 返回用于菜单触发器与底栏读数的当前字体搭配名称。 */
export function fontDisplayLabel(fontPref) {
  const { cjk, latin } = sanitizeFontPreference(fontPref)
  if (cjk.source === 'builtin' && latin.source === 'builtin') return '默认字体'

  const cjkLabel = cjk.source === 'builtin' ? '' : cjk.label || cjk.family
  if (latin.source === 'follow') {
    return cjkLabel || '默认中文（微软雅黑）'
  }

  const latinLabel = latin.source === 'builtin' ? '' : latin.label || latin.family
  if (cjkLabel && !latinLabel) return cjkLabel
  if (latinLabel && !cjkLabel) return latinLabel
  if (isSameSlot(cjk, latin)) return cjkLabel
  return `${latinLabel} + ${cjkLabel}`
}

/** 比较两份双槽字体偏好是否完全一致。 */
export function isSameFontPref(a, b) {
  const left = sanitizeFontPreference(a)
  const right = sanitizeFontPreference(b)
  return isSameSlot(left.cjk, right.cjk) && isSameSlot(left.latin, right.latin)
}
