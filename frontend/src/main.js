// 本模块是入口，只负责创建各模块并接在一起，不写具体功能。
import { createAnnotations, createRedPenController } from './app/annotations.js'
import { createCommands } from './app/commands.js'
import { createDrafts } from './app/drafts.js'
import { createFiles } from './app/files.js'
import { createFonts } from './app/fonts.js'
import { loadPreferences } from './app/preferences.js'
import { createUpdater, resolveUpgradeFromVersion } from './app/updater.js'
import { CURRENT_VERSION, getBuiltInRelease, parseReleaseMarkdown } from './core/changelog.js'
import { createWorkspace } from './core/workspace.js'
import { createEditor } from './editor/editor.js'
import * as platform from './platform.js'
import { confirmDialog } from './ui/dialog.js'
import { byId } from './ui/dom.js'
import { openMenu } from './ui/menu.js'
import { guard, reportError, toast } from './ui/toast.js'
import { openAboutDialog } from './views/about.js'
import { openAnnotationNoteDialog, openAnnotationsListDialog } from './views/annotations.js'
import { createContent } from './views/content.js'
import { openGoToLineDialog } from './views/goto-line.js'
import { createMainMenu } from './views/main-menu.js'
import { createRedPenToolbar } from './views/redpen-toolbar.js'
import { openReleaseNotesDialog } from './views/release-notes.js'
import { openShortcutsDialog } from './views/shortcuts-dialog.js'
import { bindShortcuts, shortcutText } from './views/shortcuts.js'
import { createStatusbar } from './views/statusbar.js'
import { createTabs } from './views/tabs.js'
import { applyAppearance, applyFontPreference, bindFileDrop, bindWindowControls, bindWindowFocus, protectOnExit, renderIcons } from './views/window.js'

const copy = guard(async (text) => { await platform.copyText(text); return true })
let commands, contentView, editor, redPen

// 数据与流程
const workspace = createWorkspace()
const preferences = await loadPreferences({ platform, onError: reportError, notify: toast })
const fonts = createFonts({ platform, preferences, confirm: confirmDialog, notify: toast })
// 字体文件可能有十几 MB，与启动同时加载；正文先用备用字体显示，加载完再换上。
const fontsReady = guard(fonts.init)()
const [session, currentVersion] = await Promise.all([
  platform.getWindowSession().catch(() => ({ isSecondary: false, sessionId: '', handoffDraft: '', handoffToken: '' })),
  platform.getAppVersion().catch(() => CURRENT_VERSION),
])
const getViewState = (doc) => {
  const ed = editor?.getViewState?.(doc) ?? { cursor: 0, scrollTop: 0 }
  const rd = contentView?.getViewState?.(doc) ?? { scrollTop: 0, readerPage: 0 }
  return { cursor: ed.cursor, scrollTop: doc.reading ? rd.scrollTop : ed.scrollTop, readerPage: rd.readerPage }
}
const applyViewState = (doc, state) => { editor?.restoreViewState?.(doc, state); contentView?.restoreViewState?.(doc, state) }
const drafts = createDrafts({ workspace, platform, preferences, notify: toast, session, getViewState, applyViewState })
const annotations = createAnnotations({ workspace, platform, notify: toast })
const files = createFiles({
  workspace,
  platform,
  preferences,
  confirm: confirmDialog,
  notify: toast,
  getViewState,
  applyViewState,
  onBeforeTabTransfer: () => annotations.flush(),
  onTabAccepted: () => drafts.flush(),
  onLastTabDocked: async () => { await annotations.flush(); await drafts.cleanup(); await platform.confirmClose() },
})
await guard(annotations.init)()

const showReleaseNotes = (previousVersion = '') =>
  openReleaseNotesDialog({ release: getBuiltInRelease(currentVersion, previousVersion), fromLabel: '更新前', toLabel: '当前版本', openLink: platform.openLink })
const promptUpdate = (info) =>
  openReleaseNotesDialog({
    release: parseReleaseMarkdown({ version: info.latestVersion, previousVersion: info.currentVersion || currentVersion, publishedAt: info.publishedAt, markdown: info.notes, releaseUrl: info.releaseUrl }),
    fromLabel: '当前版本',
    toLabel: '新版本',
    openLink: platform.openLink,
    actions: [{ id: 'skip', label: '跳过此版' }, { id: 'cancel', label: '稍后' }, { id: 'update', label: '立即更新', kind: 'primary' }],
  })
const updater = createUpdater({ platform, preferences, drafts, annotations, confirm: confirmDialog, promptUpdate, notify: toast })
const getShortcutHint = (id) => shortcutText(commands?.[id], id, preferences.get('keybindings'))

// 界面
const tabs = createTabs({
  workspace,
  onClose: guard(files.close),
  onCopyPath: guard(async (filePath) => { await platform.copyText(filePath); toast('已复制文件路径。') }),
  onRevealInExplorer: guard(platform.revealInExplorer),
  canRevealInExplorer: platform.canRevealInExplorer,
  onDetachTab: guard((doc, pos) => files.detachTab(doc, pos)),
  canSpawnWindow: platform.canSpawnWindow,
  onDragStart: (info) => platform.startTabDrag(info),
  onDragDetached: (detached) => platform.setTabDragDetached(detached),
  onDragCancel: ({ detached }) => platform.endTabDrag({ detached, cancel: true, isSingleDocSource: false, draftJson: '' }),
  onDragEndInBar: () => platform.endTabDrag({ detached: false, cancel: false, isSingleDocSource: false, draftJson: '' }),
  onCompleteTabDrag: guard((doc) => files.completeTabDrag(doc)),
  getShortcutHint,
})
const statusbar = createStatusbar({
  workspace,
  onReopen: guard(files.reopen),
  onGoToLine: () => commands?.goToLine.run(),
  onOpenAnnotations: () => commands?.redPenList.run(),
})
editor = createEditor(byId('editor'), {
  workspace,
  copy,
  onCursor: (info) => { statusbar.showCursor(info); drafts.scheduleViewState() },
  onError: reportError,
  onOpenLink: guard((href) => contentView?.openHref?.(href, { preferEditor: false, sourceMode: 'edit' })),
  onAnnotationAction: guard((payload) => redPen?.handleAction(payload)),
  onAnnotationsMapped: annotations.syncMapped,
  getShortcutHint,
})
const windowActions = bindWindowControls(platform.windowControls, { onError: reportError })
commands = createCommands({
  workspace,
  files,
  preferences,
  openSearch: editor.openSearch,
  openGoToLine: () => openGoToLineDialog({ currentLine: statusbar.getCurrentLine(), totalLines: editor.lineCount(), onJump: editor.goToLine }),
  openShortcuts: () => openShortcutsDialog({ commands, preferences, confirm: confirmDialog }),
  selectNextOccurrence: () => { workspace.update(workspace.active, { reading: false }); editor.selectNextOccurrence?.() },
  printPage: () => contentView.print(),
  alwaysOnTop: windowActions,
  redPen: { mark: () => redPen.markSelection(), note: () => redPen.openCompose({ kind: 'note' }), list: () => redPen.openList() },
})
for (const command of Object.values(commands)) command.run = guard(command.run)

contentView = createContent({
  workspace,
  editor,
  copy,
  confirm: confirmDialog,
  printPage: platform.printPage,
  openLink: platform.openLink,
  readLocalImage: platform.readLocalImage,
  openLocalLink: platform.openLocalLink,
  resolveLocalLink: platform.resolveLocalLink,
  openLocalFile: (path) => files.openPaths([path]),
  getAnnotations: annotations.forDoc,
  onAnnotationAction: guard((payload) => redPen?.handleAction(payload)),
  getShortcutHint,
  onViewStateChange: drafts.scheduleViewState,
  shortcut: getShortcutHint('reading'),
})
redPen = createRedPenController({
  workspace,
  annotations,
  editor,
  content: contentView,
  openDialog: openAnnotationNoteDialog,
  openListDialog: openAnnotationsListDialog,
  openTopMenu: openMenu,
  getShortcutHint,
  notify: toast,
})
const redPenToolbar = createRedPenToolbar({ workspace, editor, content: contentView, onAction: guard(redPen.handleAction), onTopButton: guard(redPen.handleTopButton), getShortcutHint })
const syncRedPenCount = (count) => { statusbar.showAnnotations(count); redPenToolbar.syncCount(count) }
annotations.subscribe((doc, list) => {
  editor.setAnnotations?.(doc, list)
  contentView.refreshAnnotations?.(doc, list)
  if (doc === workspace.active) syncRedPenCount(list.length)
})
workspace.on('add', (doc) => editor.setAnnotations?.(doc, annotations.forDoc(doc)))
workspace.on('activate', (doc) => { const list = annotations.forDoc(doc); editor.setAnnotations?.(doc, list); syncRedPenCount(list.length) })
createMainMenu({
  commands,
  preferences,
  fonts,
  confirm: confirmDialog,
  onOpenRecent: guard(files.openRecent),
  onClearRecent: files.clearRecent,
  onChangeTabMode: guard(files.setTabMode),
  onOpenAbout: guard(() => openAboutDialog({ version: currentVersion, preferences, canUpdate: platform.canUpdate(), openLink: platform.openLink, onShowReleaseNotes: () => showReleaseNotes(), onCheckUpdate: platform.canUpdate() ? () => updater.checkNow({ manual: true }) : null })),
})
byId('new').onclick = commands.new.run
byId('open').onclick = commands.open.run
byId('pin').onclick = commands.alwaysOnTop.run
byId('editor').addEventListener('scroll', drafts.scheduleViewState, true)

// 窗口与启动恢复
renderIcons()
bindShortcuts(commands, preferences)
bindFileDrop({ platform, onDropFiles: guard(files.openDropped), onDropPaths: guard(files.openPaths) })
bindWindowFocus(guard(async () => { await files.syncExternalChanges(); await annotations.syncFromDisk?.() }))
protectOnExit({ drafts, annotations, platform, confirm: confirmDialog, workspace, files, preferences, isSecondary: session.isSecondary, onError: reportError })
preferences.subscribe(applyAppearance)
preferences.subscribe(editor.setPreferences)
void fontsReady.then(() => { applyFontPreference(preferences.get('font')); editor.remeasure() })
preferences.subscribe(({ tabMode, keybindings }) => {
  tabs.setTabMode(tabMode)
  contentView.setShortcut(shortcutText(commands.reading, 'reading', keybindings))
  statusbar.syncShortcutHints({
    goToLine: shortcutText(commands.goToLine, 'goToLine', keybindings),
    redPenList: shortcutText(commands.redPenList, 'redPenList', keybindings),
  })
  redPenToolbar.syncTooltips()
})

await drafts.restore()
platform.onOpenPaths(guard(async (paths) => { await files.openPaths(paths); if (!workspace.active?.reading) editor.focus() }))
platform.onTabDragHover((info) => tabs.setDropHover(info))
platform.onAcceptTab(guard(async ({ token, draftJson, clientX }) => {
  const index = tabs.getDropInsertIndex(clientX)
  tabs.setDropHover({ active: false, clientX: 0 })
  if (await files.acceptDroppedTab({ token, draftJson, index }) && !workspace.active?.reading) editor.focus()
}))
await guard(files.openStartup)()
if (preferences.get('tabMode') === 'single' && workspace.docs.length > 1 && platform.canSpawnWindow()) await guard(() => files.setTabMode('single'))()
if (!session.isSecondary) {
  const previousVersion = await platform.getPreviousVersion().catch(() => '')
  const upgradeFrom = resolveUpgradeFromVersion({ currentVersion, lastSeenVersion: preferences.get('lastSeenVersion'), previousVersion, hasSaved: preferences.hasSaved })
  if (upgradeFrom) { preferences.set('lastSeenVersion', currentVersion); void guard(() => showReleaseNotes(upgradeFrom))() }
  else if (!preferences.get('lastSeenVersion')) preferences.set('lastSeenVersion', currentVersion)
  updater.scheduleStartupCheck()
}
