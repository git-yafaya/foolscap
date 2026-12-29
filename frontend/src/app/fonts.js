// 本模块协调中英文双槽字体、按需下载的免费商用开源字体、本地缓存预加载与本地字体导入移除。
import {
  DEFAULT_CJK_SLOT,
  DEFAULT_FONT_PREF,
  DEFAULT_LATIN_SLOT,
  LATIN_UNICODE_RANGE,
  applyQuickFontChoice,
  cloneFontPreference,
  getManagedFont,
  sanitizeFontPreference,
} from '../core/fonts.js'

const LATIN_BINARY_PREFIX = '__FoolscapLatin__'

/** 创建字体协调器；系统能力与提示弹窗均由外部注入，保持模块不碰界面。 */
export function createFonts({ platform, preferences, confirm, notify }) {
  const downloadedIds = new Set()
  const loadedKeys = new Set()
  let imported = []
  let downloading = false

  /** 注册完整字体与拉丁字符隔离别名，使同一二进制文件可用于中文槽位或英文槽位。 */
  async function registerPayload(source, payload) {
    if (!payload?.family) return false
    const binary = payload.base64Data ?? payload.buffer
    if (binary && platform.registerFontFace) {
      await platform.registerFontFace(payload.family, binary)
      await platform.registerFontFace(`${LATIN_BINARY_PREFIX}${payload.family}`, binary, {
        unicodeRange: LATIN_UNICODE_RANGE,
      })
    }
    loadedKeys.add(`${source}:${payload.id}`)
    return true
  }

  async function ensureCachedLoaded(source, id) {
    const key = `${source}:${id}`
    if (loadedKeys.has(key)) return true
    try {
      const payload = await platform.loadCachedFont?.(source, id)
      if (!payload) return false
      return await registerPayload(source, payload)
    } catch {
      return false
    }
  }

  /** 启动时恢复单个槽位对应的本地缓存字体；文件缺失时仅回退该槽位。 */
  async function restoreSlot(slot, fallbackSlot) {
    if (slot.source === 'managed') {
      if (!downloadedIds.has(slot.id)) return { slot: { ...fallbackSlot }, reset: true }
      const ok = await ensureCachedLoaded('managed', slot.id)
      if (!ok) {
        downloadedIds.delete(slot.id)
        return { slot: { ...fallbackSlot }, reset: true }
      }
      return { slot, reset: false }
    }
    if (slot.source === 'imported') {
      if (!imported.some((item) => item.id === slot.id)) return { slot: { ...fallbackSlot }, reset: true }
      const ok = await ensureCachedLoaded('imported', slot.id)
      if (!ok) return { slot: { ...fallbackSlot }, reset: true }
      return { slot, reset: false }
    }
    return { slot, reset: false }
  }

  /** 启动时扫描本地字体缓存，并为中英文两个槽位预加载已缓存的托管/导入字体。 */
  async function init() {
    downloadedIds.clear()
    imported = []
    try {
      const state = await platform.getFontsState?.()
      for (const id of state?.downloadedIds ?? []) {
        if (typeof id === 'string' && id.trim()) downloadedIds.add(id.trim())
      }
      imported = Array.isArray(state?.imported)
        ? state.imported
            .filter((item) => item && typeof item.id === 'string' && typeof item.family === 'string')
            .map((item) => ({
              id: item.id,
              label: item.label || item.family,
              family: item.family,
              format: item.format || '',
            }))
        : []
    } catch {
      // 字体目录不可读时退回默认字体，不阻塞启动。
    }

    const pref = sanitizeFontPreference(preferences.get('font'))
    const cjkResult = await restoreSlot(pref.cjk, DEFAULT_CJK_SLOT)
    const latinResult = await restoreSlot(pref.latin, DEFAULT_LATIN_SLOT)
    if (cjkResult.reset || latinResult.reset) {
      preferences.set('font', { cjk: cjkResult.slot, latin: latinResult.slot })
    }
  }

  /** 确保精选开源字体已就绪（未下载时先弹确认框并下载注册），不直接修改用户偏好。 */
  async function ensureManagedFont(id) {
    const font = getManagedFont(id)
    if (!font) return null
    if (downloading) {
      notify('正在下载字体，请稍候。')
      return null
    }

    if (downloadedIds.has(font.id)) {
      const ok = await ensureCachedLoaded('managed', font.id)
      if (ok) return { id: font.id, family: font.family, label: font.label }
      // 磁盘缓存文件已丢失时清除本地标记，转为引导重新下载。
      downloadedIds.delete(font.id)
    }

    const choice = await confirm({
      title: `下载「${font.label}」字体`,
      message: `「${font.label}」为免费商用开源字体（${font.license}，约 ${font.sizeHint}），下载后保存在本地数据目录，离线也可使用。是否立即下载？`,
      actions: [
        { id: 'cancel', label: '取消' },
        { id: 'download', label: '下载并应用', kind: 'primary' },
      ],
    })
    if (choice !== 'download') return null

    downloading = true
    notify(`正在下载字体「${font.label}」…`)
    try {
      const payload = await platform.downloadManagedFont(font.id)
      if (!payload) return null
      await registerPayload('managed', payload)
      downloadedIds.add(font.id)
      notify(`已下载字体「${font.label}」。`)
      return {
        id: font.id,
        family: payload.family || font.family,
        label: font.label,
      }
    } finally {
      downloading = false
    }
  }

  /** 在快捷菜单中切换精选开源字体：确保字体就绪后按中英文智能搭配写入偏好。 */
  async function selectManagedFont(id) {
    const ready = await ensureManagedFont(id)
    if (!ready) return false
    const next = applyQuickFontChoice(preferences.get('font'), ready.id)
    preferences.set('font', next)
    return true
  }

  /** 导入本地字体文件并即时注册，供自定义字体对话框在中英文任一槽位预览与应用。 */
  async function importLocalFont() {
    const payload = await platform.importLocalFont?.()
    if (!payload) return null
    await registerPayload('imported', payload)
    const meta = {
      id: payload.id,
      label: payload.label || payload.family,
      family: payload.family,
      format: payload.format || '',
    }
    const existing = imported.findIndex((item) => item.id === meta.id)
    if (existing >= 0) imported[existing] = meta
    else imported = [...imported, meta]
    return meta
  }

  /** 移除已导入的本地字体；若中英文任一槽位正使用该字体则仅恢复对应槽位为默认。 */
  async function removeImportedFont(id) {
    await platform.removeImportedFont?.(id)
    imported = imported.filter((item) => item.id !== id)
    loadedKeys.delete(`imported:${id}`)
    const current = sanitizeFontPreference(preferences.get('font'))
    const resetCjk = current.cjk.source === 'imported' && current.cjk.id === id
    const resetLatin = current.latin.source === 'imported' && current.latin.id === id
    if (resetCjk || resetLatin) {
      preferences.set('font', {
        cjk: resetCjk ? { ...DEFAULT_CJK_SLOT } : current.cjk,
        latin: resetLatin ? { ...DEFAULT_LATIN_SLOT } : current.latin,
      })
    }
  }

  return {
    init,
    isDownloaded: (id) => downloadedIds.has(id),
    getState: () => ({
      downloadedIds: [...downloadedIds],
      imported: imported.map((item) => ({ ...item })),
    }),
    getImportedFonts: () => imported.map((item) => ({ ...item })),
    selectDefault: () => preferences.set('font', cloneFontPreference(DEFAULT_FONT_PREF)),
    ensureManagedFont,
    selectManagedFont,
    importLocalFont,
    removeImportedFont,
    ensureImportedFontLoaded: (id) => ensureCachedLoaded('imported', id),
    listSystemFonts: async () => (await platform.listSystemFonts?.()) ?? [],
  }
}
