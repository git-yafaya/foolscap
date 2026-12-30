// 本模块是页面与系统之间唯一的接口：在 Wails 桌面壳中调用 Go，在浏览器预览时回退到网页接口。

// 分块大小取 3 和 4 的对应倍数，避免单块编码产生中间填充符，同时防止大文件爆栈。
const B64_BYTES_CHUNK = 32766
const B64_CHARS_CHUNK = 43688
// 超过 256 KB 的文件在桌面端走二进制 HTTP 通道，绕开 Wails JSON + Base64 膨胀开销。
const BLOB_TRANSFER_THRESHOLD = 256 * 1024
// 架构边界约束（test/architecture.test.js 强制 ALLOWED['platform.js'] = []）：platform.js 不得依赖 core/，
// 因此浏览器回退路径去重在此独立维护一份规则，需与 core/paths.js 的 normalizePathKey 保持完全一致（由测试校验）。
const WIN_DRIVE_PATH_RE = /^[a-z]:[\\/]/i
const WIN_UNC_PATH_RE = /^[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+/
const MAX_RECENT_FILES = 10

const goApp = () => (typeof window !== 'undefined' ? (window.go?.desktop?.App ?? window.go?.main?.App) : undefined)
const wailsRuntime = () => (typeof window !== 'undefined' ? window.runtime : undefined)

/** 规范化最近打开路径比对键，语义与 core/paths.js 的 normalizePathKey 保持一致。 */
function normalizeRecentKey(filePath) {
  if (typeof filePath !== 'string') return ''
  const trimmed = filePath.trim()
  if (!trimmed) return ''
  return WIN_DRIVE_PATH_RE.test(trimmed) || WIN_UNC_PATH_RE.test(trimmed)
    ? trimmed.replaceAll('/', '\\').toLowerCase()
    : trimmed
}

/** 字节数组转 Base64 字符串；优先使用运行时原生实现，旧环境回退分块编码。 */
export function bytesToBase64(bytes) {
  if (!bytes?.length) return ''
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
  const parts = []
  for (let i = 0; i < bytes.length; i += B64_BYTES_CHUNK) {
    const chunk = bytes.subarray(i, i + B64_BYTES_CHUNK)
    parts.push(btoa(String.fromCharCode(...chunk)))
  }
  return parts.join('')
}

/** Base64 字符串转字节数组；优先使用运行时原生实现，旧环境回退分块解码。 */
export function base64ToBytes(base64) {
  if (!base64) return new Uint8Array(0)
  const clean = /\s/.test(base64) ? base64.replace(/\s+/g, '') : base64
  if (!clean) return new Uint8Array(0)
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(clean)
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  const bytes = new Uint8Array((clean.length * 3) / 4 - padding)
  let offset = 0
  for (let i = 0; i < clean.length; i += B64_CHARS_CHUNK) {
    const binary = atob(clean.slice(i, i + B64_CHARS_CHUNK))
    for (let j = 0; j < binary.length; j++) bytes[offset++] = binary.charCodeAt(j)
  }
  return bytes
}

/** 凭一次性令牌经二进制通道读取原始字节。 */
async function fetchBlob(token, label) {
  const response = await fetch(`/__foolscap_blob/${encodeURIComponent(token)}`)
  if (!response.ok) throw new Error(`读取${label}失败（HTTP ${response.status}）。`)
  return new Uint8Array(await response.arrayBuffer())
}

/** 将 Go 返回的文件载荷解为 Uint8Array；大文件通过一次性二进制 blobToken 通道拉取原始字节。 */
async function decodeFile(file) {
  if (!file) return null
  let bytes
  if (file.blobToken) {
    bytes = await fetchBlob(file.blobToken, '大文件内容')
  } else {
    bytes = base64ToBytes(file.bytes)
  }
  return {
    name: file.name,
    path: file.path,
    bytes,
    modTime: file.modTime ?? null,
  }
}

/** 逐个解码批量文件载荷；单文件拉取失败时收集错误，不影响其余文件打开。 */
async function decodeBatchResult(res) {
  const rawFiles = Array.isArray(res?.files) ? res.files : []
  const errors = Array.isArray(res?.errors) ? res.errors.filter((e) => typeof e === 'string' && e.trim()) : []
  const files = []
  for (const raw of rawFiles) {
    try {
      const decoded = await decodeFile(raw)
      if (decoded) files.push(decoded)
    } catch (error) {
      errors.push(error?.message || `无法读取“${raw?.name || '文件'}”。`)
    }
  }
  return { files, errors }
}

/** 当前是否具备按真实路径读取磁盘文件的能力。 */
export const canReadPaths = () => Boolean(goApp())

/** 弹出选择框并读取文件，返回 [{ name, path, bytes, modTime }]；取消时返回空数组。 */
export async function openFiles() {
  const app = goApp()
  if (app) return Promise.all(((await app.OpenFiles()) ?? []).map(decodeFile))
  return new Promise((resolve, reject) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true })
    input.addEventListener('change', () => readFiles(input.files).then(resolve, reject))
    input.addEventListener('cancel', () => resolve([]))
    input.click()
  })
}

/** 弹出选择框并逐个读取文件，返回 { files, errors }；单文件失败不阻断其余文件打开。 */
export async function openFilesBatch() {
  const app = goApp()
  if (app?.OpenFilesBatch) return decodeBatchResult(await app.OpenFilesBatch())
  return { files: await openFiles(), errors: [] }
}

/** 读取浏览器拖进窗口的文件，返回值与 openFiles 相同。 */
export function readFiles(files) {
  return Promise.all(
    // 浏览器拿不到真实路径，所以 path 和 modTime 一律为 null。
    [...files].map(async (file) => ({
      name: file.name,
      path: null,
      bytes: new Uint8Array(await file.arrayBuffer()),
      modTime: null,
    })),
  )
}

/** 按路径读取单个磁盘文件；浏览器预览或文件已不存在时返回 null。 */
export async function readFileByPath(path) {
  const app = goApp()
  if (!app || !path) return null
  return decodeFile(await app.ReadFile(path))
}

/** 按路径批量读取磁盘文件；浏览器预览时返回空数组。 */
export async function readFilesByPaths(paths) {
  const app = goApp()
  if (!app || !paths?.length) return []
  return Promise.all(((await app.ReadFiles(paths)) ?? []).map(decodeFile))
}

/** 按路径批量读取磁盘文件并返回 { files, errors }；单文件失败不阻断其余文件打开。 */
export async function readFilesByPathsBatch(paths) {
  const app = goApp()
  if (!app || !paths?.length) return { files: [], errors: [] }
  if (app.ReadFilesBatch) return decodeBatchResult(await app.ReadFilesBatch(paths))
  return { files: await readFilesByPaths(paths), errors: [] }
}

/** 保存文件，返回最终的 { name, path, modTime, conflict, destExists }；用户取消时返回 null。 */
export async function saveFile({
  name,
  path,
  bytes,
  saveAs = false,
  expectedModTime = 0,
  force = false,
  renameTo = '',
  overwriteDest = false,
}) {
  const app = goApp()
  if (app) {
    if (bytes?.length > BLOB_TRANSFER_THRESHOLD && typeof app.PrepareUploadBlob === 'function' && typeof fetch === 'function') {
      const uploadToken = await app.PrepareUploadBlob()
      if (uploadToken) {
        const response = await fetch(`/__foolscap_upload/${encodeURIComponent(uploadToken)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bytes,
        })
        if (!response.ok) throw new Error(`上传大文件保存内容失败（HTTP ${response.status}）。`)
        return app.SaveFile({
          name,
          path: path ?? '',
          bytes: '',
          blobToken: uploadToken,
          saveAs: Boolean(saveAs),
          expectedModTime: expectedModTime ?? 0,
          force: Boolean(force),
          renameTo: renameTo || '',
          overwriteDest: Boolean(overwriteDest),
        })
      }
    }
    return app.SaveFile({
      name,
      path: path ?? '',
      bytes: bytesToBase64(bytes),
      saveAs: Boolean(saveAs),
      expectedModTime: expectedModTime ?? 0,
      force: Boolean(force),
      renameTo: renameTo || '',
      overwriteDest: Boolean(overwriteDest),
    })
  }
  const downloadName = renameTo || name
  const url = URL.createObjectURL(new Blob([bytes]))
  Object.assign(document.createElement('a'), { href: url, download: downloadName }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return { name: downloadName, path, modTime: null, conflict: false, destExists: false }
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch (cause) {
    throw new Error('无法写入剪贴板，请选中文字后按 Ctrl+C 复制。', { cause })
  }
}

/** 打印当前文档内容。 */
export function printPage() {
  if (typeof window !== 'undefined') window.print?.()
}

/** 当前是否支持在系统资源管理器中定位文件。 */
export const canRevealInExplorer = () => Boolean(goApp()?.RevealInExplorer)

/** 在 Windows 资源管理器中打开文件所在目录并选中该文件。 */
export async function revealInExplorer(filePath) {
  const app = goApp()
  if (!app?.RevealInExplorer || !filePath) return false
  await app.RevealInExplorer(filePath)
  return true
}

/** 批量查询磁盘文件是否存在及最新修改时间；浏览器预览返回空数组。 */
export async function statFiles(paths) {
  const app = goApp()
  if (!app?.StatFiles || !paths?.length) return []
  return (await app.StatFiles(paths)) ?? []
}

/** 用系统默认浏览器或邮件程序打开链接，只放行网页与邮件协议。 */
export async function openLink(url) {
  if (!/^(https?:|mailto:)/i.test(url)) throw new Error('出于安全考虑，只支持打开网页和邮件链接。')
  const app = goApp()
  if (app) return app.OpenLink(url)
  window.open(url, '_blank', 'noopener,noreferrer')
}

/** 读取 Markdown 同目录下的相对路径本地图片，返回 data:image/... 地址；浏览器预览返回 null。 */
export async function readLocalImage(docPath, src) {
  const app = goApp()
  if (!app || !docPath || !src) return null
  const dataUrl = await app.ReadLocalImage(docPath, src)
  return typeof dataUrl === 'string' && /^data:image\//i.test(dataUrl) ? dataUrl : null
}

/** 将 Markdown 中的相对或 file:// 本地链接解析为安全的本地绝对路径；浏览器预览返回 null。 */
export async function resolveLocalLink(docPath, href) {
  const app = goApp()
  if (!app?.ResolveLocalLink) return null
  return app.ResolveLocalLink(docPath ?? '', href ?? '')
}

/** 按文件类型打开本地相对或 file:// 链接：文本类返回 { action: 'editor', path }，网页/PDF/媒体等交由系统打开并返回 { action: 'external', path }；浏览器预览返回 null。 */
export async function openLocalLink(docPath, rawHref, preferEditor = false) {
  const app = goApp()
  if (!app?.OpenLocalLink) return null
  const res = await app.OpenLocalLink(docPath ?? '', rawHref ?? '', Boolean(preferEditor))
  if (!res || typeof res !== 'object') return null
  return {
    action: typeof res.action === 'string' ? res.action : '',
    path: typeof res.path === 'string' ? res.path : '',
  }
}

/** 读取软件自己的数据，没有时返回 null。 */
export async function load(key) {
  const app = goApp()
  const raw = app ? await app.Load(key) : localStorage.getItem(key)
  return raw ? JSON.parse(raw) : null
}

/** 存不下时抛错，由调用方提示用户。 */
export async function store(key, value) {
  const raw = JSON.stringify(value)
  const app = goApp()
  if (app) await app.Store(key, raw)
  else localStorage.setItem(key, raw)
}

/** 删除软件持久化键值（用于独立窗口正常关闭后清理临时草稿）。 */
export async function removeStore(key) {
  if (!key) return
  const app = goApp()
  if (app?.RemoveStore) await app.RemoveStore(key)
  else if (typeof localStorage !== 'undefined') localStorage.removeItem(key)
}

/** 读取偏好设置存储；桌面端区分缺失与损坏备份，底层 I/O 失败直接抛错。 */
export async function loadPreferencesStore() {
  const app = goApp()
  if (app?.LoadPreferencesStore) {
    const res = await app.LoadPreferencesStore()
    return {
      status: typeof res?.status === 'string' && res.status ? res.status : 'ok',
      backupPath: typeof res?.backupPath === 'string' ? res.backupPath : '',
      data: res?.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : {},
    }
  }
  if (app?.Load) {
    const raw = await app.Load('preferences')
    if (!raw) return { status: 'missing', backupPath: '', data: {} }
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('偏好设置格式无效。')
    }
    return { status: 'ok', backupPath: '', data: parsed }
  }
  if (typeof localStorage === 'undefined') return { status: 'missing', backupPath: '', data: {} }
  const raw = localStorage.getItem('preferences')
  if (!raw) return { status: 'missing', backupPath: '', data: {} }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid preferences store')
    }
    return { status: 'ok', backupPath: '', data: parsed }
  } catch {
    const backupKey = 'preferences_corrupt_backup'
    localStorage.setItem(backupKey, raw)
    localStorage.setItem('preferences', '{}')
    return { status: 'corrupt_backed_up', backupPath: `localStorage:${backupKey}`, data: {} }
  }
}

/** 读取草稿存储；桌面端区分缺失、损坏备份与底层 I/O 失败，I/O 失败直接抛错以保护原文件。 */
export async function loadDraftsStore(key) {
  if (!key) return { status: 'missing', backupPath: '', raw: '' }
  const app = goApp()
  if (app?.LoadDraftsStore) {
    const res = await app.LoadDraftsStore(key)
    return {
      status: typeof res?.status === 'string' && res.status ? res.status : 'ok',
      backupPath: typeof res?.backupPath === 'string' ? res.backupPath : '',
      raw: typeof res?.raw === 'string' ? res.raw : '',
    }
  }
  if (app?.Load) {
    const raw = await app.Load(key)
    if (!raw) return { status: 'missing', backupPath: '', raw: '' }
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') throw new SyntaxError('草稿格式无效。')
    return { status: 'ok', backupPath: '', raw }
  }
  if (typeof localStorage === 'undefined') return { status: 'missing', backupPath: '', raw: '' }
  const raw = localStorage.getItem(key)
  if (!raw) return { status: 'missing', backupPath: '', raw: '' }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') throw new Error('invalid drafts store')
    return { status: 'ok', backupPath: '', raw }
  } catch {
    const backupKey = `${key}_corrupt_backup`
    localStorage.setItem(backupKey, raw)
    localStorage.removeItem(key)
    return { status: 'corrupt_backed_up', backupPath: `localStorage:${backupKey}`, raw: '' }
  }
}

/** 仅合并写入本次改动的顶层偏好字段及原子增量操作（__recentAdd / __recentRemove / __keybindingsPatch）。 */
export async function patchPreferences(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) return null
  const app = goApp()
  if (app?.PatchPreferences) {
    const raw = await app.PatchPreferences(JSON.stringify(patch))
    return raw ? JSON.parse(raw) : null
  }
  let base = {}
  if (typeof localStorage !== 'undefined') {
    const raw = localStorage.getItem('preferences')
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          base = parsed
        } else {
          localStorage.setItem('preferences_corrupt_backup', raw)
        }
      } catch {
        localStorage.setItem('preferences_corrupt_backup', raw)
      }
    }
  }
  const merged = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__recentAdd' || k === '__recentRemove' || k === '__keybindingsPatch') continue
    merged[k] = v
  }
  if (typeof patch.__recentAdd === 'string') {
    const trimmed = patch.__recentAdd.trim()
    const targetKey = normalizeRecentKey(trimmed)
    if (targetKey) {
      const prev = Array.isArray(merged.recentFiles) ? merged.recentFiles : []
      const next = [trimmed]
      const seen = new Set([targetKey])
      for (const item of prev) {
        if (typeof item !== 'string') continue
        const itemTrimmed = item.trim()
        const key = normalizeRecentKey(itemTrimmed)
        if (!key || seen.has(key)) continue
        seen.add(key)
        next.push(itemTrimmed)
        if (next.length >= MAX_RECENT_FILES) break
      }
      merged.recentFiles = next
    }
  }
  if (typeof patch.__recentRemove === 'string') {
    const targetKey = normalizeRecentKey(patch.__recentRemove)
    if (targetKey) {
      const prev = Array.isArray(merged.recentFiles) ? merged.recentFiles : []
      merged.recentFiles = prev.filter((item) => normalizeRecentKey(item) !== targetKey)
    }
  }
  if (patch.__keybindingsPatch && typeof patch.__keybindingsPatch === 'object' && !Array.isArray(patch.__keybindingsPatch)) {
    const prevKb =
      merged.keybindings && typeof merged.keybindings === 'object' && !Array.isArray(merged.keybindings)
        ? merged.keybindings
        : {}
    const nextKb = { ...prevKb }
    for (const [cmdId, binding] of Object.entries(patch.__keybindingsPatch)) {
      if (!cmdId) continue
      if (binding === null || binding === undefined) delete nextKb[cmdId]
      else if (typeof binding === 'string') nextKb[cmdId] = binding
    }
    merged.keybindings = nextKb
  }
  if (typeof localStorage !== 'undefined') localStorage.setItem('preferences', JSON.stringify(merged))
  return merged
}

/** 读取红笔标注存储；桌面端区分缺失与损坏备份，底层 I/O 失败则直接抛错以保护原文件。 */
export async function loadAnnotationsStore() {
  const app = goApp()
  if (app?.LoadAnnotationsStore) {
    const res = await app.LoadAnnotationsStore()
    return {
      status: typeof res?.status === 'string' && res.status ? res.status : 'ok',
      backupPath: typeof res?.backupPath === 'string' ? res.backupPath : '',
      files: res?.files && typeof res.files === 'object' && !Array.isArray(res.files) ? res.files : {},
    }
  }
  if (typeof localStorage === 'undefined') return { status: 'missing', backupPath: '', files: {} }
  const raw = localStorage.getItem('annotations')
  if (!raw) return { status: 'missing', backupPath: '', files: {} }
  try {
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !parsed.files ||
      typeof parsed.files !== 'object' ||
      Array.isArray(parsed.files)
    ) {
      throw new Error('invalid annotations store')
    }
    return { status: 'ok', backupPath: '', files: parsed.files }
  } catch {
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)
    const backupKey = `annotations.corrupt-${stamp}`
    localStorage.setItem(backupKey, raw)
    localStorage.setItem('annotations', JSON.stringify({ version: 1, files: {} }))
    return { status: 'corrupt_backed_up', backupPath: backupKey, files: {} }
  }
}

/** 按路径键及条目级增量合并当前窗口修改过的红笔标注，空变更直接返回不触碰存储。 */
export async function patchAnnotationsStore({ updates = {}, deletes = [], itemPatches = {} } = {}) {
  const cleanUpdates = updates && typeof updates === 'object' && !Array.isArray(updates) ? updates : {}
  const cleanDeletes = Array.isArray(deletes) ? deletes.filter((key) => typeof key === 'string' && key) : []
  const cleanItemPatches = {}
  if (itemPatches && typeof itemPatches === 'object' && !Array.isArray(itemPatches)) {
    for (const [pathKey, patch] of Object.entries(itemPatches)) {
      if (typeof pathKey !== 'string' || !pathKey || !patch || typeof patch !== 'object' || Array.isArray(patch)) continue
      const upserts = Array.isArray(patch.upserts)
        ? patch.upserts.filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id)
        : []
      const deletedIds = Array.isArray(patch.deletedIds)
        ? patch.deletedIds.filter((id) => typeof id === 'string' && id)
        : []
      if (upserts.length || deletedIds.length) cleanItemPatches[pathKey] = { upserts, deletedIds }
    }
  }
  const hasItemPatches = Object.keys(cleanItemPatches).length > 0
  if (!Object.keys(cleanUpdates).length && !cleanDeletes.length && !hasItemPatches) return
  const app = goApp()
  if (app?.PatchAnnotationsStore) {
    const payload = hasItemPatches
      ? { updates: cleanUpdates, deletes: cleanDeletes, itemPatches: cleanItemPatches }
      : { updates: cleanUpdates, deletes: cleanDeletes }
    await app.PatchAnnotationsStore(JSON.stringify(payload))
    return
  }
  if (typeof localStorage === 'undefined') return
  const raw = localStorage.getItem('annotations')
  let files = {}
  if (raw) {
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      (parsed.files != null && (typeof parsed.files !== 'object' || Array.isArray(parsed.files)))
    ) {
      throw new Error('红笔标注存储格式异常，已中止覆盖写入。')
    }
    files = { ...(parsed.files ?? {}) }
  }
  for (const key of cleanDeletes) delete files[key]
  for (const [key, list] of Object.entries(cleanUpdates)) files[key] = list
  for (const [pathKey, { upserts, deletedIds }] of Object.entries(cleanItemPatches)) {
    const existing = Array.isArray(files[pathKey]) ? files[pathKey] : []
    const deletedSet = new Set(deletedIds)
    const byId = new Map()
    for (const item of existing) {
      if (item && typeof item === 'object' && typeof item.id === 'string' && item.id && !deletedSet.has(item.id)) {
        byId.set(item.id, item)
      }
    }
    for (const item of upserts) byId.set(item.id, item)
    const mergedList = [...byId.values()].sort(
      (a, b) => (Number(a.from) || 0) - (Number(b.from) || 0) || (Number(a.to) || 0) - (Number(b.to) || 0) || (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0),
    )
    if (mergedList.length) files[pathKey] = mergedList
    else delete files[pathKey]
  }
  localStorage.setItem('annotations', JSON.stringify({ version: 1, files }))
}

/** 当前是否支持拉起新的独立桌面窗口（多标签拖出与单标签一窗一档）。 */
export const canSpawnWindow = () => Boolean(goApp()?.SpawnNewWindow && goApp()?.SpawnWindowWithDraft)

/** 获取当前窗口会话信息（主窗口/独立窗口、会话标识、单次交接草稿与两阶段确认令牌）。 */
export async function getWindowSession() {
  const app = goApp()
  if (!app?.GetWindowSession) return { isSecondary: false, sessionId: '', handoffDraft: '', handoffToken: '' }
  const info = await app.GetWindowSession()
  return {
    isSecondary: Boolean(info?.isSecondary),
    sessionId: typeof info?.sessionId === 'string' ? info.sessionId.trim() : '',
    handoffDraft: typeof info?.handoffDraft === 'string' ? info.handoffDraft : '',
    handoffToken: typeof info?.handoffToken === 'string' ? info.handoffToken.trim() : '',
  }
}

/** 确认交接草稿已落盘接管，通知桌面壳清理对应的一次性 handoff 文件。 */
export async function ackHandoff(token) {
  const clean = typeof token === 'string' ? token.trim() : ''
  if (!clean) return
  await goApp()?.AckHandoff?.(clean)
}

/** 读取崩溃或中断遗留的孤儿草稿列表（不立即删除，需调用方落盘后逐条确认）。 */
export async function readOrphanDrafts() {
  const app = goApp()
  if (app?.ReadOrphanDrafts) {
    const list = await app.ReadOrphanDrafts()
    if (!Array.isArray(list)) return []
    return list
      .filter((item) => item && typeof item.raw === 'string' && item.raw.trim())
      .map((item) => ({
        kind: typeof item.kind === 'string' ? item.kind.trim() : '',
        key: typeof item.key === 'string' ? item.key.trim() : '',
        raw: item.raw,
      }))
  }
  if (app?.ConsumeOrphanDrafts) {
    const list = await app.ConsumeOrphanDrafts()
    return Array.isArray(list)
      ? list.filter((raw) => typeof raw === 'string' && raw.trim()).map((raw) => ({ kind: 'legacy', key: '', raw }))
      : []
  }
  return []
}

/** 确认指定孤儿草稿已落盘接管，通知桌面壳清理对应临时文件。 */
export async function ackOrphanDraft(kind, key) {
  const cleanKind = typeof kind === 'string' ? kind.trim() : ''
  const cleanKey = typeof key === 'string' ? key.trim() : ''
  if (!cleanKind || !cleanKey || cleanKind === 'legacy') return
  await goApp()?.AckOrphanDraft?.(cleanKind, cleanKey)
}

/** 取出并清理崩溃遗留的独立窗口临时草稿列表（兼容旧调用方）。 */
export async function consumeOrphanDrafts() {
  const app = goApp()
  if (!app?.ConsumeOrphanDrafts) return []
  const list = await app.ConsumeOrphanDrafts()
  return Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item.trim()) : []
}

/** 拉起新的独立前景窗口并可选打开指定本地文件路径。 */
export async function spawnNewWindow(paths = []) {
  const app = goApp()
  if (!app?.SpawnNewWindow) return false
  const clean = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.trim()) : []
  await app.SpawnNewWindow(clean)
  return true
}

/** 通过原子交接文件拉起新独立窗口并转移完整文档草稿，支持指定屏幕位置。 */
export async function spawnWindowWithDraft({ draftJson, screenX = 0, screenY = 0, hasPos = false } = {}) {
  const app = goApp()
  if (!app?.SpawnWindowWithDraft || !draftJson) return false
  await app.SpawnWindowWithDraft({
    draftJson: String(draftJson),
    screenX: Math.round(Number(screenX) || 0),
    screenY: Math.round(Number(screenY) || 0),
    hasPos: Boolean(hasPos),
  })
  return true
}

/** 启动原生桌面标签拖拽会话（记录标签外观与抓手偏移）；浏览器预览为无操作并返回 false。 */
export async function startTabDrag(info = {}) {
  const app = goApp()
  if (!app?.StartTabDrag) return false
  await app.StartTabDrag({
    title: String(info?.title ?? ''),
    dirty: Boolean(info?.dirty),
    grabOffsetX: Math.round(Number(info?.grabOffsetX) || 0),
    grabOffsetY: Math.round(Number(info?.grabOffsetY) || 0),
    tabWidth: Math.round(Number(info?.tabWidth) || 0),
    paperHex: String(info?.paperHex ?? ''),
    inkHex: String(info?.inkHex ?? ''),
    accentHex: String(info?.accentHex ?? ''),
  })
  return true
}

/** 切换标签拖拽是否已脱离标签栏（显示/隐藏随光标移动的原生悬浮标签并探测目标窗口）。 */
export async function setTabDragDetached(detached) {
  const app = goApp()
  if (!app?.SetTabDragDetached) return { hasTarget: false }
  const res = await app.SetTabDragDetached(Boolean(detached))
  return { hasTarget: Boolean(res?.hasTarget) }
}

/** 结束标签拖拽会话并执行跨窗口停靠、单开新窗口或移动自身窗口；浏览器预览返回 { action: 'none' }。 */
export async function endTabDrag(req = {}) {
  const app = goApp()
  if (!app?.EndTabDrag) return { action: 'none' }
  const res = await app.EndTabDrag({
    detached: Boolean(req?.detached),
    cancel: Boolean(req?.cancel),
    isSingleDocSource: Boolean(req?.isSingleDocSource),
    draftJson: typeof req?.draftJson === 'string' ? req.draftJson : '',
  })
  return { action: typeof res?.action === 'string' && res.action ? res.action : 'none' }
}

/** 订阅跨窗口标签拖拽悬停事件，用于绘制或清除目标标签栏插入线；返回取消订阅函数。 */
export function onTabDragHover(handler) {
  const runtime = wailsRuntime()
  if (!runtime?.EventsOn || typeof handler !== 'function') return () => {}
  const off = runtime.EventsOn('foolscap:tab-drag-hover', (payload) => {
    if (!payload || typeof payload !== 'object') {
      handler({ active: false, clientX: 0 })
      return
    }
    handler({
      active: Boolean(payload.active),
      clientX: Number.isFinite(Number(payload.clientX)) ? Number(payload.clientX) : 0,
    })
  })
  return typeof off === 'function' ? off : () => {}
}

/** 订阅其他窗口拖入标签的接收事件，返回取消订阅函数。 */
export function onAcceptTab(handler) {
  const runtime = wailsRuntime()
  if (!runtime?.EventsOn || typeof handler !== 'function') return () => {}
  const off = runtime.EventsOn('foolscap:accept-tab', (payload) => {
    if (!payload || typeof payload !== 'object') return
    handler({
      token: typeof payload.token === 'string' ? payload.token.trim() : '',
      draftJson: typeof payload.draftJson === 'string' ? payload.draftJson : '',
      clientX: payload.clientX == null || !Number.isFinite(Number(payload.clientX)) ? null : Number(payload.clientX),
    })
  })
  return typeof off === 'function' ? off : () => {}
}

/** 将当前窗口激活至系统前台（保留置顶状态）。 */
export async function bringWindowToFront() {
  await goApp()?.BringWindowToFront?.()
}

/** 取出启动时通过命令行传入的文件列表；浏览器预览返回空数组。 */
export async function consumeStartupFiles() {
  const app = goApp()
  if (!app) return []
  return Promise.all(((await app.ConsumeStartupFiles()) ?? []).map(decodeFile))
}

/** 取出启动时通过命令行传入的文件并返回 { files, errors }；旧桌面端自动回退到 ConsumeStartupFiles。 */
export async function consumeStartupFilesBatch() {
  const app = goApp()
  if (!app) return { files: [], errors: [] }
  if (app.ConsumeStartupFilesBatch) return decodeBatchResult(await app.ConsumeStartupFilesBatch())
  return { files: await consumeStartupFiles(), errors: [] }
}

/** 订阅第二个实例发来的命令行文件路径。 */
export function onOpenPaths(handler) {
  const runtime = wailsRuntime()
  if (!runtime?.EventsOn) return false
  runtime.EventsOn('foolscap:open-paths', (...args) => {
    const paths = Array.isArray(args[0]) ? args[0] : args.filter((arg) => typeof arg === 'string')
    if (paths.length) handler(paths)
  })
  return true
}

/** 注册 Wails 原生文件拖放，返回是否启用了原生路径拖放。 */
export function onNativeFileDrop(handler) {
  const runtime = wailsRuntime()
  if (!runtime?.OnFileDrop) return false
  runtime.OnFileDrop((_x, _y, paths) => {
    if (Array.isArray(paths) && paths.length) handler(paths)
  }, false)
  return true
}

/** 订阅窗口关闭前事件，捕获同步异常与异步拒绝，避免退出阶段报错被静默吞掉。 */
export function onBeforeClose(handler, { onError } = {}) {
  const runtime = wailsRuntime()
  if (!runtime?.EventsOn) return false
  const report = (error) => {
    if (typeof onError === 'function') onError(error)
    else console.error(error)
  }
  runtime.EventsOn('foolscap:before-close', () => {
    try {
      const result = handler()
      if (result && typeof result.catch === 'function') result.catch(report)
    } catch (error) {
      report(error)
    }
  })
  return true
}

/** 通知桌面壳草稿已落盘（或用户已确认），允许真正关闭窗口。 */
export async function confirmClose() {
  await goApp()?.ConfirmClose()
}

/** 当前是否具备控制桌面窗口状态的能力。 */
export const canControlWindow = () => Boolean(wailsRuntime() && goApp())

/** 切换窗口置顶状态，返回最终是否置顶；浏览器预览返回 false。 */
export async function setAlwaysOnTop(pinned) {
  const next = Boolean(pinned)
  const app = goApp()
  if (app?.SetAlwaysOnTop) return Boolean(await app.SetAlwaysOnTop(next))
  const runtime = wailsRuntime()
  if (runtime?.WindowSetAlwaysOnTop) {
    runtime.WindowSetAlwaysOnTop(next)
    return next
  }
  return false
}

/** 切换窗口最大化与还原。 */
export function toggleMaximise() {
  wailsRuntime()?.WindowToggleMaximise?.()
}

/** 在双击最大化前记录窗口靠近显示器哪一侧，供三击贴边半屏使用。 */
export function rememberWindowSide() {
  return goApp()?.RememberWindowSide?.()
}

/** 还原最大化并贴合当前显示器更近的一侧半屏，返回 'left' 或 'right'。 */
export async function snapNearestHalf() {
  return (await goApp()?.SnapNearestHalf?.()) ?? null
}

const FALLBACK_APP_VERSION = '0.8.8'

/** 获取桌面端内嵌的当前版本号；浏览器预览回退到内置版本。 */
export async function getAppVersion() {
  const version = await goApp()?.GetAppVersion?.()
  return typeof version === 'string' && version.trim() ? version.trim().replace(/^v/i, '') : FALLBACK_APP_VERSION
}

/** 获取安装程序在升级前记录的旧版本号；全新安装或浏览器预览返回空字符串。 */
export async function getPreviousVersion() {
  const version = await goApp()?.GetPreviousVersion?.()
  return typeof version === 'string' && version.trim() ? version.trim().replace(/^v/i, '') : ''
}

/** 当前是否具备桌面端自动更新能力。 */
export const canUpdate = () => Boolean(goApp()?.CheckForUpdate)

/** 检查是否有新版本；浏览器预览返回 null。 */
export async function checkForUpdate() {
  const app = goApp()
  if (!app?.CheckForUpdate) return null
  return app.CheckForUpdate()
}

/** 仅下载并校验更新安装包到临时缓存；浏览器预览返回 false，桌面端成功返回 true。 */
export async function downloadUpdate(info) {
  const app = goApp()
  if (!app?.DownloadUpdate) return false
  await app.DownloadUpdate(info)
  return true
}

/** 拉起已下载并校验通过的更新安装程序；用户取消 UAC 或浏览器预览时返回 false。 */
export async function applyDownloadedUpdate() {
  const app = goApp()
  if (!app?.ApplyDownloadedUpdate) return false
  return Boolean(await app.ApplyDownloadedUpdate())
}

/** 下载、校验并拉起更新安装程序；用户取消 UAC 时返回 false。 */
export async function downloadAndApplyUpdate(info) {
  const app = goApp()
  if (!app?.DownloadAndApplyUpdate) return false
  return Boolean(await app.DownloadAndApplyUpdate(info))
}

const MAX_BROWSER_FONT_BYTES = 50 * 1024 * 1024
const FONT_EXT_FORMAT = { ttf: 'truetype', otf: 'opentype', woff2: 'woff2' }
const registeredFontFaces = new Set()

/** 枚举本机已安装系统字体名称列表；浏览器预览返回空数组。 */
export async function listSystemFonts() {
  const app = goApp()
  if (!app?.ListSystemFonts) return []
  return (await app.ListSystemFonts()) ?? []
}

/** 读取本地已下载精选字体与已导入本地字体状态。 */
export async function getFontsState() {
  const app = goApp()
  if (!app?.GetFontsState) return { downloadedIds: [], imported: [] }
  const state = await app.GetFontsState()
  return {
    downloadedIds: Array.isArray(state?.downloadedIds) ? state.downloadedIds : [],
    imported: Array.isArray(state?.imported) ? state.imported : [],
  }
}

/** 按需下载受信任清单中的免费商用开源字体；浏览器预览拒绝并提示使用桌面版。 */
export async function downloadManagedFont(fontId) {
  const app = goApp()
  if (!app?.DownloadManagedFont) {
    throw new Error('浏览器预览版暂不支持在线下载字体，请在 Windows 桌面版中使用。')
  }
  return app.DownloadManagedFont(fontId)
}

/** 离线读取已缓存的精选或本地导入字体二进制；浏览器预览返回 null。 */
export async function loadCachedFont(source, id) {
  const app = goApp()
  if (!app?.LoadCachedFont) return null
  const payload = await app.LoadCachedFont(source, id)
  if (!payload?.blobToken) return payload ?? null
  return { ...payload, buffer: await fetchBlob(payload.blobToken, '字体文件') }
}

/** 导入本地字体文件（.ttf / .otf / .woff2）；取消时返回 null。 */
export async function importLocalFont() {
  const app = goApp()
  if (app?.ImportLocalFont) return (await app.ImportLocalFont()) ?? null
  return new Promise((resolve, reject) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.ttf,.otf,.woff2' })
    input.addEventListener('change', async () => {
      try {
        const [file] = input.files ?? []
        if (!file) return resolve(null)
        const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
        const format = FONT_EXT_FORMAT[ext]
        if (!format) throw new Error('仅支持导入 .ttf、.otf 或 .woff2 格式的字体文件。')
        if (file.size <= 0 || file.size > MAX_BROWSER_FONT_BYTES) {
          throw new Error('字体文件大小异常，无法导入。')
        }
        const buffer = await file.arrayBuffer()
        const stem = file.name.replace(/\.[^.]+$/, '').trim() || '自定义字体'
        const safeId = `browser-${stem.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'font'}-${file.size}`
        resolve({
          id: safeId,
          label: stem,
          family: stem,
          format,
          base64Data: bytesToBase64(new Uint8Array(buffer)),
        })
      } catch (error) {
        reject(error)
      }
    })
    input.addEventListener('cancel', () => resolve(null))
    input.click()
  })
}

/** 删除已导入的本地字体文件；浏览器预览静默忽略。 */
export async function removeImportedFont(id) {
  const app = goApp()
  if (!app?.RemoveImportedFont) return
  await app.RemoveImportedFont(id)
}

/** 将 Base64 或字节数组注册到 document.fonts，支持通过 unicodeRange 做拉丁字符隔离。 */
export async function registerFontFace(family, base64OrBuffer, { unicodeRange = '' } = {}) {
  const name = String(family ?? '').trim()
  if (!name || !base64OrBuffer) return false
  if (typeof FontFace !== 'function' || !document?.fonts?.add) return false
  const range = String(unicodeRange ?? '').trim()
  const key = `${name.toLowerCase()}|${range}`
  if (registeredFontFaces.has(key)) return true
  const bytes = typeof base64OrBuffer === 'string'
    ? base64ToBytes(base64OrBuffer)
    : base64OrBuffer instanceof Uint8Array
      ? base64OrBuffer
      : new Uint8Array(base64OrBuffer)
  const slice = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const descriptors = range ? { unicodeRange: range } : undefined
  // FontFace 构造函数接收未加引号的原始字体族名；额外包引号会被浏览器当作字面量引号，导致 CSS font-family 无法匹配。
  const face = descriptors ? new FontFace(name, slice, descriptors) : new FontFace(name, slice)
  const loaded = await face.load()
  document.fonts.add(loaded)
  registeredFontFaces.add(key)
  return true
}

/** 窗口按钮；浏览器里没有窗口可控，网址加 ?frame 时只显示样子。 */
export const windowControls = {
  get visible() {
    return Boolean(wailsRuntime()) || Boolean(globalThis.location && new URLSearchParams(globalThis.location.search).has('frame'))
  },
  minimise: () => wailsRuntime()?.WindowMinimise?.(),
  maximise: () => toggleMaximise(),
  close: () => wailsRuntime()?.Quit?.(),
  setAlwaysOnTop,
  toggleMaximise,
  rememberWindowSide,
  snapNearestHalf,
}
