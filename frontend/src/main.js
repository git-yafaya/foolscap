// 本模块是入口，只负责创建各模块并接在一起，不写具体功能。
import { createCommands } from './app/commands.js'
import { createDrafts } from './app/drafts.js'
import { createFiles } from './app/files.js'
import { loadPreferences } from './app/preferences.js'
import { createWorkspace } from './core/workspace.js'
import { createEditor } from './editor/editor.js'
import * as platform from './platform.js'
import { confirmDialog } from './ui/dialog.js'
import { byId } from './ui/dom.js'
import { guard, reportError, toast } from './ui/toast.js'
import { createContent } from './views/content.js'
import { createMainMenu } from './views/main-menu.js'
import { bindShortcuts, shortcutText } from './views/shortcuts.js'
import { createStatusbar } from './views/statusbar.js'
import { createTabs } from './views/tabs.js'
import { applyAppearance, bindFileDrop, bindWindowControls, protectOnExit, renderIcons } from './views/window.js'

const copy = guard(async (text) => {
  await platform.copyText(text)
  return true
})

// 数据与流程
const workspace = createWorkspace()
const preferences = await loadPreferences({ platform, onError: reportError })
const files = createFiles({ workspace, platform, confirm: confirmDialog, notify: toast })
const drafts = createDrafts({ workspace, platform, notify: toast })

// 界面
const closeDocument = guard(files.close)
createTabs({ workspace, onClose: closeDocument })
const statusbar = createStatusbar({ workspace, onReopen: guard(files.reopen) })
const editor = createEditor(byId('editor'), { workspace, copy, onCursor: statusbar.showCursor, onError: reportError })
const commands = createCommands({ workspace, files, preferences, openSearch: editor.openSearch })
for (const command of Object.values(commands)) command.run = guard(command.run)
createContent({
  workspace,
  editor,
  copy,
  openLink: platform.openLink,
  readLocalImage: platform.readLocalImage,
  shortcut: shortcutText(commands.reading),
})
createMainMenu({ commands, preferences })
byId('new').onclick = commands.new.run
byId('open').onclick = commands.open.run

// 窗口
renderIcons()
bindShortcuts(commands)
bindWindowControls(platform.windowControls)
bindFileDrop({
  platform,
  onDropFiles: guard(files.openDropped),
  onDropPaths: guard(files.openPaths),
})
protectOnExit({ drafts, platform, confirm: confirmDialog })
preferences.subscribe(applyAppearance)
preferences.subscribe(editor.setPreferences)

await drafts.restore()
platform.onOpenPaths(guard(files.openPaths))
await guard(async () => {
  const startup = await platform.consumeStartupFiles()
  if (startup.length) files.openLoaded(startup)
})()
