// 本模块是入口，只负责创建各模块并接在一起，不写具体功能。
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
import { guard, reportError, toast } from './ui/toast.js'
import { openAboutDialog } from './views/about.js'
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
const currentVersion = await platform.getAppVersion().catch(() => CURRENT_VERSION)
const files = createFiles({ workspace, platform, preferences, confirm: confirmDialog, notify: toast })
const drafts = createDrafts({ workspace, platform, notify: toast })
const fonts = createFonts({ platform, preferences, confirm: confirmDialog, notify: toast })
await guard(fonts.init)()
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
createTabs({
  workspace,
  onClose: closeDocument,
  onCopyPath: guard(async (filePath) => {
    await platform.copyText(filePath)
    toast('已复制文件路径。')
  }),
  onRevealInExplorer: guard(platform.revealInExplorer),
  canRevealInExplorer: platform.canRevealInExplorer,
})
let commands
const statusbar = createStatusbar({
  workspace,
  onReopen: guard(files.reopen),
  onGoToLine: () => commands?.goToLine.run(),
})
const editor = createEditor(byId('editor'), { workspace, copy, onCursor: statusbar.showCursor, onError: reportError })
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
})
for (const command of Object.values(commands)) command.run = guard(command.run)
createContent({
  workspace,
  editor,
  copy,
  openLink: platform.openLink,
  readLocalImage: platform.readLocalImage,
  resolveLocalLink: platform.resolveLocalLink,
  openLocalFile: (path) => files.openPaths([path]),
  shortcut: shortcutText(commands.reading),
})
createMainMenu({
  commands,
  preferences,
  fonts,
  onOpenRecent: guard(files.openRecent),
  onClearRecent: files.clearRecent,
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
protectOnExit({ drafts, platform, confirm: confirmDialog })
preferences.subscribe(applyAppearance)
preferences.subscribe(editor.setPreferences)

await drafts.restore()
platform.onOpenPaths(guard(files.openPaths))
await guard(async () => {
  const startup = await platform.consumeStartupFiles()
  if (startup.length) files.openLoaded(startup)
})()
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
