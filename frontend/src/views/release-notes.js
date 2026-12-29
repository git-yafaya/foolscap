// 本模块提供“更新内容”模态对话框，用于升级后展示变更日志与更新前确认。
import { cleanVersion, getBuiltInRelease, tokenizeInlineCode } from '../core/changelog.js'
import { el } from '../ui/dom.js'
import { closeMenu } from '../ui/menu.js'
import { guard } from '../ui/toast.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const SAFE_LINK_RE = /^https?:\/\//i

/** 创建命名空间正确的 SVG 节点，避免使用 innerHTML 拼接标记。 */
function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  node.append(...children)
  return node
}

/** 创建 38×38 圆角稿纸图标，颜色随当前主题三色自适应。 */
function createEmblem() {
  const svg = svgEl(
    'svg',
    { viewBox: '0 0 64 64', class: 'release-emblem-svg', 'aria-hidden': 'true' },
    svgEl('rect', { x: '2', y: '2', width: '60', height: '60', rx: '14', class: 'emblem-tile' }),
    svgEl('path', { d: 'M15 22h34M15 32h34M15 42h34', class: 'emblem-grid' }),
    svgEl('path', { d: 'M15 22h22M15 32h14', class: 'emblem-text' }),
    svgEl('path', { d: 'M36 26.5v11', class: 'emblem-cursor' }),
  )
  return el('div', { className: 'release-emblem', aria: { hidden: 'true' } }, svg)
}

/** 创建版本过渡区使用的右箭头图标。 */
function createArrowIcon() {
  return svgEl(
    'svg',
    { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    svgEl('path', { d: 'M3 8h10M9.5 4.5 13 8l-3.5 3.5' }),
  )
}

/** 创建外部链接图标。 */
function createExternalLinkIcon() {
  return svgEl(
    'svg',
    { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    svgEl('path', { d: 'M6.5 3.5h-2A1.5 1.5 0 0 0 3 5v6.5A1.5 1.5 0 0 0 4.5 13H11a1.5 1.5 0 0 0 1.5-1.5v-2' }),
    svgEl('path', { d: 'M9 3h4v4M13 3 7.5 8.5' }),
  )
}

/** 将含行内反引号代码的文本安全追加为纯文本与 <code> 节点，绝不使用 innerHTML。 */
function appendFormattedText(target, text) {
  for (const token of tokenizeInlineCode(text)) {
    if (token.type === 'code') {
      target.append(el('code', { textContent: token.value }))
    } else {
      target.append(document.createTextNode(token.value))
    }
  }
}

/** 渲染单个更新分组（胶囊计数徽章 + 列表或双列卡片）。 */
function renderSection(section) {
  const kind = section.kind || 'feature'
  const items = Array.isArray(section.items) ? section.items : []
  const pill = el(
    'span',
    { className: 'release-pill' },
    el('span', { className: 'release-pill-dot', aria: { hidden: 'true' } }),
    el('span', { className: 'release-pill-label', textContent: section.label }),
    document.createTextNode(' '),
    el('span', { className: 'release-pill-count', textContent: String(items.length) }),
  )
  pill.setAttribute('data-kind', kind)

  const container = el('section', { className: 'release-section' }, el('div', { className: 'release-section-head' }, pill))
  container.setAttribute('data-kind', kind)

  if (section.layout === 'cards') {
    const grid = el('div', { className: 'release-grid' })
    for (const item of items) {
      const card = el('article', { className: 'release-card' })
      if (item.title) card.append(el('h3', { textContent: item.title }))
      if (item.body) {
        const body = el('p')
        appendFormattedText(body, item.body)
        card.append(body)
      }
      grid.append(card)
    }
    container.append(grid)
    return container
  }

  const list = el('ul', { className: 'release-list' })
  for (const item of items) {
    const li = el('li')
    if (item.title) {
      li.append(el('strong', { textContent: item.title }))
      if (item.body) li.append(document.createTextNode('：'))
    }
    if (item.body) appendFormattedText(li, item.body)
    list.append(li)
  }
  container.append(list)
  return container
}

/** 在不支持 dialog closedby 属性的环境中启用点击背景关闭回退。 */
function bindBackdropFallback(dialog) {
  if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) return
  const outside = (event) => {
    const rect = dialog.getBoundingClientRect()
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
  }
  let pressedOutside = false
  dialog.addEventListener('pointerdown', (event) => {
    pressedOutside = outside(event)
  })
  dialog.addEventListener('pointerup', (event) => {
    if (pressedOutside && outside(event)) dialog.close('')
  })
}

/** 计算按 Esc 或点遮罩关闭时的默认返回值。 */
function resolveDismissId(actions) {
  if (actions.some((action) => action.id === 'cancel')) return 'cancel'
  if (actions.some((action) => action.id === 'close')) return 'close'
  return 'cancel'
}

/** 打开“更新内容”模态对话框，返回用户点击的动作 id（或取消/关闭时的默认 id）。 */
export function openReleaseNotesDialog({
  release = getBuiltInRelease(),
  fromLabel = '更新前',
  toLabel = '当前版本',
  openLink = null,
  actions = [{ id: 'close', label: '关闭', kind: 'primary' }],
} = {}) {
  closeMenu()

  const safeActions = Array.isArray(actions) && actions.length
    ? actions
    : [{ id: 'close', label: '关闭', kind: 'primary' }]
  const dismissId = resolveDismissId(safeActions)

  if (document.querySelector('dialog.release-dialog')) return Promise.resolve(dismissId)

  const data = release ?? getBuiltInRelease()
  const version = cleanVersion(data.version || data.toVersion)
  const fromVersion = cleanVersion(data.fromVersion)
  const date = String(data.date ?? '').trim()
  const summary = Array.isArray(data.summary) ? data.summary.filter(Boolean) : []
  const sections = Array.isArray(data.sections) ? data.sections.filter((section) => section?.items?.length) : []
  const releaseUrl = String(data.releaseUrl ?? '').trim()

  const dialog = el('dialog', {
    className: 'release-dialog',
    aria: { labelledby: 'release-dialog-title' },
  })
  dialog.setAttribute('closedby', 'any')

  // 顶栏：左侧稿纸图标 + 右侧版本标题与发布日期
  const titleText = version ? `稿纸 ${version} 的更新内容` : '稿纸更新内容'
  const heading = el(
    'div',
    { className: 'release-heading' },
    el('h2', { id: 'release-dialog-title', textContent: titleText }),
  )
  if (date) heading.append(el('p', { className: 'release-date', textContent: `${date} 发布` }))
  const header = el('header', { className: 'release-header' }, createEmblem(), heading)

  // 可滚动正文：版本过渡卡片、摘要、分组胶囊与列表/卡片
  const body = el('div', { className: 'release-body', tabIndex: 0 })

  if (fromVersion && version && fromVersion !== version) {
    const fromCard = el(
      'div',
      { className: 'release-ver-card' },
      el('span', { className: 'release-ver-label', textContent: fromLabel }),
      el('strong', { className: 'release-ver-num', textContent: fromVersion }),
    )
    const toCard = el(
      'div',
      { className: 'release-ver-card is-target' },
      el('span', { className: 'release-ver-label', textContent: toLabel }),
      el('strong', { className: 'release-ver-num', textContent: version }),
    )
    const versions = el(
      'div',
      { className: 'release-versions', aria: { label: '版本变更' } },
      fromCard,
      el('span', { className: 'release-ver-arrow', aria: { hidden: 'true' } }, createArrowIcon()),
      toCard,
    )
    body.append(versions)
  }

  if (summary.length) {
    const summaryBox = el('div', { className: 'release-summary' })
    for (const paragraph of summary) {
      const p = el('p')
      appendFormattedText(p, paragraph)
      summaryBox.append(p)
    }
    body.append(summaryBox)
  }

  for (const section of sections) {
    body.append(renderSection(section))
  }

  // 固定底栏：左侧 GitHub 链接 + 右侧操作按钮
  const footer = el('footer', { className: 'release-footer' })
  if (typeof openLink === 'function' && SAFE_LINK_RE.test(releaseUrl)) {
    const linkButton = el(
      'button',
      {
        type: 'button',
        className: 'release-github-link',
        onclick: guard(() => openLink(releaseUrl)),
      },
      createExternalLinkIcon(),
      el('span', { textContent: '在 GitHub 上查看' }),
    )
    footer.append(linkButton)
  }

  const primaryIndex = safeActions.findIndex((action) => action.kind === 'primary')
  const focusIndex = primaryIndex !== -1 ? primaryIndex : safeActions.length - 1
  const actionButtons = safeActions.map(({ id, label, kind = '' }, index) =>
    el('button', {
      type: 'button',
      className: kind === 'primary' ? 'button primary' : 'button',
      textContent: label,
      autofocus: index === focusIndex,
      onclick: () => dialog.close(id),
    }),
  )
  footer.append(el('div', { className: 'release-actions' }, ...actionButtons))

  dialog.append(header, body, footer)
  bindBackdropFallback(dialog)

  return new Promise((resolve) => {
    let settled = false
    dialog.addEventListener('close', () => {
      if (settled) return
      settled = true
      const outcome = dialog.returnValue
      dialog.returnValue = ''
      dialog.remove()
      resolve(outcome || dismissId)
    })
    document.body.append(dialog)
    dialog.showModal()
  })
}
