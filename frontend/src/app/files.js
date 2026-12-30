// 本模块负责打开、保存、关闭、最近文件、标签恢复与外部修改同步的流程；系统功能和弹窗由外部传入。
import { applyChange, decodeAgain, fromDraft, isDirty, isPristine, openDocument, savedChange, snapshot, toDraft } from '../core/document.js'
import { LINE_ENDINGS, labelOf } from '../core/encoding.js'
import { doesFilenameMatchLanguage, preferredExtension, replaceFilenameExtension } from '../core/languages.js'
import { RAW_BYTES_RELEASE_THRESHOLD, fileBaseName, samePath } from '../core/paths.js'

const MAX_RECENT_FILES = 10
const MAX_CLOSED_TABS = 20
// 关闭超大脏/无路径文档时拒绝把整篇字符串留在撤回栈里，防止关掉 100 MiB 标签后内存不释放。
const MAX_CLOSED_TAB_TEXT_LENGTH = 4_000_000
// 与 drafts.js 保持一致：超过 1600 万字符的未保存文档不可直接走跨窗口 JSON 交接，防止丢稿或卡死。
const MAX_HANDOFF_TEXT_LENGTH = 16_000_000
const hasExtension = (name) => /\.[^./\\]+$/.test(name)

const nonNegativeInt = (value) => {
  const n = Math.trunc(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

const nonNegativeScroll = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** 计算保存对话框的建议文件名，使未命名文档与“另存为”自动匹配当前语言的标准后缀。 */
function resolveSaveName(doc, { saveAs }) {
  if (!doc.path) {
    const needsExt = !doc.bytes
      ? !doesFilenameMatchLanguage(doc.name, doc.language) || !hasExtension(doc.name)
      : doc.languagePinned && !doesFilenameMatchLanguage(doc.name, doc.language)
    return needsExt ? replaceFilenameExtension(doc.name, preferredExtension(doc.language)) : doc.name
  }
  if (saveAs && doc.languagePinned && !doesFilenameMatchLanguage(doc.name, doc.language)) {
    return replaceFilenameExtension(doc.name, preferredExtension(doc.language))
  }
  return doc.name
}

export function createFiles({
  workspace,
  platform,
  preferences,
  confirm,
  notify,
  getViewState,
  applyViewState,
  onBeforeTabTransfer,
  onTabAccepted,
  onLastTabDocked,
}) {
  const closedTabs = []
  const inFlightSaves = new WeakMap()
  let syncingExternal = false

  /** 采样文档当前的光标、滚动位置与分页阅读页码，返回带最新位置的浅拷贝用于草稿序列化。 */
  function withCurrentViewState(doc) {
    const view = typeof getViewState === 'function' ? getViewState(doc) : null
    if (!view) return doc
    return {
      ...doc,
      cursor: nonNegativeInt(view.cursor ?? doc.cursor),
      scrollTop: nonNegativeScroll(view.scrollTop ?? doc.scrollTop),
      readerPage: nonNegativeInt(view.readerPage ?? doc.readerPage),
    }
  }

  /** 将批量读取中失败的文件名与原因汇总提示用户（单条保持原提示，多条合并避免后者覆盖前者）。 */
  function reportBatchErrors(errors) {
    const list = Array.isArray(errors) ? errors.map((item) => String(item ?? '').trim()).filter(Boolean) : []
    if (!list.length) return
    if (list.length === 1) notify(list[0])
    else notify(`部分文件无法打开（${list.length} 个）：${list.join('；')}`)
  }

  /** 将已打开或保存的本地路径置顶写入最近打开列表（多窗口通过原子增量合并去重且最多 10 条）。 */
  function recordRecent(filePath) {
    if (!preferences || !filePath) return
    const trimmed = String(filePath).trim()
    if (!trimmed) return
    if (typeof preferences.addRecentFile === 'function') {
      void preferences.addRecentFile(trimmed)
      return
    }
    const current = preferences.get('recentFiles') ?? []
    const next = [trimmed, ...current.filter((item) => !samePath(item, trimmed))].slice(0, MAX_RECENT_FILES)
    preferences.set('recentFiles', next)
  }

  /** 从最近打开列表中移除失效路径（多窗口通过原子移除避免覆盖其他窗口记录）。 */
  function removeRecent(filePath) {
    if (!preferences || !filePath) return
    if (typeof preferences.removeRecentFile === 'function') {
      void preferences.removeRecentFile(filePath)
      return
    }
    const current = preferences.get('recentFiles') ?? []
    const next = current.filter((item) => !samePath(item, filePath))
    if (next.length !== current.length) preferences.set('recentFiles', next)
  }

  /** 从磁盘按单路径读取文件，兼容 readFilesByPaths 与 readFileByPath 两种接口。 */
  async function readSingleDiskFile(filePath) {
    if (!filePath) return null
    if (typeof platform.readFilesByPaths === 'function') {
      const list = await platform.readFilesByPaths([filePath])
      return list?.[0] ?? null
    }
    if (typeof platform.readFileByPath === 'function') {
      return (await platform.readFileByPath(filePath)) ?? null
    }
    return null
  }

  /** 按路径批量读取文件，优先使用支持部分成功与错误收集的 readFilesByPathsBatch。 */
  async function readPathsBatch(paths) {
    if (!paths?.length) return { files: [], errors: [] }
    if (typeof platform.readFilesByPathsBatch === 'function') {
      const res = await platform.readFilesByPathsBatch(paths)
      return {
        files: Array.isArray(res?.files) ? res.files : [],
        errors: Array.isArray(res?.errors) ? res.errors : [],
      }
    }
    return { files: (await platform.readFilesByPaths(paths)) ?? [], errors: [] }
  }

  const canReadDisk = () =>
    typeof platform.canReadPaths === 'function'
      ? platform.canReadPaths()
      : Boolean(platform.readFilesByPathsBatch || platform.readFilesByPaths || platform.readFileByPath)

  const canSpawn = () => Boolean(platform.canSpawnWindow?.())
  const isSingleWindowMode = () => preferences?.get('tabMode') === 'single' && canSpawn()
  const solePristineBlank = () => (workspace.docs.length === 1 && isPristine(workspace.docs[0]) ? workspace.docs[0] : null)

  /** 桌面端超过 2 MB 的有路径文件解码后释放重复的原始字节缓冲，需要换编码重读时再按需从磁盘读取。 */
  function releaseLargeRawBytes(doc) {
    if (canReadDisk() && doc?.path && (doc.bytes?.byteLength ?? 0) > RAW_BYTES_RELEASE_THRESHOLD) {
      applyChange(doc, { bytes: null, canReopenFromDisk: true })
    }
  }

  /** 查询单个路径在磁盘上的状态：'exists' | 'missing' | 'unknown'；无法取得状态时不误判为不存在。 */
  async function checkDiskFileStatus(filePath) {
    if (!filePath) return 'missing'
    if (typeof platform.statFiles === 'function') {
      const stats = (await platform.statFiles([filePath])) ?? []
      const stat = Array.isArray(stats) ? stats.find((item) => item && samePath(item.path, filePath)) : null
      if (stat) return stat.exists ? 'exists' : 'missing'
      return 'unknown'
    }
    return (await readSingleDiskFile(filePath)) ? 'exists' : 'missing'
  }

  /** 将已加载的文件列表打开到当前窗口；单标签模式下除首份空白替换外，其余均在新窗口打开。 */
  function openAll(files) {
    if (!files?.length) return
    if (isSingleWindowMode()) {
      const blank = solePristineBlank()
      const toSpawn = []
      let openedInCurrent = false
      for (const file of files) {
        if (file.path) recordRecent(file.path)
        const existing = file.path && workspace.docs.find((doc) => samePath(doc.path, file.path))
        if (existing) {
          workspace.activate(existing)
          continue
        }
        if (blank && !openedInCurrent) {
          const { doc, mixedEol } = openDocument(file)
          releaseLargeRawBytes(doc)
          workspace.add(doc)
          workspace.activate(doc)
          workspace.remove(blank)
          openedInCurrent = true
          if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
          else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
        } else {
          toSpawn.push(file)
        }
      }
      if (!toSpawn.length) return
      return (async () => {
        for (const file of toSpawn) {
          if (file.path) {
            await platform.spawnNewWindow([file.path])
          } else {
            const { doc } = openDocument(file)
            await platform.spawnWindowWithDraft({ draftJson: JSON.stringify(toDraft(doc)) })
          }
        }
      })()
    }

    const blank = solePristineBlank()
    let last
    for (const file of files) {
      if (file.path) recordRecent(file.path)
      const existing = file.path && workspace.docs.find((doc) => samePath(doc.path, file.path))
      if (existing) {
        last = existing
        continue
      }
      const { doc, mixedEol } = openDocument(file)
      releaseLargeRawBytes(doc)
      workspace.add(doc)
      last = doc
      if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
      else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
    }
    if (last) workspace.activate(last)
    if (blank && workspace.docs.length > 1) workspace.remove(blank)
  }

  /** 按路径批量打开文件；单个文件失败不阻断其余文件，单标签模式且当前已有文档时直接拉起新窗口。 */
  async function openPaths(paths) {
    const clean = Array.isArray(paths) ? paths.map((p) => String(p ?? '').trim()).filter(Boolean) : []
    if (!clean.length) return
    if (!isSingleWindowMode()) {
      const { files: loaded, errors } = await readPathsBatch(clean)
      if (loaded.length) await openAll(loaded)
      reportBatchErrors(errors)
      return
    }
    const blank = solePristineBlank()
    const fresh = []
    let activatedExisting = false
    for (const filePath of clean) {
      const existing = workspace.docs.find((doc) => samePath(doc.path, filePath))
      if (existing) {
        workspace.activate(existing)
        recordRecent(existing.path)
        activatedExisting = true
        continue
      }
      if (!fresh.some((item) => samePath(item, filePath))) fresh.push(filePath)
    }
    if (!fresh.length) {
      if (activatedExisting) await platform.bringWindowToFront?.()
      return
    }
    if (blank) {
      let openedInBlank = false
      const collectedErrors = []
      for (const filePath of fresh) {
        if (!openedInBlank) {
          const { files: loaded, errors } = await readPathsBatch([filePath])
          if (errors.length) {
            const baseName = fileBaseName(filePath)
            for (const errMsg of errors) {
              collectedErrors.push(fresh.length > 1 && baseName && !errMsg.includes(baseName) ? `“${baseName}”：${errMsg}` : errMsg)
            }
          }
          if (loaded.length) {
            await openAll(loaded)
            await platform.bringWindowToFront?.()
            openedInBlank = true
          }
        } else {
          recordRecent(filePath)
          await platform.spawnNewWindow([filePath])
        }
      }
      reportBatchErrors(collectedErrors)
      return
    }
    for (const filePath of fresh) {
      recordRecent(filePath)
      await platform.spawnNewWindow([filePath])
    }
  }

  /** 弹出文件选择框打开文件，部分失败时照常打开其余文件并提示失败原因。 */
  async function openFromDialog() {
    if (typeof platform.openFilesBatch === 'function') {
      const { files: loaded, errors } = await platform.openFilesBatch()
      if (loaded?.length) await openAll(loaded)
      reportBatchErrors(errors)
      return
    }
    return openAll(await platform.openFiles())
  }

  /** 打开启动命令行传入的文件列表，兼容批量部分失败结果。 */
  async function openStartup() {
    if (typeof platform.consumeStartupFilesBatch === 'function') {
      const { files: loaded, errors } = await platform.consumeStartupFilesBatch()
      if (loaded?.length) await openAll(loaded)
      reportBatchErrors(errors)
      return
    }
    const startup = await platform.consumeStartupFiles?.()
    if (startup?.length) await openAll(startup)
  }

  /** 新建空白文档：多标签模式新增标签页，单标签模式拉起新的前景空白窗口。 */
  async function newDocument() {
    if (isSingleWindowMode()) {
      await platform.spawnNewWindow([])
      return
    }
    workspace.addBlank()
  }

  /** 构造跨窗口移交的完整草稿载荷（含实时光标/滚动/阅读页码及未存盘红笔标注）。 */
  function createTabHandoffPayload(doc) {
    return toDraft(withCurrentViewState(doc), { omitCleanText: canReadDisk() })
  }

  /** 判断文档是否因超出未保存文本上限而拒绝跨窗口移交，避免序列化失败或丢失正文。 */
  function isOversizedUnsavedForHandoff(doc) {
    const needsText = !canReadDisk() || isDirty(doc) || !doc.path
    return needsText && (doc.content?.length ?? 0) > MAX_HANDOFF_TEXT_LENGTH
  }

  /** 将已打开的同路径标签移动到跨窗口拖入指定的插槽位置。 */
  function moveExistingToSlot(existing, slotIndex) {
    const currentIndex = workspace.docs.indexOf(existing)
    if (currentIndex < 0 || slotIndex == null || !Number.isFinite(Number(slotIndex))) return
    const raw = Math.max(0, Math.min(workspace.docs.length, Math.trunc(Number(slotIndex))))
    const dest = raw > currentIndex ? raw - 1 : raw
    if (dest !== currentIndex) workspace.move(existing, dest)
  }

  /** 将指定标签页完整草稿（含实时光标/滚动/阅读页码）转移到新独立窗口；等待期间若有新编辑则保留原标签避免丢稿。 */
  async function detachTab(doc, { screenX, screenY, hasPos = false } = {}) {
    if (!doc || workspace.docs.length < 2 || !canSpawn() || !workspace.docs.includes(doc)) return false
    if (isOversizedUnsavedForHandoff(doc)) {
      notify('超大未保存文档暂不支持跨窗口拖拽，请先保存后再移动。')
      return false
    }
    const snapContent = doc.content
    const snapEncoding = doc.encoding
    const snapEol = doc.eol
    if (typeof onBeforeTabTransfer === 'function') await onBeforeTabTransfer(doc)
    const draftJson = JSON.stringify(createTabHandoffPayload(doc))
    const ok = await platform.spawnWindowWithDraft({ draftJson, screenX, screenY, hasPos })
    if (!ok || !workspace.docs.includes(doc)) return false
    if (doc.content !== snapContent || doc.encoding !== snapEncoding || doc.eol !== snapEol) {
      notify(`“${doc.name}”在移出期间有新的修改，已保留原标签页以免丢失内容。`)
      return false
    }
    workspace.remove(doc)
    doc.bytes = null
    return true
  }

  /** 完成脱离标签栏的拖拽释放：处理跨窗口停靠、单开新窗口与单标签窗口随鼠标移动。 */
  async function completeTabDrag(doc) {
    if (!doc || !workspace.docs.includes(doc)) {
      await platform.endTabDrag?.({ detached: true, cancel: true, isSingleDocSource: false, draftJson: '' })
      return { action: 'none' }
    }
    if (isOversizedUnsavedForHandoff(doc)) {
      await platform.endTabDrag?.({ detached: true, cancel: true, isSingleDocSource: false, draftJson: '' })
      notify('超大未保存文档暂不支持跨窗口拖拽，请先保存后再移动。')
      return { action: 'none' }
    }
    const snapContent = doc.content
    const snapEncoding = doc.encoding
    const snapEol = doc.eol
    const isSingleDocSource = workspace.docs.length === 1
    if (typeof onBeforeTabTransfer === 'function') await onBeforeTabTransfer(doc)
    const draftJson = JSON.stringify(createTabHandoffPayload(doc))
    const res = (await platform.endTabDrag?.({
      detached: true,
      cancel: false,
      isSingleDocSource,
      draftJson,
    })) ?? { action: 'none' }
    const action = typeof res?.action === 'string' && res.action ? res.action : 'none'

    if (action === 'moved_self' || action === 'none' || !workspace.docs.includes(doc)) {
      return { action }
    }
    if (doc.content !== snapContent || doc.encoding !== snapEncoding || doc.eol !== snapEol) {
      notify(`“${doc.name}”在移出期间有新的修改，已保留原标签页以免丢失内容。`)
      return { action: 'kept_modified' }
    }
    if (action === 'docked' && workspace.docs.length === 1 && workspace.docs[0] === doc) {
      if (typeof onLastTabDocked === 'function') await onLastTabDocked(doc)
      else await platform.confirmClose?.()
      return { action }
    }
    if (action === 'docked' || action === 'torn_off') {
      workspace.remove(doc)
      doc.bytes = null
    }
    return { action }
  }

  /** 接收其他窗口拖入的标签页草稿并按目标插槽插入或安全合并，落盘后两阶段确认清理 handoff 文件。 */
  async function acceptDroppedTab({ token = '', draftJson = '', index } = {}) {
    if (!draftJson || typeof draftJson !== 'string') return false
    let parsed
    try {
      parsed = JSON.parse(draftJson)
    } catch (error) {
      console.error(error)
      notify('无法读取拖入的标签页内容。')
      return false
    }
    const entry = Array.isArray(parsed?.docs) ? parsed.docs[0] : Array.isArray(parsed) ? parsed[0] : parsed
    if (!entry || typeof entry !== 'object') {
      notify('无法读取拖入的标签页内容。')
      return false
    }

    const finalizeAccept = async () => {
      try {
        await onTabAccepted?.()
      } catch (error) {
        console.error(error)
      }
      if (token) await platform.ackHandoff?.(token)
    }

    const incomingDirty = Boolean(entry.dirty)
    const existing = entry.path ? workspace.docs.find((doc) => doc.path && samePath(doc.path, entry.path)) : null

    if (existing) {
      if (!incomingDirty) {
        moveExistingToSlot(existing, index)
        workspace.activate(existing)
        recordRecent(existing.path)
        await finalizeAccept()
        return true
      }
      let incomingDoc
      try {
        incomingDoc = fromDraft(entry)
      } catch (error) {
        console.error(error)
        notify(`无法恢复拖入的标签页“${entry.name ?? '未命名'}”。`)
        return false
      }
      if (!isDirty(existing)) {
        workspace.update(existing, {
          content: incomingDoc.content,
          bytes: null,
          encoding: incomingDoc.encoding,
          encodingPinned: incomingDoc.encodingPinned,
          eol: incomingDoc.eol,
          saved: null,
          modTime: incomingDoc.modTime ?? existing.modTime,
          language: incomingDoc.languagePinned ? incomingDoc.language : existing.language,
          languagePinned: incomingDoc.languagePinned || existing.languagePinned,
          reading: incomingDoc.reading,
          cursor: incomingDoc.cursor,
          scrollTop: incomingDoc.scrollTop,
          readerPage: incomingDoc.readerPage,
          overwrittenByOtherTab: Boolean(incomingDoc.overwrittenByOtherTab),
        })
        moveExistingToSlot(existing, index)
        workspace.activate(existing)
        if (typeof applyViewState === 'function' && (existing.cursor > 0 || existing.scrollTop > 0 || existing.readerPage > 0)) {
          applyViewState(existing, { cursor: existing.cursor, scrollTop: existing.scrollTop, readerPage: existing.readerPage })
        }
        recordRecent(existing.path)
        await finalizeAccept()
        return true
      }
      // 源与目标两个同路径标签均有未保存更改：保留为独立标签页并双方标记冲突，杜绝静默覆盖丢稿。
      applyChange(incomingDoc, { overwrittenByOtherTab: true })
      workspace.update(existing, { overwrittenByOtherTab: true })
      const targetIndex =
        index != null && Number.isFinite(Number(index))
          ? Math.max(0, Math.min(workspace.docs.length, Math.trunc(Number(index))))
          : workspace.docs.length
      workspace.add(incomingDoc, { index: targetIndex })
      workspace.activate(incomingDoc)
      if (typeof applyViewState === 'function' && (incomingDoc.cursor > 0 || incomingDoc.scrollTop > 0 || incomingDoc.readerPage > 0)) {
        applyViewState(incomingDoc, {
          cursor: incomingDoc.cursor,
          scrollTop: incomingDoc.scrollTop,
          readerPage: incomingDoc.readerPage,
        })
      }
      recordRecent(incomingDoc.path)
      notify(`“${incomingDoc.name}”在当前窗口已有未保存的更改，已保留为独立标签页以免丢失内容。`)
      await finalizeAccept()
      return true
    }

    let doc = null
    let mixedEol = false
    if (!incomingDirty && entry.path && canReadDisk()) {
      let diskFile = null
      try {
        diskFile = await readSingleDiskFile(entry.path)
      } catch (error) {
        console.error(error)
        notify(error?.message || `无法读取“${entry.name ?? fileBaseName(entry.path)}”。`)
        return false
      }
      if (!diskFile) {
        if (typeof entry.text === 'string' && entry.text.length > 0) {
          doc = fromDraft({ ...entry, dirty: true })
        } else {
          notify(`找不到“${entry.name ?? fileBaseName(entry.path)}”，文件可能已被移动或删除。`)
          if (token) await platform.ackHandoff?.(token)
          return false
        }
      } else {
        const preferredEncoding =
          entry.encodingPinned === true ||
          (entry.encodingPinned === undefined && entry.encoding && entry.encoding !== 'utf-8' && entry.encoding !== 'gbk')
            ? entry.encoding
            : null
        const opened = openDocument(diskFile, { preferredEncoding })
        doc = opened.doc
        releaseLargeRawBytes(doc)
        mixedEol = opened.mixedEol
        applyChange(doc, {
          ...(entry.languagePinned ? { language: entry.language, languagePinned: true } : {}),
          encodingPinned: Boolean((entry.encodingPinned || preferredEncoding) && doc.encoding === entry.encoding && !doc.lossy),
          reading: Boolean(entry.reading),
          cursor: nonNegativeInt(entry.cursor),
          scrollTop: nonNegativeScroll(entry.scrollTop),
          readerPage: nonNegativeInt(entry.readerPage),
        })
        recordRecent(doc.path)
      }
    } else {
      try {
        doc = fromDraft(entry)
      } catch (error) {
        console.error(error)
        notify(`无法恢复拖入的标签页“${entry.name ?? '未命名'}”。`)
        return false
      }
      if (doc.path) recordRecent(doc.path)
    }

    const targetIndex =
      index != null && Number.isFinite(Number(index))
        ? Math.max(0, Math.min(workspace.docs.length, Math.trunc(Number(index))))
        : workspace.docs.length
    workspace.add(doc, { index: targetIndex })
    workspace.activate(doc)
    if (typeof applyViewState === 'function' && (doc.cursor > 0 || doc.scrollTop > 0 || doc.readerPage > 0)) {
      applyViewState(doc, { cursor: doc.cursor, scrollTop: doc.scrollTop, readerPage: doc.readerPage })
    }
    if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
    else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
    await finalizeAccept()
    return true
  }

  /** 切换单/多标签模式：切为单标签前先落盘偏好，再静默移除多余空白页并将其他非当前标签拆入独立窗口。 */
  async function setTabMode(mode) {
    if (mode !== 'multi' && mode !== 'single') return
    await preferences?.set('tabMode', mode)
    if (mode !== 'single') return
    const active = workspace.active
    const others = workspace.docs.filter((doc) => doc !== active)
    for (const doc of others) {
      if (isPristine(doc)) {
        workspace.remove(doc)
      } else if (canSpawn()) {
        await detachTab(doc)
      }
    }
  }

  /** 执行单次文件保存流程；返回是否真的存好了，用户取消时返回 false，出错时抛错。 */
  async function saveOnce(doc, { saveAs = false } = {}) {
    if (doc.lossy) throw new Error('这个文件的编码无法识别，保存会损坏原文件。请先在右下角更换编码。')
    const pending = snapshot(doc)
    const prevName = doc.name
    const name = resolveSaveName(doc, { saveAs })
    const expectedModTime = doc.modTime ?? 0
    let renameTo = ''

    // 已保存文件在手动切换为不匹配的语言后，首次 Ctrl+S 询问是否顺带改后缀重命名。
    if (
      doc.path &&
      !saveAs &&
      doc.languagePinned &&
      doc.renameDeclinedLanguage !== doc.language &&
      !doesFilenameMatchLanguage(doc.name, doc.language)
    ) {
      const ext = preferredExtension(doc.language)
      const suggestedName = replaceFilenameExtension(doc.name, ext)
      if (suggestedName !== doc.name) {
        const langLabel = doc.language ?? '纯文本'
        workspace.activate(doc)
        const choice = await confirm({
          title: `是否将文件后缀改为 .${ext}？`,
          message: `当前语言已设为“${langLabel}”，是否将“${doc.name}”重命名为“${suggestedName}”并保存？`,
          actions: [
            { id: 'cancel', label: '取消' },
            { id: 'keep', label: '保持原名' },
            { id: 'rename', label: '重命名并保存', kind: 'primary' },
          ],
        })
        if (choice === 'keep') workspace.update(doc, { renameDeclinedLanguage: doc.language })
        else if (choice === 'rename') renameTo = suggestedName
        else return false
      }
    }

    let useSaveAs = saveAs
    let force = false
    let overwriteDest = false
    // 该标签所指向的文件已被另一标签另存为/改名覆盖时，直接保存前必须显式询问，防止 modTime 相同或为空时静默覆盖。
    if (!saveAs && !renameTo && doc.path && doc.overwrittenByOtherTab) {
      workspace.activate(doc)
      const choice = await confirm({
        title: `“${doc.name}”已被另一标签页覆盖`,
        message: '继续保存会覆盖磁盘上的新内容。',
        actions: [
          { id: 'cancel', label: '取消' },
          { id: 'overwrite', label: '仍然保存', kind: 'danger' },
        ],
      })
      if (choice !== 'overwrite') return false
      force = true
    }

    const runSave = () =>
      platform.saveFile({
        name,
        path: doc.path,
        bytes: pending.bytes,
        saveAs: useSaveAs,
        expectedModTime,
        force,
        ...(renameTo ? { renameTo, overwriteDest } : {}),
      })

    let target = await runSave()
    while (target?.conflict || target?.destExists) {
      if (target.conflict) {
        if (force) return false
        workspace.activate(doc)
        const choice = await confirm({
          title: `“${doc.name}”已被其他程序修改`,
          message: '继续保存会覆盖磁盘上的新内容。',
          actions: [
            { id: 'cancel', label: '取消' },
            { id: 'overwrite', label: '仍然保存', kind: 'danger' },
          ],
        })
        if (choice !== 'overwrite') return false
        force = true
        useSaveAs = false
      } else if (target.destExists) {
        if (overwriteDest) return false
        workspace.activate(doc)
        const destName = target.name || renameTo
        const choice = await confirm({
          title: `“${destName}”已存在`,
          message: '同目录下已有同名文件，是否覆盖该文件？',
          actions: [
            { id: 'cancel', label: '取消' },
            { id: 'overwrite', label: '覆盖', kind: 'danger' },
          ],
        })
        if (choice !== 'overwrite') return false
        overwriteDest = true
      }
      target = await runSave()
    }
    if (!target || target.conflict || target.destExists) return false
    const pathChangeKind = saveAs ? 'saveAs' : renameTo ? 'rename' : null
    const change = savedChange(doc, pending, target, { pathChangeKind })
    if (canReadDisk() && target.path && (pending.bytes?.byteLength ?? 0) > RAW_BYTES_RELEASE_THRESHOLD) {
      change.bytes = null
      change.canReopenFromDisk = true
    } else if (doc.canReopenFromDisk) {
      change.canReopenFromDisk = false
    }
    pending.bytes = null
    const conflictingTabs = target.path
      ? workspace.docs.filter((other) => other !== doc && samePath(other.path, target.path))
      : []
    workspace.update(doc, change)
    // 另存为或改名覆盖其他已打开标签的路径时：干净标签直接关闭，有未保存改动的保留原 modTime 并标记待冲突确认。
    let keptDirtyConflict = false
    for (const otherDoc of conflictingTabs) {
      if (!workspace.docs.includes(otherDoc)) continue
      if (isDirty(otherDoc)) {
        workspace.update(otherDoc, { saved: null, overwrittenByOtherTab: true })
        keptDirtyConflict = true
      } else {
        workspace.remove(otherDoc)
        otherDoc.bytes = null
      }
    }
    if (target.path) recordRecent(target.path)
    if (keptDirtyConflict) {
      notify(`“${target.name}”已在另一标签页打开且有未保存的更改，原标签页已保留为未保存状态。`)
    }
    if (target.oldFileRemoveFailed) {
      const oldName = target.oldFileName || prevName
      notify(`已保存为“${target.name}”，但旧文件“${oldName}”未能删除，请手动清理。`)
    }
    return true
  }

  /** 同一文档串行保存，防止连按或按住 Ctrl+S 并发触发并拿旧修改时间误报外部冲突。 */
  async function save(doc, { saveAs = false } = {}) {
    const existing = inFlightSaves.get(doc)
    if (existing) {
      existing.queued = true
      if (saveAs) existing.queuedSaveAs = true
      return existing.promise
    }
    const state = { queued: false, queuedSaveAs: false, promise: null }
    const runner = (async () => {
      let nextSaveAs = saveAs
      let lastResult = false
      for (;;) {
        lastResult = await saveOnce(doc, { saveAs: nextSaveAs })
        if (!lastResult || !state.queued) break
        const runSaveAs = state.queuedSaveAs
        state.queued = false
        state.queuedSaveAs = false
        if (!runSaveAs && !isDirty(doc)) break
        nextSaveAs = runSaveAs
      }
      return lastResult
    })()
    state.promise = runner
    inFlightSaves.set(doc, state)
    try {
      return await runner
    } finally {
      if (inFlightSaves.get(doc) === state) inFlightSaves.delete(doc)
    }
  }

  /** 关闭前询问未保存的改动；返回是否真的关闭。关闭非空白标签时按内存安全策略压入恢复栈并保留当前位置。 */
  async function close(doc) {
    const index = workspace.docs.indexOf(doc)
    if (index < 0) return false
    let discardedDirtyDisk = false
    if (isDirty(doc)) {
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
      if (choice === 'cancel') return false
      if (choice === 'save' && !(await save(doc))) return false
      if (choice === 'discard' && doc.path && !doc.externalDeleted) discardedDirtyDisk = true
    }
    if (!isPristine(doc)) {
      const docWithView = withCurrentViewState(doc)
      const finalWasDirty = discardedDirtyDisk ? false : isDirty(doc)
      if (!finalWasDirty && doc.path && !doc.externalDeleted && canReadDisk()) {
        // 干净有路径文件绝不把整篇正文拷贝到 closedTabs，恢复时直接重读磁盘，杜绝百兆内存泄漏。
        closedTabs.push({
          path: doc.path,
          draft: toDraft(docWithView, { omitCleanText: true }),
          index,
          wasDirty: false,
        })
      } else if ((doc.content?.length ?? 0) <= MAX_CLOSED_TAB_TEXT_LENGTH) {
        closedTabs.push({
          path: doc.path,
          draft: toDraft(docWithView),
          index,
          wasDirty: finalWasDirty,
        })
      }
      if (closedTabs.length > MAX_CLOSED_TABS) closedTabs.shift()
    }
    workspace.remove(doc)
    // 移出工作区后立刻切断原始字节缓冲引用，辅助 V8 回收大文件内存。
    doc.bytes = null
    return true
  }

  /** 按原位恢复最近关闭的标签页并还原关闭前的光标/滚动位置；单标签且当前非空白时在新窗口中恢复。 */
  async function reopenClosed() {
    while (closedTabs.length) {
      const entry = closedTabs.pop()
      const existing = entry.path && workspace.docs.find((doc) => samePath(doc.path, entry.path))
      if (existing) {
        workspace.activate(existing)
        return true
      }

      const blank = solePristineBlank()
      if (isSingleWindowMode() && !blank) {
        if (entry.path && !entry.wasDirty && canReadDisk()) {
          const status = await checkDiskFileStatus(entry.path)
          if (status === 'missing') {
            notify(`找不到“${entry.draft.name}”，文件可能已被移动或删除。`)
            return false
          }
          recordRecent(entry.path)
          const hasSavedState =
            (entry.draft.cursor ?? 0) > 0 ||
            (entry.draft.scrollTop ?? 0) > 0 ||
            (entry.draft.readerPage ?? 0) > 0 ||
            entry.draft.reading ||
            entry.draft.languagePinned ||
            entry.draft.encodingPinned
          if (hasSavedState) {
            await platform.spawnWindowWithDraft({ draftJson: JSON.stringify(entry.draft) })
          } else {
            await platform.spawnNewWindow([entry.path])
          }
          return true
        }
        await platform.spawnWindowWithDraft({ draftJson: JSON.stringify(entry.draft) })
        return true
      }

      let doc = null
      let mixedEol = false

      if (entry.path && !entry.wasDirty && canReadDisk()) {
        const diskFile = await readSingleDiskFile(entry.path)
        if (!diskFile) {
          notify(`找不到“${entry.draft.name}”，文件可能已被移动或删除。`)
          return false
        }
        const preferredEncoding = entry.draft.encodingPinned ? entry.draft.encoding : null
        const opened = openDocument(diskFile, { preferredEncoding })
        doc = opened.doc
        releaseLargeRawBytes(doc)
        mixedEol = opened.mixedEol
        applyChange(doc, {
          ...(entry.draft.languagePinned ? { language: entry.draft.language, languagePinned: true } : {}),
          encodingPinned: Boolean(entry.draft.encodingPinned && doc.encoding === entry.draft.encoding && !doc.lossy),
          reading: Boolean(entry.draft.reading),
          cursor: nonNegativeInt(entry.draft.cursor),
          scrollTop: nonNegativeScroll(entry.draft.scrollTop),
          readerPage: nonNegativeInt(entry.draft.readerPage),
        })
        recordRecent(doc.path)
      } else {
        doc = fromDraft(entry.draft)
      }

      workspace.add(doc, { index: Math.min(entry.index, workspace.docs.length) })
      workspace.activate(doc)
      if (typeof applyViewState === 'function' && (doc.cursor > 0 || doc.scrollTop > 0 || doc.readerPage > 0)) {
        applyViewState(doc, { cursor: doc.cursor, scrollTop: doc.scrollTop, readerPage: doc.readerPage })
      }
      if (blank && workspace.docs.length > 1) workspace.remove(blank)
      if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
      else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
      return true
    }
    return false
  }

  /** 打开最近打开列表中的指定路径；仅明确确认文件不存在时才清理记录，无法取得状态时不误删。 */
  async function openRecent(filePath) {
    if (!filePath) return false
    const existing = workspace.docs.find((doc) => samePath(doc.path, filePath))
    if (existing) {
      workspace.activate(existing)
      recordRecent(existing.path)
      return true
    }
    if (isSingleWindowMode() && !solePristineBlank()) {
      const status = await checkDiskFileStatus(filePath)
      if (status === 'missing') {
        removeRecent(filePath)
        notify(`找不到“${fileBaseName(filePath)}”，已从最近打开列表中移除。`)
        return false
      }
      if (status === 'unknown') {
        let diskFile = null
        try {
          diskFile = await readSingleDiskFile(filePath)
        } catch (error) {
          notify(error?.message || `无法访问“${fileBaseName(filePath)}”，请检查网络连接或文件权限。`)
          return false
        }
        if (!diskFile) {
          notify(`暂时无法确认“${fileBaseName(filePath)}”是否存在，已保留最近打开记录。`)
          return false
        }
      }
      recordRecent(filePath)
      await platform.spawnNewWindow([filePath])
      return true
    }
    let diskFile = null
    try {
      if (typeof platform.readFileByPath === 'function' && typeof platform.statFiles === 'function') {
        diskFile = await platform.readFileByPath(filePath)
      } else {
        diskFile = await readSingleDiskFile(filePath)
      }
    } catch (error) {
      notify(error?.message || `无法读取“${fileBaseName(filePath)}”，请检查网络连接或文件权限。`)
      return false
    }
    if (!diskFile) {
      removeRecent(filePath)
      notify(`找不到“${fileBaseName(filePath)}”，已从最近打开列表中移除。`)
      return false
    }
    await openAll([diskFile])
    return true
  }

  /** 清空最近打开记录。 */
  function clearRecent() {
    preferences?.set('recentFiles', [])
  }

  /** 将磁盘最新文件内容覆盖回现有文档，保留阅读状态、用户手动固定的语言与编码。 */
  function applyReloadedDiskFile(doc, diskFile) {
    const preferredEncoding = doc.encodingPinned ? doc.encoding : null
    const { doc: reloaded, mixedEol } = openDocument(diskFile, { preferredEncoding })
    const releaseBytes = canReadDisk() && Boolean(doc.path) && (reloaded.bytes?.byteLength ?? 0) > RAW_BYTES_RELEASE_THRESHOLD
    workspace.update(doc, {
      content: reloaded.content,
      bytes: releaseBytes ? null : reloaded.bytes,
      canReopenFromDisk: releaseBytes,
      encoding: reloaded.encoding,
      encodingPinned: Boolean(doc.encodingPinned && reloaded.encoding === doc.encoding && !reloaded.lossy),
      eol: reloaded.eol,
      lossy: reloaded.lossy,
      saved: reloaded.saved,
      modTime: reloaded.modTime,
      promptedExternalModTime: null,
      externalDeleted: false,
      overwrittenByOtherTab: false,
      ...(doc.languagePinned ? {} : { language: reloaded.language }),
    })
    return mixedEol
  }

  /** 窗口回到前台时批量检测已打开文件的外部修改或外部删除：干净文档静默同步，外部删除标为未保存并提示一次。 */
  async function syncExternalChanges() {
    if (syncingExternal || typeof platform.statFiles !== 'function') return
    syncingExternal = true
    try {
      const tracked = workspace.docs.filter((doc) => doc.path && (doc.modTime != null || doc.externalDeleted))
      if (!tracked.length) return
      const stats = (await platform.statFiles(tracked.map((doc) => doc.path))) ?? []
      if (!Array.isArray(stats) || !stats.length) return

      for (const doc of tracked) {
        if (!workspace.docs.includes(doc)) continue
        const stat = stats.find((item) => item && samePath(item.path, doc.path))
        if (!stat) continue

        if (!stat.exists) {
          if (!doc.externalDeleted) {
            workspace.update(doc, { saved: null, modTime: null, externalDeleted: true })
            notify(`“${doc.name}”已在外部被移动或删除，当前内容尚未保存。`)
          }
          continue
        }

        if (doc.externalDeleted) {
          const diskFile = await readSingleDiskFile(doc.path)
          if (!diskFile || !workspace.docs.includes(doc)) continue
          const preferredEncoding = doc.encodingPinned ? doc.encoding : null
          const { doc: reloaded } = openDocument(diskFile, { preferredEncoding })
          if (reloaded.content.eq(doc.content) && reloaded.encoding === doc.encoding && reloaded.eol === doc.eol) {
            workspace.update(doc, {
              saved: { content: doc.content, encoding: doc.encoding, eol: doc.eol },
              modTime: reloaded.modTime ?? stat.modTime,
              externalDeleted: false,
              overwrittenByOtherTab: false,
              promptedExternalModTime: null,
            })
            continue
          }
          workspace.update(doc, { externalDeleted: false })
        }

        if (stat.modTime === doc.modTime) continue

        if (!isDirty(doc)) {
          const diskFile = await readSingleDiskFile(doc.path)
          if (!diskFile || !workspace.docs.includes(doc) || isDirty(doc)) continue
          const mixedEol = applyReloadedDiskFile(doc, diskFile)
          if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
          else if (mixedEol) notify(`“${doc.name}”已同步外部修改，且混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
          else notify(`“${doc.name}”已同步外部修改。`)
          continue
        }

        if (doc.promptedExternalModTime === stat.modTime) continue
        workspace.update(doc, { promptedExternalModTime: stat.modTime })
        workspace.activate(doc)
        const choice = await confirm({
          title: `“${doc.name}”已被其他程序修改`,
          message: '当前标签页有未保存的更改，是否放弃本地更改并重新加载磁盘上的新内容？',
          actions: [
            { id: 'keep', label: '保留当前内容' },
            { id: 'reload', label: '重新加载', kind: 'danger' },
          ],
        })
        if (choice !== 'reload' || !workspace.docs.includes(doc)) continue
        const diskFile = await readSingleDiskFile(doc.path)
        if (!diskFile || !workspace.docs.includes(doc)) continue
        const mixedEol = applyReloadedDiskFile(doc, diskFile)
        if (doc.lossy) notify(`无法识别“${doc.name}”的编码，已设为只读。可在右下角更换编码。`)
        else if (mixedEol) notify(`“${doc.name}”混用了多种换行符，保存时会统一为 ${labelOf(LINE_ENDINGS, doc.eol)}。`)
      }
    } finally {
      syncingExternal = false
    }
  }

  return {
    newDocument,
    detachTab,
    completeTabDrag,
    acceptDroppedTab,
    setTabMode,
    openLoaded: openAll,
    openFromDialog,
    openStartup,
    openDropped: async (files) => openAll(await platform.readFiles(files)),
    openPaths,
    openRecent,
    clearRecent,
    canReopenClosed: () => closedTabs.length > 0,
    reopenClosed,
    syncExternalChanges,
    save,
    close,

    /** 显示乱码时，换一种编码重新读取；已释放原始字节的大文件按需从磁盘重读后再释放。 */
    reopen(doc, encoding) {
      if (doc.bytes) {
        workspace.update(doc, decodeAgain(doc, encoding))
        if (doc.lossy) notify('这种编码也无法正确读取，文件仍为只读。')
        return
      }
      if (!doc.path || !canReadDisk()) return
      return (async () => {
        const diskFile = await readSingleDiskFile(doc.path)
        if (!diskFile) {
          notify(`找不到“${doc.name}”，无法按新编码重新读取。`)
          return
        }
        const change = decodeAgain({ ...doc, bytes: diskFile.bytes }, encoding)
        const releaseBytes = (diskFile.bytes?.byteLength ?? 0) > RAW_BYTES_RELEASE_THRESHOLD
        workspace.update(doc, {
          ...change,
          bytes: releaseBytes ? null : diskFile.bytes,
          canReopenFromDisk: releaseBytes,
        })
        if (doc.lossy) notify('这种编码也无法正确读取，文件仍为只读。')
      })()
    },
  }
}
