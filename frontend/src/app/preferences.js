// 本模块负责用户偏好：读取、修改、按改动字段增量存储，并在变化时通知界面。
import { DEFAULT_FONT_PREF, cloneFontPreference, sanitizeFontPreference } from '../core/fonts.js'
import { sanitizeKeybindingsMap } from '../core/keybindings.js'
import { normalizePathKey } from '../core/paths.js'
import { DEFAULT_CUSTOM_COLORS, isValidPaletteId, sanitizeCustomColors } from '../core/themes.js'

const FONT = { min: 10, max: 32, default: 15 }
const MAX_RECENT_FILES = 10
const WIN_UNC_PATH_RE = /^[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+/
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

/** 规范化最近打开路径比对键，支持 Windows 盘符与 UNC 共享路径忽略大小写与斜杠方向。 */
function normalizeRecentPathKey(filePath) {
  if (typeof filePath !== 'string') return ''
  const trimmed = filePath.trim()
  if (!trimmed) return ''
  return WIN_UNC_PATH_RE.test(trimmed) ? trimmed.replaceAll('/', '\\').toLowerCase() : normalizePathKey(trimmed)
}

/** 清理并去重最近打开路径列表（Windows 盘符与 UNC 路径忽略大小写与斜杠差异），最多保留 10 条。 */
function sanitizeRecentFiles(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const result = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    const key = normalizeRecentPathKey(trimmed)
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
    if (result.length >= MAX_RECENT_FILES) break
  }
  return result
}

/** 计算前后两份快捷键映射的逐命令差异（删除项以 null 表示），供跨进程按命令原子合并。 */
function diffKeybindings(prev, next) {
  const delta = {}
  for (const key of Object.keys(prev)) {
    if (!Object.hasOwn(next, key)) delta[key] = null
  }
  for (const [key, value] of Object.entries(next)) {
    if (prev[key] !== value) delta[key] = value
  }
  return delta
}

/** 清洗逐命令快捷键增量补丁，允许 null 表示恢复默认，非法/保留快捷键自动过滤。 */
function sanitizeKeybindingsPatch(rawPatch) {
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) return {}
  const delta = {}
  for (const [cmdId, rawVal] of Object.entries(rawPatch)) {
    const id = typeof cmdId === 'string' ? cmdId.trim() : ''
    if (!id) continue
    if (rawVal === null || rawVal === undefined) {
      delta[id] = null
      continue
    }
    const cleaned = sanitizeKeybindingsMap({ [id]: rawVal })
    if (Object.hasOwn(cleaned, id)) delta[id] = cleaned[id]
  }
  return delta
}

const sameRecentList = (a, b) => a.length === b.length && a.every((item, i) => item === b[i])

const sameKeybindings = (a, b) => {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  return keysA.length === keysB.length && keysA.every((k) => a[k] === b[k])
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

export async function loadPreferences({ platform, onError, notify, onCorruptBackup }) {
  let saved = null
  try {
    if (typeof platform.loadPreferencesStore === 'function') {
      const res = await platform.loadPreferencesStore()
      if (res?.status === 'corrupt_backed_up') {
        const msg = `偏好设置文件已损坏，原文件已备份至 ${res.backupPath}，已恢复默认设置。`
        onCorruptBackup?.(res.backupPath)
        if (typeof notify === 'function') notify(msg)
        else if (!onCorruptBackup) onError?.(new Error(msg))
      } else if (res?.status === 'ok') {
        saved = res.data
      }
    } else {
      saved = await platform.load('preferences')
    }
  } catch (error) {
    onError?.(error)
  }
  const hasSaved = Boolean(saved && typeof saved === 'object' && !Array.isArray(saved) && Object.keys(saved).length > 0)
  const hadLastSeenVersion = Boolean(
    saved && typeof saved === 'object' && !Array.isArray(saved) && typeof saved.lastSeenVersion === 'string' && saved.lastSeenVersion.trim() !== '',
  )
  const values = sanitizePreferences(saved)
  const listeners = []
  let writeSeq = 0

  const emitSnapshot = () => {
    const snapshot = cloneValues(values)
    listeners.forEach((listener) => listener(snapshot))
  }

  /** 使用跨进程合并后的最新磁盘结果回填本地列表/快捷键，避免多窗口状态漂移。 */
  function syncFromMerged(merged, seq) {
    if (seq !== writeSeq || !merged || typeof merged !== 'object' || Array.isArray(merged)) return
    let changed = false
    if ('recentFiles' in merged) {
      const syncedRecent = sanitizeRecentFiles(merged.recentFiles)
      if (!sameRecentList(values.recentFiles, syncedRecent)) {
        values.recentFiles = syncedRecent
        changed = true
      }
    }
    if ('keybindings' in merged) {
      const syncedKb = sanitizeKeybindingsMap(merged.keybindings)
      if (!sameKeybindings(values.keybindings, syncedKb)) {
        values.keybindings = syncedKb
        changed = true
      }
    }
    if (changed) emitSnapshot()
  }

  /** 提交增量补丁并同步服务端合并结果；不支持 patchPreferences 时回退全量 store。 */
  function persistPatch(delta) {
    const seq = ++writeSeq
    if (typeof platform.patchPreferences === 'function') {
      return Promise.resolve(platform.patchPreferences(delta))
        .then((merged) => {
          syncFromMerged(merged, seq)
          return merged
        })
        .catch(onError)
    }
    return Promise.resolve(platform.store('preferences', cloneValues(values))).catch(onError)
  }

  /** 批量更新多个偏好，只通知界面并仅将本次改动字段合并落盘，返回落盘 Promise。 */
  function update(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return Promise.resolve()
    const delta = {}
    let applied = false
    for (const [key, value] of Object.entries(patch)) {
      const next = normalizeEntry(key, value, values)
      if (next === undefined) continue
      if (key === 'keybindings' && typeof platform.patchPreferences === 'function') {
        const kbDelta = diffKeybindings(values.keybindings, next)
        values.keybindings = next
        if (Object.keys(kbDelta).length) delta.__keybindingsPatch = kbDelta
        applied = true
        continue
      }
      values[key] = next
      delta[key] = cloneEntry(key, next)
      applied = true
    }
    if (!applied) return Promise.resolve()
    emitSnapshot()
    if (typeof platform.patchPreferences === 'function' && !Object.keys(delta).length) return Promise.resolve()
    return persistPatch(delta)
  }

  function set(key, value) {
    return update({ [key]: value })
  }

  /** 原子置顶新增一条最近打开路径，避免多窗口互相覆盖彼此的最近打开记录。 */
  function addRecentFile(filePath) {
    const trimmed = typeof filePath === 'string' ? filePath.trim() : ''
    const targetKey = normalizeRecentPathKey(trimmed)
    if (!targetKey) return Promise.resolve()
    values.recentFiles = sanitizeRecentFiles([trimmed, ...values.recentFiles])
    emitSnapshot()
    return persistPatch({ __recentAdd: trimmed })
  }

  /** 原子移除一条失效的最近打开路径，避免覆盖其他窗口新写入的记录。 */
  function removeRecentFile(filePath) {
    const trimmed = typeof filePath === 'string' ? filePath.trim() : ''
    const targetKey = normalizeRecentPathKey(trimmed)
    if (!targetKey) return Promise.resolve()
    const next = values.recentFiles.filter((item) => normalizeRecentPathKey(item) !== targetKey)
    values.recentFiles = next
    emitSnapshot()
    return persistPatch({ __recentRemove: trimmed })
  }

  /** 按命令增量合并快捷键覆盖项（值为 null 表示删除该命令覆盖、恢复默认）。 */
  function patchKeybindings(rawDelta) {
    const cleanDelta = sanitizeKeybindingsPatch(rawDelta)
    if (!Object.keys(cleanDelta).length) return Promise.resolve()
    const next = { ...values.keybindings }
    for (const [cmdId, binding] of Object.entries(cleanDelta)) {
      if (binding === null) delete next[cmdId]
      else next[cmdId] = binding
    }
    values.keybindings = next
    emitSnapshot()
    return persistPatch({ __keybindingsPatch: cleanDelta })
  }

  return {
    hasSaved,
    hadLastSeenVersion,
    get: (key) => cloneEntry(key, values[key]),
    set,
    update,
    addRecentFile,
    removeRecentFile,
    patchKeybindings,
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
