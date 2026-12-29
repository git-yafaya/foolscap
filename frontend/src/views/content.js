// 本模块负责正文区域在编辑和阅读之间切换，管理分页阅读打印范围选择、阅读滚动位置与链接跳转。
import { canRead, replaceContent } from '../core/document.js'
import { MARKDOWN } from '../core/languages.js'
import { toggleMarkdownTask } from '../core/markdown-tasks.js'
import { isWinDrivePath, samePath } from '../core/paths.js'
import { byId } from '../ui/dom.js'
import { segmented } from '../ui/segmented.js'
import { guard } from '../ui/toast.js'
import {
  applyReaderAnnotations,
  filterAnnotationsForPage,
  getReaderSelectionRange,
  getReaderSelectionRect,
  openReaderContextMenu,
} from './reader-annotations.js'

export { applyReaderAnnotations }

const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:)/i
const LOCAL_FILE_SCHEME_RE = /^file:/i
const ANY_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const MAX_FULL_PRINT_CHARS = 5_000_000

/** 将链接拆分为路径部分与可选 #hash 片段（保留 # 前缀）。 */
function splitHash(href) {
  const index = href.indexOf('#')
  if (index < 0) return { pathPart: href.trim(), hashPart: '' }
  return { pathPart: href.slice(0, index).trim(), hashPart: href.slice(index) }
}

const nextFrame = () =>
  new Promise((resolve) =>
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => resolve()) : setTimeout(resolve, 0),
  )

export function createContent({
  workspace,
  editor,
  copy,
  confirm,
  printPage,
  openLink,
  readLocalImage,
  resolveLocalLink,
  openLocalFile,
  getAnnotations,
  onAnnotationAction,
  getShortcutHint,
  onViewStateChange,
  shortcut,
}) {
  const reader = byId('reader')
  const scrollTops = new WeakMap()
  const pageStates = new WeakMap()
  const restoredPages = new WeakMap()
  let renderedDoc = null
  let renderTask = Promise.resolve()
  const modeSwitch = segmented({
    label: '显示方式',
    value: 'edit',
    options: [{ id: 'edit', label: '编辑' }, { id: 'read', label: '阅读' }],
    onChange: (mode) => workspace.update(workspace.active, { reading: mode === 'read' }),
  })
  modeSwitch.title = shortcut || ''
  byId('mode').append(modeSwitch)

  const focus = (doc) => (doc.reading ? reader : editor).focus()

  function showMode(doc) {
    byId('mode').hidden = !canRead(doc)
    if (canRead(doc)) modeSwitch.setValue(doc.reading ? 'read' : 'edit')
    byId('editor').inert = doc.reading
    reader.hidden = !doc.reading
  }

  const renderReader = (doc, { page, resetScroll = false } = {}) => {
    const task = guard(async () => {
      const { getReaderPageRange, renderDocument } = await import('./markdown.js')
      // 加载期间可能已换到别的标签页或切回编辑。
      if (doc !== workspace.active || !doc.reading) return
      let targetPage = page
      if (targetPage === undefined) {
        const saved = pageStates.get(doc)
        if (saved) {
          targetPage = saved.page
        } else if (restoredPages.has(doc)) {
          targetPage = restoredPages.get(doc)
          restoredPages.delete(doc)
        } else if (doc.readerPage > 0) {
          targetPage = doc.readerPage
        } else {
          const probe = getReaderPageRange(doc.content, 0)
          targetPage = probe.paginated
            ? Math.min(probe.totalPages - 1, Math.floor((editor.scrollProgress?.() ?? 0) * probe.totalPages))
            : 0
        }
      }
      const loadImage = doc.path && readLocalImage ? (src) => readLocalImage(doc.path, src) : null
      const pageInfo = renderDocument(reader, doc, copy, {
        loadImage,
        page: targetPage,
        onPageChange: (nextPage) => {
          scrollTops.set(doc, 0)
          onViewStateChange?.()
          void renderReader(doc, { page: nextPage, resetScroll: true })
        },
      })
      pageStates.set(doc, pageInfo)
      renderedDoc = doc
      applyReaderAnnotations(reader, filterAnnotationsForPage(getAnnotations?.(doc) ?? [], pageInfo))
      if (resetScroll) {
        reader.scrollTop = 0
      } else if (scrollTops.has(doc)) {
        reader.scrollTop = scrollTops.get(doc)
      } else if (doc.scrollTop > 0) {
        reader.scrollTop = doc.scrollTop
        scrollTops.set(doc, doc.scrollTop)
      } else if (pageInfo.paginated) {
        reader.scrollTop = 0
      } else {
        reader.scrollTop = editor.scrollProgress() * (reader.scrollHeight - reader.clientHeight)
      }
    })()
    renderTask = task
    return task
  }

  reader.onscroll = () => {
    const doc = workspace.active
    if (!doc?.reading) return
    scrollTops.set(doc, reader.scrollTop)
    onViewStateChange?.()
  }

  const followLink = guard(async (event) => {
    if (event.type === 'click' && event.button !== 0) return
    if (event.type === 'auxclick' && event.button !== 1) return
    const link = event.target?.closest?.('a')
    const rawHref = link?.getAttribute?.('href')
    if (rawHref == null) {
      if (event.type === 'click') {
        const mark = event.target?.closest?.('mark.redpen-mark[data-annotation-id]')
        if (mark) onAnnotationAction?.({ action: 'edit', id: mark.dataset.annotationId })
      }
      return
    }
    // 不能让链接把软件自己的页面换掉。
    event.preventDefault()

    const href = rawHref.trim()
    if (!href) return
    if (EXTERNAL_SCHEME_RE.test(href)) return openLink(href)
    if (href.startsWith('#')) {
      const { scrollToHeading } = await import('./markdown.js')
      scrollToHeading(reader, href)
      return
    }
    if (ANY_SCHEME_RE.test(href) && !LOCAL_FILE_SCHEME_RE.test(href) && !isWinDrivePath(href)) {
      throw new Error('出于安全考虑，只支持打开网页、邮件或本地文档链接。')
    }

    const { pathPart, hashPart } = splitHash(href)
    if (!pathPart) {
      if (hashPart) {
        const { scrollToHeading } = await import('./markdown.js')
        scrollToHeading(reader, hashPart)
      }
      return
    }
    if (!resolveLocalLink || !openLocalFile) {
      throw new Error('浏览器预览版无法打开本地文件链接。')
    }

    const sourceDoc = workspace.active
    const isAbsoluteLocal = LOCAL_FILE_SCHEME_RE.test(pathPart) || isWinDrivePath(pathPart)
    if (!sourceDoc?.path && !isAbsoluteLocal) {
      throw new Error('请先保存当前文档，再打开相对路径链接。')
    }

    const targetPath = await resolveLocalLink(sourceDoc?.path ?? '', pathPart)
    if (!targetPath) {
      throw new Error('浏览器预览版无法打开本地文件链接。')
    }

    await openLocalFile(targetPath)
    const targetDoc = workspace.active
    // 单标签模式下若链接已在新独立窗口打开，当前窗口仍停留在源文档，不应把源文档滚动到目标锚点。
    const openedHere = targetDoc && (targetDoc !== sourceDoc || samePath(targetPath, sourceDoc?.path))
    if (!openedHere) return
    if (canRead(targetDoc)) {
      if (!targetDoc.reading) workspace.update(targetDoc, { reading: true })
      await renderTask
      if (hashPart && targetDoc.language === MARKDOWN && workspace.active === targetDoc && targetDoc.reading) {
        const { scrollToHeading } = await import('./markdown.js')
        scrollToHeading(reader, hashPart)
      }
    }
  })

  reader.onclick = followLink
  reader.onauxclick = followLink
  reader.oncontextmenu = (event) => {
    const doc = workspace.active
    openReaderContextMenu({
      reader,
      event,
      doc,
      pageInfo: pageStates.get(doc),
      copy,
      getAnnotations,
      onAnnotationAction,
      getShortcutHint,
    })
  }

  reader.onchange = guard((event) => {
    const checkbox = event.target?.closest?.('input[type="checkbox"][data-task-index]')
    if (!checkbox) return
    const doc = workspace.active
    if (!doc || !doc.reading || doc.language !== MARKDOWN) return
    if (doc.lossy) {
      checkbox.checked = !checkbox.checked
      throw new Error('当前文件为只读，无法勾选任务清单。请先在右下角更换编码。')
    }
    const index = Number(checkbox.dataset.taskIndex)
    const pageInfo = pageStates.get(doc)
    if (pageInfo?.paginated && typeof doc.content.sliceString === 'function' && typeof doc.content.replace === 'function') {
      const slice = doc.content.sliceString(pageInfo.from, pageInfo.to)
      const nextSlice = toggleMarkdownTask(slice, index, checkbox.checked)
      if (nextSlice === slice) return
      scrollTops.set(doc, reader.scrollTop)
      const replaced = doc.content.replace(pageInfo.from, pageInfo.to, replaceContent(nextSlice).content)
      workspace.update(doc, { content: replaced })
      return
    }
    const source = doc.content.toString()
    const next = toggleMarkdownTask(source, index, checkbox.checked)
    if (next === source) return
    scrollTops.set(doc, reader.scrollTop)
    workspace.update(doc, replaceContent(next))
  })

  workspace.on('activate', (doc, { previous }) => {
    if (previous?.reading) scrollTops.set(previous, reader.scrollTop)
    showMode(doc)
    if (doc.reading) {
      renderReader(doc)
    } else if (renderedDoc) {
      reader.replaceChildren()
      renderedDoc = null
    }
    focus(doc)
  })
  workspace.on('remove', (doc) => {
    scrollTops.delete(doc)
    pageStates.delete(doc)
    restoredPages.delete(doc)
    if (renderedDoc === doc) {
      reader.replaceChildren()
      renderedDoc = null
    }
  })
  workspace.on('change', (doc, changed) => {
    if ('reading' in changed) {
      scrollTops.delete(doc)
      pageStates.delete(doc)
      restoredPages.delete(doc)
      if (!doc.reading && renderedDoc === doc) {
        reader.replaceChildren()
        renderedDoc = null
      }
    }
    if (doc !== workspace.active) return
    showMode(doc)
    if (doc.reading && ('reading' in changed || 'content' in changed || 'path' in changed || 'language' in changed)) {
      renderReader(doc)
    }
    if ('reading' in changed) focus(doc)
  })

  /** 打印当前文档；大文档分页阅读模式下弹窗询问仅打印当前页或临时整篇渲染打印（#16）。 */
  async function print() {
    const doc = workspace.active
    if (!doc) return
    const { LARGE_READER_THRESHOLD, renderDocument } = await import('./markdown.js')
    if (!doc.reading || (doc.content?.length ?? 0) <= LARGE_READER_THRESHOLD) {
      printPage?.()
      return
    }
    const choice = await confirm?.({
      title: '打印分页阅读文档',
      message: '当前文档较长，阅读视图已分页显示。请选择打印或导出 PDF 的范围：',
      actions: [
        { id: 'cancel', label: '取消' },
        { id: 'page', label: '仅当前页' },
        { id: 'all', label: '全部内容', kind: 'primary' },
      ],
    })
    if (choice === 'page') {
      printPage?.()
      return
    }
    if (choice !== 'all') return
    if (doc.content.length > MAX_FULL_PRINT_CHARS) {
      throw new Error('文档内容过大（超过 500 万字符），无法一次性完整渲染打印，请仅打印当前页或拆分文件。')
    }
    const snapshotPage = pageStates.get(doc)?.page ?? 0
    const snapshotScroll = reader.scrollTop
    const loadImage = doc.path && readLocalImage ? (src) => readLocalImage(doc.path, src) : null
    try {
      renderDocument(reader, doc, copy, { loadImage, forceFull: true })
      applyReaderAnnotations(reader, getAnnotations?.(doc) ?? [])
      await nextFrame()
      printPage?.()
    } finally {
      if (doc === workspace.active && doc.reading) {
        const restoredInfo = renderDocument(reader, doc, copy, {
          loadImage,
          page: snapshotPage,
          onPageChange: (nextPage) => {
            scrollTops.set(doc, 0)
            onViewStateChange?.()
            void renderReader(doc, { page: nextPage, resetScroll: true })
          },
        })
        pageStates.set(doc, restoredInfo)
        applyReaderAnnotations(reader, filterAnnotationsForPage(getAnnotations?.(doc) ?? [], restoredInfo))
        reader.scrollTop = snapshotScroll
        scrollTops.set(doc, snapshotScroll)
      }
    }
  }

  return {
    print,
    setShortcut(text) {
      modeSwitch.title = text || ''
    },
    getReaderSelectionRange: (doc = workspace.active) => getReaderSelectionRange(reader, doc, pageStates.get(doc)),
    getReaderSelectionRect: () => getReaderSelectionRect(reader),
    getViewState(doc = workspace.active) {
      if (!doc) return { scrollTop: 0, readerPage: 0 }
      const rawScroll = doc === workspace.active && doc.reading ? reader.scrollTop : (scrollTops.get(doc) ?? doc.scrollTop ?? 0)
      return {
        scrollTop: Number.isFinite(rawScroll) && rawScroll > 0 ? Math.round(rawScroll) : 0,
        readerPage: pageStates.get(doc)?.page ?? restoredPages.get(doc) ?? doc.readerPage ?? 0,
      }
    },
    restoreViewState(doc, { scrollTop = 0, readerPage = 0 } = {}) {
      if (!doc) return
      if (scrollTop > 0) scrollTops.set(doc, Math.round(scrollTop))
      if (readerPage > 0) restoredPages.set(doc, Math.trunc(readerPage))
    },
    refreshAnnotations(doc, list) {
      if (doc === workspace.active && doc.reading) {
        applyReaderAnnotations(reader, filterAnnotationsForPage(list, pageStates.get(doc)))
      }
    },
    async scrollToAnnotation(id, offset) {
      const doc = workspace.active
      if (!id || !doc?.reading || reader.hidden) return false
      const currentPage = pageStates.get(doc)
      if (currentPage?.paginated && Number.isFinite(offset)) {
        const { pageIndexForOffset } = await import('./markdown.js')
        const targetPage = pageIndexForOffset(doc.content, offset)
        if (targetPage !== currentPage.page) {
          await renderReader(doc, { page: targetPage, resetScroll: true })
        }
      }
      const marks = reader.querySelectorAll?.('mark.redpen-mark[data-annotation-id]') ?? []
      const target = [...marks].find((mark) => mark.dataset.annotationId === id)
      if (!target) return false
      target.scrollIntoView?.({ block: 'center' })
      return true
    },
  }
}
