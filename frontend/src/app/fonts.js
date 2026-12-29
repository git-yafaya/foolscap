// 本模块协调自定义字体与按需下载的免费商用开源字体：状态管理、下载确认、本地缓存加载与导入移除。
import { DEFAULT_FONT_PREF, getManagedFont, sanitizeFontPreference } from '../core/fonts.js'

/** 创建字体协调器；系统能力与提示弹窗均由外部注入，保持模块不碰界面。 */
export function createFonts({ platform, preferences, confirm, notify }) {
  const downloadedIds = new Set()
  const loadedKeys = new Set()
  let imported = []
  let downloading = false

  async function registerPayload(source, payload) {
    if (!payload?.family) return false
    const binary = payload.base64Data ?? payload.buffer
    if (binary && platform.registerFontFace) {
      await platform.registerFontFace(payload.family, binary)
    }
    loadedKeys.add(`${source}:${payload.id}`)
    return true
  }

  /** 启动时扫描本地字体缓存，并在偏好使用已下载/导入字体时预加载到字体表。 */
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
    if (pref.source === 'managed') {
      if (!downloadedIds.has(pref.id)) {
        preferences.set('font', { ...DEFAULT_FONT_PREF })
        return
      }
      const loaded = await ensureCachedLoaded('managed', pref.id)
      if (!loaded) {
        downloadedIds.delete(pref.id)
        preferences.set('font', { ...DEFAULT_FONT_PREF })
      }
      return
    }
    if (pref.source === 'imported') {
      if (!imported.some((item) => item.id === pref.id)) {
        preferences.set('font', { ...DEFAULT_FONT_PREF })
        return
      }
      const loaded = await ensureCachedLoaded('imported', pref.id)
      if (!loaded) {
        preferences.set('font', { ...DEFAULT_FONT_PREF })
      }
    }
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

  /** 切换至精选开源字体：已缓存时直接离线启用，未下载时先弹确认框征得同意再下载。 */
  async function selectManagedFont(id) {
    const font = getManagedFont(id)
    if (!font) return false
    if (downloading) {
      notify('正在下载字体，请稍候。')
      return false
    }

    if (downloadedIds.has(font.id)) {
      const ok = await ensureCachedLoaded('managed', font.id)
      if (ok) {
        preferences.set('font', { source: 'managed', id: font.id, family: font.family, label: font.label })
        return true
      }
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
    if (choice !== 'download') return false

    downloading = true
    notify(`正在下载字体「${font.label}」…`)
    try {
      const payload = await platform.downloadManagedFont(font.id)
      if (!payload) return false
      await registerPayload('managed', payload)
      downloadedIds.add(font.id)
      preferences.set('font', {
        source: 'managed',
        id: font.id,
        family: payload.family || font.family,
        label: font.label,
      })
      notify(`已下载并切换为「${font.label}」。`)
      return true
    } finally {
      downloading = false
    }
  }

  /** 导入本地字体文件并即时注册，供自定义字体对话框预览与应用。 */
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

  /** 移除已导入的本地字体；若当前正在使用该字体则自动恢复默认字体。 */
  async function removeImportedFont(id) {
    await platform.removeImportedFont?.(id)
    imported = imported.filter((item) => item.id !== id)
    loadedKeys.delete(`imported:${id}`)
    const current = sanitizeFontPreference(preferences.get('font'))
    if (current.source === 'imported' && current.id === id) {
      preferences.set('font', { ...DEFAULT_FONT_PREF })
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
    selectDefault: () => preferences.set('font', { ...DEFAULT_FONT_PREF }),
    selectManagedFont,
    importLocalFont,
    removeImportedFont,
    ensureImportedFontLoaded: (id) => ensureCachedLoaded('imported', id),
    listSystemFonts: async () => (await platform.listSystemFonts?.()) ?? [],
  }
}
