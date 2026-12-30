// 本模块统一路由阅读模式与编辑模式的文档链接点击（外链、同文/跨文 #章节、本地文件及浏览器/外部应用打开）。
import { canRead } from '../core/document.js'
import { MARKDOWN } from '../core/languages.js'
import { isWinDrivePath, samePath } from '../core/paths.js'
import { toast } from '../ui/toast.js'

const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:)/i
const LOCAL_FILE_SCHEME_RE = /^file:/i
const ANY_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

/** 安全解码 URL 编码后的锚点文本，用于错误提示展示。 */
export function safeDecodeHash(hash) {
  const raw = String(hash ?? '').replace(/^#/, '')
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/** 将链接拆分为路径部分与可选 #hash 片段（保留 # 前缀）。 */
export function splitHash(href) {
  const index = href.indexOf('#')
  if (index < 0) return { pathPart: href.trim(), hashPart: '' }
  return { pathPart: href.slice(0, index).trim(), hashPart: href.slice(index) }
}

/**
 * 创建阅读与编辑双模式共用的链接分发器：
 * - 外链（http/https/mailto）交由系统浏览器打开；
 * - `#章节` 锚点在阅读模式下自动跨页滚动，在编辑模式下精准定位并跳转光标到对应标题行；
 * - 本地相对路径与 `file://` 链接优先调用 `openLocalLink(docPath, rawHref, preferEditor)`，
 *   保留 `#N01`/`#page=22` 片段路由至系统浏览器或外部查看器，文本/代码及 Ctrl+Click 的 HTML 则在稿纸内打开。
 */
export function createLinkHandler({
  workspace,
  editor,
  openLink,
  openLocalLink,
  resolveLocalLink,
  openLocalFile,
  jumpToReaderHeading,
  waitForReaderRender,
}) {
  /** 在编辑模式下查找 Markdown 标题行并居中跳转光标。 */
  async function jumpToEditorHeading(doc, hash, { notifyMissing = true } = {}) {
    if (!doc) return false
    const raw = String(hash ?? '').replace(/^#/, '')
    if (!raw) {
      editor?.goToLine?.(1, 1)
      return true
    }
    const { findHeadingInMarkdown } = await import('./markdown.js')
    const hit = findHeadingInMarkdown(doc.content, hash)
    if (!hit) {
      if (notifyMissing) toast(`未找到章节“${safeDecodeHash(hash)}”。`)
      return false
    }
    const lineNumber =
      typeof doc.content?.lineAt === 'function'
        ? doc.content.lineAt(Math.min(hit.offset, doc.content.length)).number
        : String(doc.content).slice(0, hit.offset).split('\n').length
    editor?.goToLine?.(lineNumber, 1)
    return true
  }

  async function jumpToHeading(doc, hash, { sourceMode = 'read', notifyMissing = true } = {}) {
    if (!doc) return false
    if (sourceMode === 'read' || doc.reading) {
      return Boolean(await jumpToReaderHeading?.(doc, hash, { notifyMissing }))
    }
    return jumpToEditorHeading(doc, hash, { notifyMissing })
  }

  /** 解析并打开一条链接；`preferEditor` 为 true 时请求在稿纸编辑器中打开可编辑文件（如阅读模式 Ctrl+Click HTML）。 */
  async function openHref(rawHref, { preferEditor = false, sourceMode = 'read' } = {}) {
    const href = String(rawHref ?? '').trim()
    if (!href) return
    if (EXTERNAL_SCHEME_RE.test(href)) return openLink?.(href)

    if (href.startsWith('#')) {
      const doc = workspace.active
      if (doc) await jumpToHeading(doc, href, { sourceMode, notifyMissing: true })
      return
    }

    if (ANY_SCHEME_RE.test(href) && !LOCAL_FILE_SCHEME_RE.test(href) && !isWinDrivePath(href)) {
      throw new Error('出于安全考虑，只支持打开网页、邮件或本地文档链接。')
    }

    const { pathPart, hashPart } = splitHash(href)
    if (!pathPart) {
      if (hashPart && workspace.active) {
        await jumpToHeading(workspace.active, hashPart, { sourceMode, notifyMissing: true })
      }
      return
    }

    const hasOpenLocal = typeof openLocalLink === 'function'
    const hasLegacyResolve = typeof resolveLocalLink === 'function'
    if ((!hasOpenLocal && !hasLegacyResolve) || !openLocalFile) {
      throw new Error('浏览器预览版无法打开本地文件链接。')
    }

    const sourceDoc = workspace.active
    const isAbsoluteLocal = LOCAL_FILE_SCHEME_RE.test(pathPart) || isWinDrivePath(pathPart)
    if (!sourceDoc?.path && !isAbsoluteLocal) {
      throw new Error('请先保存当前文档，再打开相对路径链接。')
    }

    let result
    if (hasOpenLocal) {
      result = await openLocalLink(sourceDoc?.path ?? '', href, Boolean(preferEditor))
    } else {
      const legacyPath = await resolveLocalLink(sourceDoc?.path ?? '', pathPart)
      result = legacyPath ? { action: 'editor', path: legacyPath } : null
    }

    if (!result) {
      throw new Error('浏览器预览版无法打开本地文件链接。')
    }
    if (result.action === 'external') {
      return result
    }
    if (!result.path) {
      throw new Error('浏览器预览版无法打开本地文件链接。')
    }

    await openLocalFile(result.path)
    const targetDoc = workspace.active
    // 单标签模式下若链接已在新独立窗口打开，当前窗口仍停留在源文档，不应把源文档滚动到目标锚点。
    const openedHere = targetDoc && (targetDoc !== sourceDoc || samePath(result.path, sourceDoc?.path))
    if (!openedHere) return result

    // 1. 阅读模式普通点击：目标文档切到阅读模式并跳转 Markdown #锚点。
    if (sourceMode === 'read' && !preferEditor) {
      if (canRead(targetDoc)) {
        if (!targetDoc.reading) workspace.update(targetDoc, { reading: true })
        await waitForReaderRender?.()
        if (hashPart && targetDoc.language === MARKDOWN && workspace.active === targetDoc && targetDoc.reading) {
          await jumpToReaderHeading?.(targetDoc, hashPart, { notifyMissing: false })
        }
      }
      return result
    }

    // 2. 阅读模式 Ctrl+Click（preferEditor）或编辑模式 Ctrl+Click：停留在编辑模式并按需定位 Markdown #锚点。
    if (preferEditor && targetDoc.reading) {
      workspace.update(targetDoc, { reading: false })
    }
    if (hashPart && targetDoc.language === MARKDOWN && workspace.active === targetDoc) {
      if (targetDoc.reading) {
        await waitForReaderRender?.()
        await jumpToReaderHeading?.(targetDoc, hashPart, { notifyMissing: false })
      } else {
        await jumpToEditorHeading(targetDoc, hashPart, { notifyMissing: false })
      }
    }
    return result
  }

  return { openHref, jumpToEditorHeading }
}
