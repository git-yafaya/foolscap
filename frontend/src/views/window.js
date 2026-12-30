// 本模块负责整个窗口的事：主题与字号、窗口按钮、拖入文件和退出前的保护。
import { isDirty } from '../core/document.js'
import { LATIN_UNICODE_RANGE, buildFontStack, importedFontCssFamily, needsLatinIsolation, sanitizeFontPreference } from '../core/fonts.js'
import { isDarkColor, sanitizeCustomColors } from '../core/themes.js'
import { byId, icon } from '../ui/dom.js'

const SEED_PROPERTIES = ['--paper', '--ink', '--accent']
const TITLEBAR_INTERACTIVE = 'button, .tab, #mode, input, a'
const LATIN_STYLE_ID = 'foolscap-latin-font'
const LATIN_SYS_ALIAS = '__FoolscapLatinSys'
const LATIN_BINARY_PREFIX = '__FoolscapLatin__'

let latinVerifySeq = 0

const isTitlebarEmpty = (event) => event.button === 0 && !event.target?.closest?.(TITLEBAR_INTERACTIVE)

/** 判断指定别名是否已以 loaded 状态注册在 document.fonts 中。 */
function hasLoadedFontFace(alias) {
  const fonts = document.fonts
  if (!fonts) return false
  if (typeof fonts[Symbol.iterator] === 'function') {
    try {
      for (const face of fonts) {
        const raw = String(face?.family ?? '').trim()
        const normalized = raw.replace(/^["']|["']$/g, '')
        if ((raw === alias || normalized === alias) && face.status === 'loaded') return true
      }
      return false
    } catch {}
  }
  try {
    const escaped = alias.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return typeof fonts.check === 'function' && fonts.check(`15px "${escaped}"`, 'A')
  } catch {
    return false
  }
}

/** 写入或清理用于隔离系统英文字体 unicode-range 的托管 <style> 节点。 */
function syncSystemLatinRule(family) {
  const existing = document.getElementById?.(LATIN_STYLE_ID)
  if (!family || !document.head) {
    existing?.remove?.()
    return false
  }
  const escaped = family.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const styleNode = existing ?? Object.assign(document.createElement('style'), { id: LATIN_STYLE_ID })
  styleNode.textContent = `@font-face { font-family: '${LATIN_SYS_ALIAS}'; src: local("${escaped}"), local("${escaped} Regular"); unicode-range: ${LATIN_UNICODE_RANGE}; }`
  if (!existing) document.head.append(styleNode)
  return true
}

/** 将双槽中英文字体搭配应用到根样式变量，并在需要时启用 unicode-range 拉丁隔离。 */
export function applyFontPreference(fontPref) {
  const root = document.documentElement
  const pref = sanitizeFontPreference(fontPref)
  const seq = ++latinVerifySeq

  if (!needsLatinIsolation(pref)) {
    syncSystemLatinRule('')
    root.style.setProperty('--font-text', buildFontStack(pref))
    return
  }

  if (pref.latin.source === 'managed' || pref.latin.source === 'imported') {
    syncSystemLatinRule('')
    const cssFamily = pref.latin.source === 'imported' ? importedFontCssFamily(pref.latin.id) || pref.latin.family : pref.latin.family
    const alias = `${LATIN_BINARY_PREFIX}${cssFamily}`
    const legacyAlias = pref.latin.source === 'imported' ? `${LATIN_BINARY_PREFIX}${pref.latin.family}` : ''
    const isolatedLatinFamily = hasLoadedFontFace(alias)
      ? alias
      : legacyAlias && hasLoadedFontFace(legacyAlias)
        ? legacyAlias
        : ''
    root.style.setProperty('--font-text', buildFontStack(pref, { isolatedLatinFamily }))
    return
  }

  const rawFamily = pref.latin.source === 'system' ? pref.latin.family : 'Cascadia Mono'
  const ruleApplied = syncSystemLatinRule(rawFamily)
  if (!ruleApplied) {
    root.style.setProperty('--font-text', buildFontStack(pref))
    return
  }

  // 先按隔离别名立即应用，再异步确认 local() 是否命中本机字形；未命中时回退直拼字体栈。
  root.style.setProperty('--font-text', buildFontStack(pref, { isolatedLatinFamily: LATIN_SYS_ALIAS }))
  const loader = document.fonts?.load
  if (typeof loader === 'function') {
    Promise.resolve(loader.call(document.fonts, `15px '${LATIN_SYS_ALIAS}'`, 'A'))
      .then((faces) => {
        if (seq !== latinVerifySeq) return
        if (!Array.isArray(faces) || faces.length === 0) {
          root.style.setProperty('--font-text', buildFontStack(pref, { isolatedLatinFamily: '' }))
        }
      })
      .catch(() => {})
  }
}

/** 将外观偏好应用到根元素；切回预设时清除内联种子色，避免遮挡样式表主题。 */
export function applyAppearance({ theme, fontSize, palette = 'foolscap', customColors, font } = {}) {
  const root = document.documentElement
  root.dataset.theme = theme
  root.style.setProperty('--font-size', `${fontSize}px`)
  applyFontPreference(font)
  root.dataset.palette = palette
  if (palette === 'custom') {
    const colors = sanitizeCustomColors(customColors)
    root.style.setProperty('--paper', colors.paper)
    root.style.setProperty('--ink', colors.ink)
    root.style.setProperty('--accent', colors.accent)
    root.dataset.scheme = isDarkColor(colors.paper) ? 'dark' : 'light'
    return
  }
  for (const name of SEED_PROPERTIES) root.style.removeProperty(name)
  delete root.dataset.scheme
}

export function renderIcons() {
  for (const button of document.querySelectorAll('[data-icon]')) button.innerHTML = icon(button.dataset.icon)
}

/** 绑定桌面窗口控制按钮、置顶按钮及标题栏双击全屏/三击贴边半屏手势。 */
export function bindWindowControls(controls, { onError } = {}) {
  const visible = Boolean(controls.visible)
  const bar = byId('window-controls')
  if (bar) {
    bar.hidden = !visible
    bar.onclick = ({ target }) => controls[target.closest('button')?.dataset.action]?.()
  }

  const pin = byId('pin')
  let pinned = false
  let toggling = false
  const syncPin = () => {
    if (!pin) return
    pin.setAttribute('aria-pressed', String(pinned))
    pin.title = pinned ? '取消置顶' : '窗口置顶'
  }
  async function togglePin() {
    if (toggling) return pinned
    toggling = true
    try {
      const applied = await controls.setAlwaysOnTop?.(!pinned)
      pinned = typeof applied === 'boolean' ? applied : false
      syncPin()
      return pinned
    } finally {
      toggling = false
    }
  }
  if (pin) {
    pin.hidden = !visible
    syncPin()
    pin.onclick = () => {
      Promise.resolve(togglePin()).catch((error) => onError?.(error))
    }
  }

  const titlebar = document.querySelector?.('.titlebar')
  if (visible && titlebar) {
    titlebar.addEventListener('mousedown', (event) => {
      if (!isTitlebarEmpty(event) || event.detail !== 1) return
      // 双击前记录窗口离哪侧屏幕边更近，便于紧接着三击时贴边半屏。
      Promise.resolve(controls.rememberWindowSide?.()).catch(() => {})
    })
    titlebar.addEventListener('click', (event) => {
      if (!isTitlebarEmpty(event)) return
      if (event.detail === 2) {
        ;(controls.toggleMaximise ?? controls.maximise)?.()
      } else if (event.detail === 3) {
        Promise.resolve(controls.snapNearestHalf?.()).catch((error) => onError?.(error))
      }
    })
  }

  return { enabled: visible, isPinned: () => pinned, toggle: togglePin }
}

export function bindFileDrop({ platform, onDropFiles, onDropPaths }) {
  const native = Boolean(platform?.onNativeFileDrop?.(onDropPaths))
  window.addEventListener('dragover', (event) => {
    if (event.dataTransfer?.types?.includes('Files')) event.preventDefault()
  }, true)
  window.addEventListener('drop', (event) => {
    const files = event.dataTransfer?.files
    const isFileDrop = Boolean(files?.length || event.dataTransfer?.types?.includes?.('Files'))
    if (!isFileDrop) return
    // 抢在编辑区之前取消默认行为，避免文件内容被插进正文；桌面版放行冒泡交给 Wails 解析真实路径。
    event.preventDefault()
    if (native) return
    event.stopPropagation()
    if (files?.length) onDropFiles(files)
  }, true)
}

/** 退出前保护未保存内容：开启会话恢复的主窗口自动留存草稿与红笔；独立窗口或关闭会话恢复时逐个询问保存/不保存并清理草稿。 */
export function protectOnExit({
  drafts,
  annotations,
  platform,
  confirm,
  workspace,
  files,
  preferences,
  isSecondary = false,
  onError,
}) {
  let closing = false
  const shouldPromptOnClose = () => isSecondary || preferences?.get?.('restoreSession') === false

  const handledByDesktop = Boolean(
    platform?.onBeforeClose?.(
      async () => {
        if (closing) return
        closing = true
        try {
          if (shouldPromptOnClose()) {
            const dirtyDocs = (workspace?.docs ?? []).filter(isDirty)
            for (const doc of dirtyDocs) {
              workspace.activate(doc)
              const choice = await confirm({
                title: `保存对“${doc.name}”的更改？`,
                message: '不保存的话，这些更改会丢失。',
                actions: [
                  { id: 'discard', label: '不保存', kind: 'danger' },
                  { id: 'cancel', label: '取消' },
                  { id: 'save', label: '保存', kind: 'primary' },
                ],
              })
              if (choice === 'save') {
                const saved = await files?.save?.(doc)
                if (!saved) return
              } else if (choice !== 'discard') {
                return
              }
            }
            await annotations?.flush?.()
            await drafts.cleanup?.()
            await platform.confirmClose()
            return
          }

          await annotations?.flush?.()
          await drafts.flush()
          if (drafts.atRisk) {
            const choice = await confirm({
              title: '草稿未能自动保留',
              message: '退出后未保存的更改会丢失。',
              actions: [
                { id: 'cancel', label: '取消' },
                { id: 'quit', label: '不保存并退出', kind: 'danger' },
              ],
            })
            if (choice !== 'quit') return
          }
          await platform.confirmClose()
        } catch (error) {
          onError?.(error)
        } finally {
          closing = false
        }
      },
      { onError },
    ),
  )
  if (handledByDesktop) return
  window.addEventListener('pagehide', () => {
    void annotations?.flush?.()
    if (shouldPromptOnClose()) void drafts.cleanup?.()
    else void drafts.flush()
  })
  window.addEventListener('beforeunload', (event) => {
    void annotations?.flush?.()
    if (shouldPromptOnClose()) {
      if ((workspace?.docs ?? []).some(isDirty)) event.preventDefault()
      else void drafts.cleanup?.()
      return
    }
    drafts.flush()
    if (drafts.atRisk) event.preventDefault()
  })
}

/** 窗口重新获得焦点时触发回调（例如检查已打开文件是否在外部被修改）。 */
export function bindWindowFocus(handler) {
  if (typeof handler !== 'function') return
  window.addEventListener('focus', () => handler())
}
