// 本模块提供快捷键规范化、按键捕获校验、冲突检测与可读格式化，纯逻辑不接触界面。

/** 基础编辑快捷键，禁止自定义命令覆盖以免破坏复制粘贴撤销与全选。 */
export const RESERVED_EDIT_SHORTCUTS = new Set(['ctrl+c', 'ctrl+v', 'ctrl+x', 'ctrl+z', 'ctrl+y', 'ctrl+a'])

const MODIFIER_ONLY_KEYS = new Set(['control', 'shift', 'alt', 'meta', 'altgraph', 'os', 'dead', 'process', 'unidentified'])
const FUNCTION_KEY_RE = /^f(?:[1-9]|1[0-2])$/
const VALID_NAMED_KEYS = new Set([
  'tab', 'enter', 'space', 'backspace', 'delete', 'insert',
  'home', 'end', 'pageup', 'pagedown',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
])

const KEY_DISPLAY_NAMES = {
  ctrl: 'Ctrl',
  alt: 'Alt',
  shift: 'Shift',
  tab: 'Tab',
  enter: 'Enter',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  escape: 'Esc',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
}

/** 规范化单个主键名（兼容空格与大小写）；非法或空键返回空串。 */
function normalizeKeyName(rawKey) {
  if (typeof rawKey !== 'string') return ''
  if (rawKey === ' ') return 'space'
  const lower = rawKey.trim().toLowerCase()
  if (!lower) return ''
  if (lower === 'spacebar') return 'space'
  if (lower === 'esc') return 'escape'
  if (lower === 'del') return 'delete'
  if (lower === 'up') return 'arrowup'
  if (lower === 'down') return 'arrowdown'
  if (lower === 'left') return 'arrowleft'
  if (lower === 'right') return 'arrowright'
  return lower
}

/** 判断规范化后的主键是否允许作为快捷键主体（单字符、F1–F12 或受支持的导航/功能键）。 */
function isValidMainKey(key) {
  if (!key || MODIFIER_ONLY_KEYS.has(key) || key === 'escape') return false
  if (FUNCTION_KEY_RE.test(key)) return true
  if (VALID_NAMED_KEYS.has(key)) return true
  return key.length === 1 && !/\s/.test(key)
}

/** 从左向右剥离修饰键前缀，保留剩余整段作为按键本体（正确支持 '+' / 'shift++' / 'ctrl++'）。 */
function parseShortcutParts(raw) {
  if (typeof raw !== 'string') return null
  let rest = raw.trim().toLowerCase()
  if (!rest) return { empty: true, ctrl: false, alt: false, shift: false, key: '' }

  let ctrl = false
  let alt = false
  let shift = false

  while (true) {
    if (rest.startsWith('ctrl+')) {
      ctrl = true
      rest = rest.slice(5)
    } else if (rest.startsWith('mod+')) {
      ctrl = true
      rest = rest.slice(4)
    } else if (rest.startsWith('meta+')) {
      ctrl = true
      rest = rest.slice(5)
    } else if (rest.startsWith('alt+')) {
      alt = true
      rest = rest.slice(4)
    } else if (rest.startsWith('shift+')) {
      shift = true
      rest = rest.slice(6)
    } else {
      break
    }
  }

  const key = normalizeKeyName(rest)
  return { empty: false, ctrl, alt, shift, key }
}

/** 按统一顺序 [ctrl+][alt+][shift+]<key> 组装规范化快捷键串。 */
function buildCanonical({ ctrl, alt, shift, key }) {
  const parts = []
  if (ctrl) parts.push('ctrl')
  if (alt) parts.push('alt')
  if (shift) parts.push('shift')
  parts.push(key)
  return parts.join('+')
}

/**
 * 将 commands.js 遗留短写（默认省略 ctrl+，如 's'、'shift+s'、'alt+m'、'tab'、'shift++'）
 * 以及已是规范格式的快捷键（'ctrl+...'、'f1'..'f12'）统一转为规范化字符串。
 */
export function normalizeLegacyKey(raw) {
  const parsed = parseShortcutParts(raw)
  if (!parsed || parsed.empty || !isValidMainKey(parsed.key)) return ''
  // commands.js 里独立功能键 F1–F12 不强加 ctrl+，其余省略 ctrl+ 的短写默认补上 ctrl+。
  const isFunctionKey = FUNCTION_KEY_RE.test(parsed.key)
  const ctrl = parsed.ctrl || !isFunctionKey
  return buildCanonical({ ctrl, alt: parsed.alt, shift: parsed.shift, key: parsed.key })
}

/**
 * 校验并规范化自定义快捷键字符串：
 * - ''（空串）表示明确解除绑定，原样返回 ''
 * - 合法组合返回规范化字符串 [ctrl+][alt+][shift+]<key>
 * - 非法格式、缺少 Ctrl/Alt 修饰的非功能键或受保护的基础编辑键返回 null
 */
export function sanitizeBindingString(raw) {
  if (typeof raw !== 'string') return null
  const parsed = parseShortcutParts(raw)
  if (!parsed) return null
  if (parsed.empty) return ''
  if (!isValidMainKey(parsed.key)) return null

  const isFunctionKey = FUNCTION_KEY_RE.test(parsed.key)
  if (!parsed.ctrl && !parsed.alt && !isFunctionKey) return null

  const canonical = buildCanonical(parsed)
  if (RESERVED_EDIT_SHORTCUTS.has(canonical)) return null
  return canonical
}

/** 校验并深拷贝偏好中的自定义快捷键映射表（key -> 规范串或 ''）。 */
export function sanitizeKeybindingsMap(raw) {
  const clean = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean
  for (const [commandId, binding] of Object.entries(raw)) {
    const id = String(commandId ?? '').trim()
    if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype') continue
    const normalized = sanitizeBindingString(binding)
    if (normalized !== null) clean[id] = normalized
  }
  return clean
}

/** 从浏览器 keydown 事件构造当前按键对应的规范快捷键字符串（供全局分发匹配使用）。 */
export function eventToCanonicalShortcut(event) {
  if (!event || event.isComposing || event.getModifierState?.('AltGraph')) return ''
  const key = normalizeKeyName(event.key)
  if (!isValidMainKey(key)) return ''
  const ctrl = Boolean(event.ctrlKey || event.metaKey)
  const alt = Boolean(event.altKey)
  const shift = Boolean(event.shiftKey)
  if (!ctrl && !alt && !FUNCTION_KEY_RE.test(key)) return ''
  return buildCanonical({ ctrl, alt, shift, key })
}

/**
 * 录制快捷键时解析单次 keydown 事件：
 * 返回 { status: 'modifier-only' | 'cancel' | 'clear' | 'reserved' | 'need-modifier' | 'ok', binding?, message? }。
 */
export function captureShortcutFromEvent(event) {
  if (!event || event.isComposing || event.getModifierState?.('AltGraph')) {
    return { status: 'modifier-only' }
  }

  const key = normalizeKeyName(event.key)
  if (!key || MODIFIER_ONLY_KEYS.has(key)) {
    return { status: 'modifier-only' }
  }

  const ctrl = Boolean(event.ctrlKey || event.metaKey)
  const alt = Boolean(event.altKey)
  const shift = Boolean(event.shiftKey)
  const hasAnyModifier = ctrl || alt || shift

  if (key === 'escape' && !hasAnyModifier) {
    return { status: 'cancel' }
  }
  if ((key === 'backspace' || key === 'delete') && !hasAnyModifier) {
    return { status: 'clear' }
  }

  if (!isValidMainKey(key)) {
    return { status: 'need-modifier', message: '请搭配 Ctrl 或 Alt 键，或使用 F1–F12 功能键。' }
  }

  const isFunctionKey = FUNCTION_KEY_RE.test(key)
  if (!ctrl && !alt && !isFunctionKey) {
    return { status: 'need-modifier', message: '请搭配 Ctrl 或 Alt 键，或使用 F1–F12 功能键。' }
  }

  const binding = buildCanonical({ ctrl, alt, shift, key })
  if (RESERVED_EDIT_SHORTCUTS.has(binding)) {
    return {
      status: 'reserved',
      binding,
      message: 'Ctrl+C / V / X / Z / Y / A 为基础编辑快捷键，不可占用。',
    }
  }

  return { status: 'ok', binding }
}

/** 返回某命令当前生效的全部规范快捷键列表（覆盖表中 '' 代表解除绑定）。 */
export function resolveCommandKeys(id, command, overrides = {}) {
  if (overrides && typeof overrides === 'object' && Object.hasOwn(overrides, id)) {
    const custom = sanitizeBindingString(overrides[id])
    if (custom === '') return []
    if (custom) return [custom]
  }
  const seen = new Set()
  const out = []
  for (const raw of command?.keys ?? []) {
    const key = normalizeLegacyKey(raw)
    if (key && !seen.has(key)) {
      seen.add(key)
      out.push(key)
    }
  }
  return out
}

/** 把规范快捷键串格式化为界面展示文字（如 'ctrl+shift+r' -> 'Ctrl+Shift+R'，'' -> ''）。 */
export function formatShortcut(binding) {
  if (typeof binding !== 'string' || !binding.trim()) return ''
  const parsed = parseShortcutParts(binding)
  if (!parsed || parsed.empty || !parsed.key) return ''

  const tokens = []
  if (parsed.ctrl) tokens.push('Ctrl')
  if (parsed.alt) tokens.push('Alt')
  if (parsed.shift) tokens.push('Shift')

  const key = parsed.key
  if (KEY_DISPLAY_NAMES[key]) tokens.push(KEY_DISPLAY_NAMES[key])
  else if (FUNCTION_KEY_RE.test(key)) tokens.push(key.toUpperCase())
  else if (key.length === 1 && key >= 'a' && key <= 'z') tokens.push(key.toUpperCase())
  else tokens.push(key)

  return tokens.join('+')
}

/** 查找与候选快捷键冲突的其他命令；无冲突返回 null。 */
export function findShortcutConflict(commands, overrides, targetId, candidateBinding) {
  const candidate = sanitizeBindingString(candidateBinding)
  if (!candidate || !commands || typeof commands !== 'object') return null
  for (const [id, command] of Object.entries(commands)) {
    if (id === targetId || !command) continue
    const keys = resolveCommandKeys(id, command, overrides)
    if (keys.includes(candidate)) {
      return { id, label: command.label || id }
    }
  }
  return null
}
