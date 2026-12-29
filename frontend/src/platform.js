// 本模块是页面与系统之间唯一的接口：在 Wails 桌面壳中调用 Go，在浏览器预览时回退到网页接口。

// 分块大小取 3 和 4 的对应倍数，避免单块编码产生中间填充符，同时防止 50 MB 大文件爆栈。
const B64_BYTES_CHUNK = 32766
const B64_CHARS_CHUNK = 43688

const goApp = () => (typeof window !== 'undefined' ? (window.go?.desktop?.App ?? window.go?.main?.App) : undefined)
const wailsRuntime = () => (typeof window !== 'undefined' ? window.runtime : undefined)

/** 字节数组转 Base64 字符串，分块处理以支持大文件。 */
export function bytesToBase64(bytes) {
  if (!bytes?.length) return ''
  const parts = []
  for (let i = 0; i < bytes.length; i += B64_BYTES_CHUNK) {
    const chunk = bytes.subarray(i, i + B64_BYTES_CHUNK)
    parts.push(btoa(String.fromCharCode(...chunk)))
  }
  return parts.join('')
}

/** Base64 字符串转字节数组，分块解码避免长字符串占满内存。 */
export function base64ToBytes(base64) {
  if (!base64) return new Uint8Array(0)
  const clean = /\s/.test(base64) ? base64.replace(/\s+/g, '') : base64
  if (!clean) return new Uint8Array(0)
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  const bytes = new Uint8Array((clean.length * 3) / 4 - padding)
  let offset = 0
  for (let i = 0; i < clean.length; i += B64_CHARS_CHUNK) {
    const binary = atob(clean.slice(i, i + B64_CHARS_CHUNK))
    for (let j = 0; j < binary.length; j++) bytes[offset++] = binary.charCodeAt(j)
  }
  return bytes
}

const decodeFile = (file) =>
  file && {
    name: file.name,
    path: file.path,
    bytes: base64ToBytes(file.bytes),
    modTime: file.modTime ?? null,
  }

/** 当前是否具备按真实路径读取磁盘文件的能力。 */
export const canReadPaths = () => Boolean(goApp())

/** 弹出选择框并读取文件，返回 [{ name, path, bytes, modTime }]；取消时返回空数组。 */
export async function openFiles() {
  const app = goApp()
  if (app) return ((await app.OpenFiles()) ?? []).map(decodeFile)
  return new Promise((resolve, reject) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true })
    input.addEventListener('change', () => readFiles(input.files).then(resolve, reject))
    input.addEventListener('cancel', () => resolve([]))
    input.click()
  })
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
  return ((await app.ReadFiles(paths)) ?? []).map(decodeFile)
}

/** 保存文件，返回最终的 { name, path, modTime, conflict }；用户取消时返回 null。 */
export async function saveFile({ name, path, bytes, saveAs = false, expectedModTime = 0, force = false }) {
  const app = goApp()
  if (app) {
    return app.SaveFile({
      name,
      path: path ?? '',
      bytes: bytesToBase64(bytes),
      saveAs: Boolean(saveAs),
      expectedModTime: expectedModTime ?? 0,
      force: Boolean(force),
    })
  }
  const url = URL.createObjectURL(new Blob([bytes]))
  Object.assign(document.createElement('a'), { href: url, download: name }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return { name, path, modTime: null, conflict: false }
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch (cause) {
    throw new Error('无法写入剪贴板，请选中文字后按 Ctrl+C 复制。', { cause })
  }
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

/** 取出启动时通过命令行传入的文件列表；浏览器预览返回空数组。 */
export async function consumeStartupFiles() {
  const app = goApp()
  if (!app) return []
  return ((await app.ConsumeStartupFiles()) ?? []).map(decodeFile)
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

/** 订阅窗口关闭前事件，返回是否由桌面壳接管退出流程。 */
export function onBeforeClose(handler) {
  const runtime = wailsRuntime()
  if (!runtime?.EventsOn) return false
  runtime.EventsOn('foolscap:before-close', () => handler())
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

const FALLBACK_APP_VERSION = '0.3.0'

/** 获取桌面端内嵌的当前版本号；浏览器预览回退到内置版本。 */
export async function getAppVersion() {
  const version = await goApp()?.GetAppVersion?.()
  return typeof version === 'string' && version.trim() ? version.trim().replace(/^v/i, '') : FALLBACK_APP_VERSION
}

/** 当前是否具备桌面端自动更新能力。 */
export const canUpdate = () => Boolean(goApp()?.CheckForUpdate)

/** 检查是否有新版本；浏览器预览返回 null。 */
export async function checkForUpdate() {
  const app = goApp()
  if (!app?.CheckForUpdate) return null
  return app.CheckForUpdate()
}

/** 下载、校验并拉起更新安装程序；用户取消 UAC 时返回 false。 */
export async function downloadAndApplyUpdate(info) {
  const app = goApp()
  if (!app?.DownloadAndApplyUpdate) return false
  return Boolean(await app.DownloadAndApplyUpdate(info))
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
