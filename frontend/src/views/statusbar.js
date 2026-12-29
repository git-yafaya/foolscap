// 本模块负责状态栏：显示光标、语言、编码和换行符，并提供对应的切换菜单。
import { isDirty } from '../core/document.js'
import { ENCODINGS, LINE_ENDINGS, labelOf } from '../core/encoding.js'
import { languages } from '../core/languages.js'
import { byId } from '../ui/dom.js'
import { openMenu } from '../ui/menu.js'

const PLAIN_TEXT = '纯文本'

/** onReopen(doc, encoding) 用另一种编码重新读取文件；onGoToLine() 弹出跳转到行对话框。 */
export function createStatusbar({ workspace, onReopen, onGoToLine }) {
  let currentLine = 1

  function setButton(id, label, value) {
    byId(id).textContent = value
    byId(id).setAttribute('aria-label', `${label}：${value}`)
  }

  function render(doc) {
    if (doc !== workspace.active) return
    byId('position').hidden = doc.reading
    setButton('language', '语言', doc.language ?? PLAIN_TEXT)
    setButton('encoding', '编码', labelOf(ENCODINGS, doc.encoding))
    setButton('eol', '换行符', labelOf(LINE_ENDINGS, doc.eol))
  }

  workspace.on('activate', render)
  workspace.on('change', render)

  byId('position').onclick = () => onGoToLine?.()

  byId('language').onclick = ({ currentTarget }) => {
    const doc = workspace.active
    const item = (label, language) => ({
      label,
      checked: doc.language === language,
      run: () => workspace.update(doc, { language, languagePinned: true }),
    })
    openMenu(currentTarget, [item(PLAIN_TEXT, null), ...languages.map(({ name }) => item(name, name))], { filter: '搜索语言' })
  }

  byId('encoding').onclick = ({ currentTarget }) => {
    const doc = workspace.active
    const items = []
    if (!doc.lossy) {
      items.push({ heading: '保存时使用' })
      for (const { id, label } of ENCODINGS) {
        items.push({ label, checked: doc.encoding === id, run: () => workspace.update(doc, { encoding: id }) })
      }
    }
    if (doc.bytes && !isDirty(doc)) {
      items.push({ heading: '显示乱码时，重新读取为' })
      for (const { id, label } of ENCODINGS) {
        items.push({ label, checked: false, disabled: doc.encoding === id, run: () => onReopen(doc, id) })
      }
    }
    openMenu(currentTarget, items)
  }

  byId('eol').onclick = ({ currentTarget }) => {
    const doc = workspace.active
    openMenu(currentTarget, LINE_ENDINGS.map(({ id, label, hint }) => (
      { label, hint, checked: doc.eol === id, disabled: doc.lossy, run: () => workspace.update(doc, { eol: id }) }
    )))
  }

  return {
    getCurrentLine: () => currentLine,
    showCursor({ line, column, selected, total }) {
      currentLine = line
      const position = byId('position')
      position.textContent = `第 ${line} 行，第 ${column} 列`
      position.setAttribute('aria-label', `第 ${line} 行，第 ${column} 列，点击跳转到行`)
      byId('count').textContent = selected ? `已选 ${selected} 个字符` : `${total} 个字符`
    },
  }
}
