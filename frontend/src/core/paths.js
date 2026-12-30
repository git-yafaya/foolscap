// 本模块集中维护跨层共享的路径规范化、比对、拆分与大文件字节释放阈值常量（纯数据，不触碰界面）。

const WIN_DRIVE_PATH_RE = /^[a-z]:[\\/]/i
// 匹配 Windows UNC 网络共享路径（如 \\server\share\... 或 //server/share/...），排除 \\.\ 与 \\?\ 设备路径。
const WIN_UNC_PATH_RE = /^[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+/

/** 桌面端超过 2 MB 的有路径文件解码后释放原始字节缓冲，重读编码时按需从磁盘重读。 */
export const RAW_BYTES_RELEASE_THRESHOLD = 2 * 1024 * 1024

/** 判断路径是否为 Windows 盘符绝对路径（如 C:\... 或 D:/...），不含 UNC 网络共享路径。 */
export const isWinDrivePath = (filePath) => typeof filePath === 'string' && WIN_DRIVE_PATH_RE.test(filePath.trim())

/** 判断路径是否为 Windows UNC 网络共享路径（如 \\server\share\... 或 //server/share/...），排除设备路径。 */
export const isWinUncPath = (filePath) => typeof filePath === 'string' && WIN_UNC_PATH_RE.test(filePath.trim())

/** 判断路径是否为 Windows 盘符路径或 UNC 网络共享路径。 */
export const isWindowsPath = (filePath) => isWinDrivePath(filePath) || isWinUncPath(filePath)

/** 将 Windows 路径统一为反斜杠并转为小写。 */
export const normalizeWinPath = (filePath) => String(filePath ?? '').trim().replaceAll('/', '\\').toLowerCase()

/** 规范化路径作为映射或去重键：去首尾空白，Windows 盘符与 UNC 路径统一反斜杠并小写，空值返回空串。 */
export function normalizePathKey(filePath) {
  if (typeof filePath !== 'string') return ''
  const trimmed = filePath.trim()
  if (!trimmed) return ''
  return WIN_DRIVE_PATH_RE.test(trimmed) || WIN_UNC_PATH_RE.test(trimmed)
    ? trimmed.replaceAll('/', '\\').toLowerCase()
    : trimmed
}

/** 判断两个路径是否指向同一文件（Windows 盘符与 UNC 网络共享路径忽略大小写与斜杠方向）。 */
export function samePath(a, b) {
  const keyA = normalizePathKey(a)
  const keyB = normalizePathKey(b)
  return Boolean(keyA && keyB) && keyA === keyB
}

/** 提取路径末尾的文件名部分，路径无分隔符时原样返回。 */
export function fileBaseName(filePath) {
  const text = String(filePath ?? '').trim()
  if (!text) return ''
  return text.split(/[\\/]/).filter(Boolean).pop() || text
}

/** 将完整文件路径拆分为文件名与父目录，用于“最近打开”等界面展示。 */
export function splitFilePath(filePath) {
  const normalized = String(filePath ?? '').trim()
  const sepIndex = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
  if (sepIndex < 0) return { name: normalized, dir: '' }
  return {
    name: normalized.slice(sepIndex + 1) || normalized,
    dir: normalized.slice(0, sepIndex),
  }
}
