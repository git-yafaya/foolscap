// 本模块是入口，只负责创建各模块并接在一起，不写具体功能。
import { createAnnotations } from './app/annotations.js'
import { createCommands } from './app/commands.js'
import { createDrafts } from './app/drafts.js'
import { createFiles } from './app/files.js'
import { createFonts } from './app/fonts.js'
import { loadPreferences } from './app/preferences.js'
import { createUpdater, resolveUpgradeFromVersion } from './app/updater.js'
import { lineOfOffset } from './core/annotations.js'
import { CURRENT_VERSION, getBuiltInRelease, parseReleaseMarkdown } from './core/changelog.js'
import { createWorkspace } from './core/workspace.js'
import { createEditor } from './editor/editor.js'
import * as platform from './platform.js'
import { confirmDialog } from './ui/dialog.js'
import { byId } from './ui/dom.js'
import { guard, reportError, toast } from './ui/toast.js'
import { openAboutDialog } from './views/about.js'
import { openAnnotationNoteDialog, openAnnotationsListDialog } from './views/annotations.js'
import { createContent } from './views/content.js'
import { openGoToLineDialog } from './views/goto-line.js'
import { createMainMenu } from './views/main-menu.js'
import { openReleaseNotesDialog } from './views/release-notes.js'
import { bindShortcuts, shortcutText } from './views/shortcuts.js'
import { createStatusbar } from './views/statusbar.js'
import { createTabs } from './views/tabs.js'
import { applyAppearance, bindFileDrop, bindWindowControls, bindWindowFocus, protectOnExit, renderIcons } from './views/window.js'

const copy = guard(async (text) => {
  await platform.copyText(text)
  return true
})

// 数据与流程
const workspace = createWorkspace()
const preferences = await loadPreferences({ platform, onError: reportError })
const session = await platform.getWindowSession().catch(() => ({ isSecondary: false, sessionId: '', handoffDraft: '' }))
const currentVersion = await platform.getAppVersion().catch(() => CURRENT_VERSION)
const files = createFiles({ workspace, platform, preferences, confirm: confirmDialog, notify: toast })
const drafts = createDrafts({ workspace, platform, preferences, notify: toast, session })
const annotations = createAnnotations({ workspace, platform, notify: toast })
const fonts = createFonts({ platform, preferences, confirm: confirmDialog, notify: toast })
await guard(fonts.init)()
await guard(annotations.init)()
const showReleaseNotes = (previousVersion = '') =>
  openReleaseNotesDialog({
    release: getBuiltInRelease(currentVersion, previousVersion),
    fromLabel: '更新前',
    toLabel: '当前版本',
    openLink: platform.openLink,
  })
const promptUpdate = (info) =>
  openReleaseNotesDialog({
    release: parseReleaseMarkdown({
      version: info.latestVersion,
      previousVersion: info.currentVersion || currentVersion,
      publishedAt: info.publishedAt,
      markdown: info.notes,
      releaseUrl: info.releaseUrl,
    }),
    fromLabel: '当前版本',
    toLabel: '新版本',
    openLink: platform.openLink,
    actions: [
      { id: 'skip', label: '跳过此版' },
      { id: 'cancel', label: '稍后' },
      { id: 'update', label: '立即更新', kind: 'primary' },
    ],
  })
const updater = createUpdater({ platform, preferences, drafts, confirm: confirmDialog, promptUpdate, notify: toast })

// 界面
const closeDocument = guard(files.close)
const tabs = createTabs({
  workspace,
  onClose: closeDocument,
  onCopyPath: guard(async (filePath) => {
    await platform.copyText(filePath)
    toast('已复制文件路径。')
  }),
  onRevealInExplorer: guard(platform.revealInExplorer),
  canRevealInExplorer: platform.canRevealInExplorer,
  onDetachTab: guard((doc, pos) => files.detachTab(doc, pos)),
  canSpawnWindow: platform.canSpawnWindow,
})
let commands
let contentView
let editor
const statusbar = createStatusbar({
  workspace,
  onReopen: guard(files.reopen),
  onGoToLine: () => commands?.goToLine.run(),
  onOpenAnnotations: () => commands?.redPenList.run(),
})

/** 查找文档内覆盖指定偏移的现有红笔标注。 */
const findAnnotationAt = (doc, pos) => annotations.forDoc(doc).find((item) => item.from <= pos && pos <= item.to) ?? null

/** 打开编辑或新建红笔批注弹窗。 */
function editRedPenAnnotation(doc, existing, fallbackRange) {
  if (existing) {
    void openAnnotationNoteDialog({
      quote: existing.quote,
      note: existing.note,
      isNew: false,
      onSave: (note) => {
        annotations.updateNote(doc, existing.id, note)
        toast('已更新红笔批注。')
      },
      onDelete: () => {
        annotations.remove(doc, existing.id)
        toast('已清除红笔标注。')
      },
    })
    return
  }
  if (!fallbackRange || fallbackRange.to <= fallbackRange.from) {
    toast('请先选中要批注的文字。')
    return
  }
  const quote = doc.content.sliceString(fallbackRange.from, Math.min(fallbackRange.to, fallbackRange.from + 2000))
  if (!quote.trim()) {
    toast('请先选中非空白文字。')
    return
  }
  void openAnnotationNoteDialog({
    quote,
    note: '',
    isNew: true,
    onSave: (note) => {
      annotations.addMark(doc, fallbackRange, { note })
      toast(note ? '已添加红笔批注。' : '已添加红笔标注。')
    },
  })
}

/** 统一响应编辑区与阅读页触发的红笔动作（划线、批注、编辑、清除）。 */
function handleAnnotationAction({ action, range, id, annotation } = {}) {
  const doc = workspace.active
  if (!doc) return
  const target = annotation ?? (id ? annotations.forDoc(doc).find((item) => item.id === id) : null)
  if (action === 'mark') {
    const saved = annotations.addMark(doc, range)
    toast(saved ? '已添加红笔标注。' : '请先选中要标注的文字。')
    return
  }
  if (action === 'note') {
    const exact = range ? annotations.forDoc(doc).find((item) => item.from === range.from && item.to === range.to) : null
    editRedPenAnnotation(doc, exact, range)
    return
  }
  if (action === 'edit') {
    if (target) editRedPenAnnotation(doc, target)
    return
  }
  if (action === 'delete') {
    if (target && annotations.remove(doc, target.id)) toast('已清除红笔标注。')
  }
}

const redPenActions = {
  mark() {
    const doc = workspace.active
    if (!doc) return
    if (doc.reading) {
      const range = contentView?.getReaderSelectionRange?.(doc)
      if (!range) return toast('请先选中要标注的文字。')
      const saved = annotations.addMark(doc, range)
      toast(saved ? '已添加红笔标注。' : '请先选中要标注的文字。')
      return
    }
    const sel = editor?.getSelection?.()
    if (!sel) return
    if (!sel.empty) {
      const saved = annotations.addMark(doc, { from: sel.from, to: sel.to })
      toast(saved ? '已添加红笔标注。' : '请先选中要标注的文字。')
      return
    }
    const existing = findAnnotationAt(doc, sel.from)
    if (existing) editRedPenAnnotation(doc, existing)
    else toast('请先选中要标注的文字。')
  },
  note() {
    const doc = workspace.active
    if (!doc) return
    if (doc.reading) {
      const range = contentView?.getReaderSelectionRange?.(doc)
      if (!range) return toast('请先选中要批注的文字。')
      const exact = annotations.forDoc(doc).find((item) => item.from === range.from && item.to === range.to)
      editRedPenAnnotation(doc, exact, range)
      return
    }
    const sel = editor?.getSelection?.()
    if (!sel) return
    if (!sel.empty) {
      const exact = annotations.forDoc(doc).find((item) => item.from === sel.from && item.to === sel.to)
      editRedPenAnnotation(doc, exact, { from: sel.from, to: sel.to })
      return
    }
    editRedPenAnnotation(doc, findAnnotationAt(doc, sel.from))
  },
  list() {
    const doc = workspace.active
    if (!doc) return
    const items = annotations.forDoc(doc).map((item) => ({
      ...item,
      line: lineOfOffset(doc.content, item.from),
    }))
    void openAnnotationsListDialog({
      docName: doc.name,
      items,
      onJump: guard(async (item) => {
        if (doc.reading && (await contentView?.scrollToAnnotation?.(item.id, item.from))) return
        if (doc.reading) workspace.update(doc, { reading: false })
        editor?.selectRange?.(item.from, item.to)
      }),
      onEdit: (item) => editRedPenAnnotation(doc, item),
      onDelete: (item) => annotations.remove(doc, item.id),
      onClearAll: () => {
        annotations.clearDoc(doc)
        toast('已清空当前文档的红笔标注。')
      },
    })
  },
}

editor = createEditor(byId('editor'), {
  workspace,
  copy,
  onCursor: statusbar.showCursor,
  onError: reportError,
  onAnnotationAction: guard(handleAnnotationAction),
  onAnnotationsMapped: (doc, mappedList) => annotations.syncMapped(doc, mappedList),
})
const windowActions = bindWindowControls(platform.windowControls, { onError: reportError })
commands = createCommands({
  workspace,
  files,
  preferences,
  openSearch: editor.openSearch,
  openGoToLine: () =>
    openGoToLineDialog({
      currentLine: statusbar.getCurrentLine(),
      totalLines: editor.lineCount(),
      onJump: (line, column) => editor.goToLine(line, column),
    }),
  printPage: platform.printPage,
  alwaysOnTop: windowActions,
  redPen: redPenActions,
})
for (const command of Object.values(commands)) command.run = guard(command.run)
contentView = createContent({
  workspace,
  editor,
  copy,
  openLink: platform.openLink,
  readLocalImage: platform.readLocalImage,
  resolveLocalLink: platform.resolveLocalLink,
  openLocalFile: (path) => files.openPaths([path]),
  getAnnotations: (doc) => annotations.forDoc(doc),
  onAnnotationAction: guard(handleAnnotationAction),
  shortcut: shortcutText(commands.reading),
})
annotations.subscribe((doc, list) => {
  editor.setAnnotations?.(doc, list)
  contentView.refreshAnnotations?.(doc, list)
  if (doc === workspace.active) statusbar.showAnnotations(list.length)
})
workspace.on('add', (doc) => {
  editor.setAnnotations?.(doc, annotations.forDoc(doc))
})
workspace.on('activate', (doc) => {
  const list = annotations.forDoc(doc)
  editor.setAnnotations?.(doc, list)
  statusbar.showAnnotations(list.length)
})
createMainMenu({
  commands,
  preferences,
  fonts,
  onOpenRecent: guard(files.openRecent),
  onClearRecent: files.clearRecent,
  onChangeTabMode: guard(files.setTabMode),
  onOpenAbout: guard(() =>
    openAboutDialog({
      version: currentVersion,
      preferences,
      canUpdate: platform.canUpdate(),
      openLink: platform.openLink,
      onShowReleaseNotes: () => showReleaseNotes(),
      onCheckUpdate: platform.canUpdate() ? () => updater.checkNow({ manual: true }) : null,
    }),
  ),
})
byId('new').onclick = commands.new.run
byId('open').onclick = commands.open.run
byId('pin').onclick = commands.alwaysOnTop.run

// 窗口
renderIcons()
bindShortcuts(commands)
bindFileDrop({
  platform,
  onDropFiles: guard(files.openDropped),
  onDropPaths: guard(files.openPaths),
})
bindWindowFocus(guard(files.syncExternalChanges))
protectOnExit({
  drafts: {
    ...drafts,
    flush: async (opts) => {
      await annotations.flush()
      return drafts.flush(opts)
    },
    cleanup: async () => {
      await annotations.flush()
      return drafts.cleanup()
    },
    get atRisk() {
      return drafts.atRisk
    },
  },
  platform,
  confirm: confirmDialog,
  workspace,
  files,
  preferences,
  isSecondary: session.isSecondary,
})
preferences.subscribe(applyAppearance)
preferences.subscribe(editor.setPreferences)
preferences.subscribe(({ tabMode }) => tabs.setTabMode(tabMode))

await drafts.restore()
platform.onOpenPaths(guard(async (paths) => {
  await files.openPaths(paths)
  if (!workspace.active?.reading) editor.focus()
}))
await guard(async () => {
  const startup = await platform.consumeStartupFiles()
  if (startup.length) await files.openLoaded(startup)
})()
if (preferences.get('tabMode') === 'single' && workspace.docs.length > 1 && platform.canSpawnWindow()) {
  await guard(() => files.setTabMode('single'))()
}
if (!session.isSecondary) {
  const previousVersion = await platform.getPreviousVersion().catch(() => '')
  const upgradeFrom = resolveUpgradeFromVersion({
    currentVersion,
    lastSeenVersion: preferences.get('lastSeenVersion'),
    previousVersion,
    hasSaved: preferences.hasSaved,
  })
  if (upgradeFrom) {
    preferences.set('lastSeenVersion', currentVersion)
    void guard(() => showReleaseNotes(upgradeFrom))()
  } else if (!preferences.get('lastSeenVersion')) {
    preferences.set('lastSeenVersion', currentVersion)
  }
  updater.scheduleStartupCheck()
}
