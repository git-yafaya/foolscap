// 本模块是页面与系统之间唯一的接口。现在是浏览器预览版，接入 Wails 时在这里换成 Go 的实现，其他模块不用动。

/** 弹出选择框并读取文件，返回 [{ name, path, bytes }]；取消时返回空数组。 */
export function openFiles() {
  return new Promise((resolve, reject) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true })
    input.addEventListener('change', () => readFiles(input.files).then(resolve, reject))
    input.addEventListener('cancel', () => resolve([]))
    input.click()
  })
}

/** 读取拖进窗口的文件，返回值与 openFiles 相同。 */
export function readFiles(files) {
  return Promise.all(
    // 浏览器拿不到真实路径，所以 path 一律为 null。
    [...files].map(async (file) => ({ name: file.name, path: null, bytes: new Uint8Array(await file.arrayBuffer()) })),
  )
}

/** 保存文件，返回最终的 { name, path }；用户取消时返回 null。桌面版在 path 为空或 saveAs 为真时弹出保存框。 */
export async function saveFile({ name, path, bytes, saveAs }) {
  // shortcut: 浏览器版只会下载，看不出用户是否取消，接入 Wails 后按上面的约定实现
  const url = URL.createObjectURL(new Blob([bytes]))
  Object.assign(document.createElement('a'), { href: url, download: name }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return { name, path }
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch (cause) {
    throw new Error('无法写入剪贴板，请选中文字后按 Ctrl+C 复制。', { cause })
  }
}

/** 用系统默认浏览器或邮件程序打开链接。 */
export function openLink(url) {
  window.open(url, '_blank', 'noopener')
}

/** 读取软件自己的数据，没有时返回 null。 */
export async function load(key) {
  const value = localStorage.getItem(key)
  return value && JSON.parse(value)
}

/** 存不下时抛错，由调用方提示用户。 */
export async function store(key, value) {
  // shortcut: localStorage 约 5 MB 上限，桌面版改为 Go 写入 %AppData%
  localStorage.setItem(key, JSON.stringify(value))
}

const runtime = window.runtime

/** 窗口按钮；浏览器里没有窗口可控，网址加 ?frame 时只显示样子。 */
export const windowControls = {
  visible: Boolean(runtime) || new URLSearchParams(location.search).has('frame'),
  minimise: () => runtime?.WindowMinimise(),
  maximise: () => runtime?.WindowToggleMaximise(),
  close: () => runtime?.Quit(),
}
