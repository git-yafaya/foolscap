// 本模块集中定义所有命令，菜单和快捷键都从这里取，新增功能先在这里登记。
import { canRead } from '../core/document.js'

/**
 * 每个命令：run 执行；label 菜单文字；keys 快捷键（默认带 Ctrl）；
 * checked、disabled 返回当前状态，可省略。
 */
export function createCommands({ workspace, files, preferences, openSearch, openGoToLine, printPage, alwaysOnTop }) {
  /** 查找与行号跳转在原文里进行，阅读时先切回编辑。 */
  const search = (withReplace) => {
    workspace.update(workspace.active, { reading: false })
    openSearch(withReplace)
  }

  return {
    new: { label: '新建', keys: ['n', 't'], run: () => workspace.addBlank() },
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
    alwaysOnTop: {
      label: '窗口置顶',
      checked: () => Boolean(alwaysOnTop?.isPinned?.()),
      disabled: () => alwaysOnTop?.enabled === false || !alwaysOnTop?.toggle,
      run: () => alwaysOnTop?.toggle?.(),
    },
    zoomIn: { label: '增大字号', keys: ['=', '+', 'shift++'], run: () => preferences.zoom(1) },
    zoomOut: { label: '减小字号', keys: ['-'], run: () => preferences.zoom(-1) },
    zoomReset: { label: '恢复默认字号', keys: ['0'], run: () => preferences.zoom(0) },
  }
}
