// 本模块集中定义所有命令，菜单、快捷键与快捷键设置框都从这里取，新增功能先在这里登记。
import { canRead } from '../core/document.js'

/**
 * 每个命令：run 执行；label 菜单文字；keys 默认快捷键（无 ctrl+ 前缀时默认带 Ctrl）；
 * checked、disabled 返回当前状态，可省略。
 */
export function createCommands({
  workspace,
  files,
  preferences,
  openSearch,
  openGoToLine,
  openShortcuts,
  selectNextOccurrence,
  printPage,
  alwaysOnTop,
  redPen,
}) {
  /** 查找与行号跳转在原文里进行，阅读时先切回编辑。 */
  const search = (withReplace) => {
    workspace.update(workspace.active, { reading: false })
    openSearch(withReplace)
  }

  return {
    new: { label: '新建', keys: ['n', 't'], run: () => (files.newDocument ? files.newDocument() : workspace.addBlank()) },
    open: { label: '打开…', keys: ['o'], run: () => files.openFromDialog() },
    reopenClosed: {
      label: '恢复关闭的标签页',
      keys: ['shift+t'],
      disabled: () => !files.canReopenClosed?.(),
      run: () => files.reopenClosed?.(),
    },
    save: { label: '保存', keys: ['s'], run: () => files.save(workspace.active) },
    saveAs: { label: '另存为…', keys: ['shift+s'], run: () => files.save(workspace.active, { saveAs: true }) },
    print: { label: '打印…', keys: ['p'], run: () => printPage?.() },
    close: { label: '关闭标签页', keys: ['w'], run: () => files.close(workspace.active) },
    nextTab: { label: '下一个标签页', keys: ['tab'], run: () => workspace.cycle(1) },
    previousTab: { label: '上一个标签页', keys: ['shift+tab'], run: () => workspace.cycle(-1) },
    find: { label: '查找', keys: ['f'], run: () => search(false) },
    replace: { label: '替换', keys: ['h'], run: () => search(true) },
    goToLine: {
      label: '跳转到行…',
      keys: ['g'],
      run: () => {
        workspace.update(workspace.active, { reading: false })
        openGoToLine?.()
      },
    },
    selectNextOccurrence: {
      label: '选中下一个相同词',
      keys: ['d'],
      run: () => selectNextOccurrence?.(),
    },
    redPenMark: {
      label: '红笔划线',
      keys: ['r'],
      run: () => redPen?.mark?.(),
    },
    redPenNote: {
      label: '红笔更改 / 备注…',
      keys: ['shift+r'],
      run: () => redPen?.note?.(),
    },
    redPenList: {
      label: '红笔标注列表…',
      run: () => redPen?.list?.(),
    },
    reading: {
      label: '阅读模式',
      keys: ['e'],
      checked: () => Boolean(workspace.active?.reading),
      disabled: () => !canRead(workspace.active),
      run: () => workspace.update(workspace.active, { reading: !workspace.active.reading }),
    },
    wrap: { label: '自动换行', checked: () => preferences.get('wrap'), run: () => preferences.toggle('wrap') },
    lineNumbers: { label: '显示行号', checked: () => preferences.get('lineNumbers'), run: () => preferences.toggle('lineNumbers') },
    autoPair: { label: '自动补全括号', checked: () => preferences.get('autoPair'), run: () => preferences.toggle('autoPair') },
    restoreSession: { label: '恢复上次会话', checked: () => preferences.get('restoreSession'), run: () => preferences.toggle('restoreSession') },
    alwaysOnTop: {
      label: '窗口置顶',
      checked: () => Boolean(alwaysOnTop?.isPinned?.()),
      disabled: () => alwaysOnTop?.enabled === false || !alwaysOnTop?.toggle,
      run: () => alwaysOnTop?.toggle?.(),
    },
    zoomIn: { label: '增大字号', keys: ['=', '+', 'shift++'], run: () => preferences.zoom(1) },
    zoomOut: { label: '减小字号', keys: ['-'], run: () => preferences.zoom(-1) },
    zoomReset: { label: '恢复默认字号', keys: ['0'], run: () => preferences.zoom(0) },
    shortcuts: { label: '快捷键…', run: () => openShortcuts?.() },
  }
}
