// 本模块负责用户偏好：读取、修改、按改动字段增量存储，并在变化时通知界面。
import { DEFAULT_FONT_PREF, cloneFontPreference, sanitizeFontPreference } from '../core/fonts.js'
import { sanitizeKeybindingsMap } from '../core/keybindings.js'
import { normalizePathKey } from '../core/paths.js'
import { DEFAULT_CUSTOM_COLORS, isValidPaletteId, sanitizeCustomColors } from '../core/themes.js'

const FONT = { min: 10, max: 32, default: 15 }
const MAX_RECENT_FILES = 10
const THEMES = new Set(['system', 'light', 'dark'])
const TAB_MODES = new Set(['multi', 'single'])
const DEFAULTS = {
  theme: 'system',
  palette: 'foolscap',
  customColors: { ...DEFAULT_CUSTOM_COLORS },
  font: cloneFontPreference(DEFAULT_FONT_PREF),
  fontSize: FONT.default,
  tabMode: 'multi',
  wrap: true,
  lineNumbers: true,
  autoPair: true,
  restoreSession: true,
  autoCheckUpdates: true,
  skippedVersion: '',
  lastSeenVersion: '',
  recentFiles: [],
  keybindings: {},
}

const clampFont = (size) => Math.min(FONT.max, Math.max(FONT.min, size))

/** 清理并去重最近打开路径列表（Windows 盘符路径忽略大小写与斜杠差异），最多保留 10 条。 */
function sanitizeRecentFiles(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const result = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    const key = normalizePathKey(trimmed)
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
    if (result.length >= MAX_RECENT_FILES) break
  }
  return result
}

const cloneValues = (values) => ({
  ...values,
  customColors: { ...values.customColors },
  font: cloneFontPreference(values.font),
  recentFiles: [...values.recentFiles],
  keybindings: { ...values.keybindings },
})

const cloneEntry = (key, value) => {
  if (key === 'customColors') return { ...value }
  if (key === 'font') return cloneFontPreference(value)
  if (key === 'recentFiles') return [...value]
  if (key === 'keybindings') return { ...value }
  return value
}

/** 校验并补全持久化读取到的偏好，兼容旧版本和损坏字段。 */
function sanitizePreferences(saved) {
  const raw = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  return {
    theme: THEMES.has(raw.theme) ? raw.theme : DEFAULTS.theme,
    palette: isValidPaletteId(raw.palette) ? raw.palette : DEFAULTS.palette,
    customColors: sanitizeCustomColors(raw.customColors, DEFAULT_CUSTOM_COLORS),
    font: sanitizeFontPreference(raw.font),
    fontSize: typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize) ? clampFont(raw.fontSize) : DEFAULTS.fontSize,
    tabMode: TAB_MODES.has(raw.tabMode) ? raw.tabMode : DEFAULTS.tabMode,
    wrap: typeof raw.wrap === 'boolean' ? raw.wrap : DEFAULTS.wrap,
    lineNumbers: typeof raw.lineNumbers === 'boolean' ? raw.lineNumbers : DEFAULTS.lineNumbers,
    autoPair: typeof raw.autoPair === 'boolean' ? raw.autoPair : DEFAULTS.autoPair,
    restoreSession: typeof raw.restoreSession === 'boolean' ? raw.restoreSession : DEFAULTS.restoreSession,
    autoCheckUpdates: typeof raw.autoCheckUpdates === 'boolean' ? raw.autoCheckUpdates : DEFAULTS.autoCheckUpdates,
    skippedVersion: typeof raw.skippedVersion === 'string' ? raw.skippedVersion.trim() : DEFAULTS.skippedVersion,
    lastSeenVersion: typeof raw.lastSeenVersion === 'string' ? raw.lastSeenVersion.trim() : DEFAULTS.lastSeenVersion,
    recentFiles: sanitizeRecentFiles(raw.recentFiles),
    keybindings: sanitizeKeybindingsMap(raw.keybindings),
  }
}

/** 校验单个偏好写入值；无效时返回 undefined 以保留当前有效值。 */
function normalizeEntry(key, value, current) {
  switch (key) {
    case 'theme':
      return THEMES.has(value) ? value : undefined
    case 'palette':
      return isValidPaletteId(value) ? value : undefined
    case 'customColors':
      return value && typeof value === 'object' && !Array.isArray(value)
        ? sanitizeCustomColors(value, current.customColors)
        : undefined
    case 'font':
      return value && typeof value === 'object' && !Array.isArray(value) ? sanitizeFontPreference(value) : undefined
    case 'fontSize':
      return typeof value === 'number' && Number.isFinite(value) ? clampFont(value) : undefined
    case 'tabMode':
      return TAB_MODES.has(value) ? value : undefined
    case 'wrap':
    case 'lineNumbers':
    case 'autoPair':
    case 'restoreSession':
    case 'autoCheckUpdates':
      return typeof value === 'boolean' ? value : undefined
    case 'skippedVersion':
    case 'lastSeenVersion':
      return typeof value === 'string' ? value.trim() : undefined
    case 'recentFiles':
      return Array.isArray(value) ? sanitizeRecentFiles(value) : undefined
    case 'keybindings':
      return value && typeof value === 'object' && !Array.isArray(value) ? sanitizeKeybindingsMap(value) : undefined
    default:
      return undefined
  }
}

export async function loadPreferences({ platform, onError }) {
  let saved = null
  try {
    saved = await platform.load('preferences')
  } catch (error) {
    onError?.(error)
  }
  const hasSaved = Boolean(saved && typeof saved === 'object' && !Array.isArray(saved) && Object.keys(saved).length > 0)
  const hadLastSeenVersion = Boolean(
    saved && typeof saved === 'object' && !Array.isArray(saved) && typeof saved.lastSeenVersion === 'string' && saved.lastSeenVersion.trim() !== '',
  )
  const values = sanitizePreferences(saved)
  const listeners = []

  /** 批量更新多个偏好，只通知界面并仅将本次改动字段合并落盘，返回落盘 Promise。 */
  function update(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return Promise.resolve()
    const delta = {}
    let applied = false
    for (const [key, value] of Object.entries(patch)) {
      const next = normalizeEntry(key, value, values)
      if (next === undefined) continue
      values[key] = next
      delta[key] = cloneEntry(key, next)
      applied = true
    }
    if (!applied) return Promise.resolve()
    const snapshot = cloneValues(values)
    listeners.forEach((listener) => listener(snapshot))
    const persist =
      typeof platform.patchPreferences === 'function'
        ? platform.patchPreferences(delta)
        : platform.store('preferences', snapshot)
    return Promise.resolve(persist).catch(onError)
  }

  function set(key, value) {
    return update({ [key]: value })
  }

  return {
    hasSaved,
    hadLastSeenVersion,
    get: (key) => cloneEntry(key, values[key]),
    set,
    update,
    toggle: (key) => set(key, !values[key]),

    /** step 为 0 时恢复默认字号。 */
    zoom(step) {
      const size = step ? values.fontSize + step : FONT.default
      set('fontSize', clampFont(size))
    },

    /** 立即用当前值调用一次，之后每次变化再调用。 */
    subscribe(listener) {
      listeners.push(listener)
      listener(cloneValues(values))
    },
  }
}
