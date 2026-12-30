// 本模块提供“关于稿纸”模态对话框，汇总版本信息、项目链接与更新控制项。
import { CURRENT_VERSION, cleanVersion } from '../core/changelog.js'
import { el } from '../ui/dom.js'
import { closeMenu } from '../ui/menu.js'
import { guard } from '../ui/toast.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const REPO_URL = 'https://github.com/git-yafaya/foolscap'
const ISSUES_URL = 'https://github.com/git-yafaya/foolscap/issues'

const INFO_ROWS = [
  { label: '作者', value: 'git-yafaya' },
  { label: '运行平台', value: 'Windows 10 / 11（64 位）' },
  { label: '数据目录', value: '%AppData%\\Foolscap', code: true },
  { label: '开源许可', value: 'GPL-3.0 License' },
]

/** 创建命名空间正确的 SVG 节点，避免使用 innerHTML 拼接标记。 */
function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  node.append(...children)
  return node
}

/** 创建 46×46 折角稿纸图标，颜色随当前主题三色自适应。 */
function createEmblem() {
  const svg = svgEl(
    'svg',
    { viewBox: '0 0 64 64', class: 'about-emblem-svg', 'aria-hidden': 'true' },
    svgEl('path', {
      d: 'M17 5h25l13 13v33a8 8 0 0 1-8 8H17a8 8 0 0 1-8-8V13a8 8 0 0 1 8-8Z',
      class: 'emblem-paper',
    }),
    svgEl('path', {
      d: 'M42 5l13 13-.75.31H45a3.31 3.31 0 0 1-3.31-3.31V5.75Z',
      class: 'emblem-flap',
    }),
    svgEl('path', {
      d: 'M17 5.75h24.69l12.56 12.56V51A7.25 7.25 0 0 1 47 58.25H17A7.25 7.25 0 0 1 9.75 51V13A7.25 7.25 0 0 1 17 5.75ZM41.69 5.75V15A3.31 3.31 0 0 0 45 18.31h9.25',
      class: 'emblem-border',
    }),
    svgEl('line', { x1: '18.6', y1: '22.3', x2: '20.9', y2: '22.3', class: 'emblem-lead' }),
    svgEl('line', { x1: '29.6', y1: '22.3', x2: '37.7', y2: '22.3', class: 'emblem-title' }),
    svgEl('line', { x1: '18.4', y1: '34', x2: '45.1', y2: '34', class: 'emblem-text' }),
    svgEl('line', { x1: '18.4', y1: '45.5', x2: '30.3', y2: '45.5', class: 'emblem-text' }),
    svgEl('line', { x1: '39', y1: '42.3', x2: '39', y2: '48.7', class: 'emblem-cursor' }),
  )
  return el('div', { className: 'about-emblem', aria: { hidden: 'true' } }, svg)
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

/** 创建外部链接按钮，统一用 guard 包装以防打开失败被静默吞掉。 */
function createLinkButton(label, url, openLink) {
  return el(
    'button',
    {
      type: 'button',
      className: 'about-link',
      onclick: guard(() => openLink(url)),
    },
    createExternalLinkIcon(),
    el('span', { textContent: label }),
  )
}

/** 打开“关于稿纸”模态对话框；关闭时返回触发的动作 id（'close' / 'release-notes' / 'check-update'）。 */
export function openAboutDialog({
  version = CURRENT_VERSION,
  preferences = null,
  canUpdate = false,
  openLink = null,
  onShowReleaseNotes = null,
  onCheckUpdate = null,
} = {}) {
  closeMenu()
  if (document.querySelector('dialog.about-dialog')) return Promise.resolve('close')

  const displayVersion = cleanVersion(version) || CURRENT_VERSION

  const dialog = el('dialog', {
    className: 'about-dialog',
    aria: { labelledby: 'about-dialog-title' },
  })
  dialog.setAttribute('closedby', 'any')

  // 品牌顶栏：稿纸图标 + 中英文名称 + 版本徽章 + 简介
  const titleRow = el(
    'div',
    { className: 'about-title-row' },
    el('h2', { id: 'about-dialog-title', textContent: '稿纸' }),
    el('span', { className: 'about-brand-en', textContent: 'Foolscap' }),
    el('span', { className: 'about-version', textContent: `v${displayVersion}` }),
  )
  const brand = el(
    'div',
    { className: 'about-brand' },
    titleRow,
    el('p', { className: 'about-desc', textContent: '面向 Windows 的简洁文本编辑器' }),
  )
  const header = el('header', { className: 'about-header' }, createEmblem(), brand)

  // 正文区：信息卡片 + 版本与更新卡片
  const body = el('div', { className: 'about-body' })

  const infoList = el('dl', { className: 'about-info' })
  for (const row of INFO_ROWS) {
    const valueNode = row.code
      ? el('dd', {}, el('code', { textContent: row.value }))
      : el('dd', { textContent: row.value })
    infoList.append(el('div', { className: 'about-info-row' }, el('dt', { textContent: row.label }), valueNode))
  }
  const infoCard = el('section', { className: 'about-card', aria: { label: '应用信息' } }, infoList)
  if (typeof openLink === 'function') {
    infoCard.append(
      el(
        'div',
        { className: 'about-links' },
        createLinkButton('GitHub 仓库', REPO_URL, openLink),
        createLinkButton('问题反馈', ISSUES_URL, openLink),
      ),
    )
  }
  body.append(infoCard)

  // 版本与更新区：整合自动检查更新开关、更新内容与手动检查更新
  const showAutoToggle = Boolean(canUpdate && preferences)
  const showReleaseNotes = typeof onShowReleaseNotes === 'function'
  const showCheckUpdate = Boolean(canUpdate && typeof onCheckUpdate === 'function')

  if (showAutoToggle || showReleaseNotes || showCheckUpdate) {
    const updateCard = el(
      'section',
      { className: 'about-card about-updates', aria: { labelledby: 'about-updates-title' } },
      el('h3', { id: 'about-updates-title', className: 'about-section-title', textContent: '版本与更新' }),
    )

    if (showAutoToggle) {
      const readAutoUpdate = () => Boolean(preferences.get?.('autoCheckUpdates'))
      const switchButton = el(
        'button',
        {
          type: 'button',
          className: 'about-switch',
          role: 'switch',
          aria: {
            checked: String(readAutoUpdate()),
            labelledby: 'about-auto-update-label',
          },
          onclick: () => {
            preferences.toggle?.('autoCheckUpdates')
            switchButton.setAttribute('aria-checked', String(readAutoUpdate()))
          },
        },
        el('span', { className: 'about-switch-thumb', aria: { hidden: 'true' } }),
      )
      updateCard.append(
        el(
          'div',
          { className: 'about-toggle-row' },
          el('span', { id: 'about-auto-update-label', className: 'about-toggle-label', textContent: '自动检查更新' }),
          switchButton,
        ),
      )
    }

    if (showReleaseNotes || showCheckUpdate) {
      const actionsRow = el('div', { className: 'about-update-actions' })
      if (showReleaseNotes) {
        actionsRow.append(
          el('button', {
            type: 'button',
            className: 'button about-action-btn',
            textContent: '更新内容…',
            onclick: () => dialog.close('release-notes'),
          }),
        )
      }
      if (showCheckUpdate) {
        actionsRow.append(
          el('button', {
            type: 'button',
            className: 'button about-action-btn',
            textContent: '检查更新',
            onclick: () => dialog.close('check-update'),
          }),
        )
      }
      updateCard.append(actionsRow)
    }

    body.append(updateCard)
  }

  // 底栏：版权信息 + 关闭按钮
  const closeButton = el('button', {
    type: 'button',
    className: 'button primary',
    textContent: '关闭',
    autofocus: true,
    onclick: () => dialog.close('close'),
  })
  const footer = el(
    'footer',
    { className: 'about-footer' },
    el('span', { className: 'about-copyright', textContent: 'Copyright © 2026 git-yafaya' }),
    closeButton,
  )

  dialog.append(header, body, footer)
  bindBackdropFallback(dialog)

  return new Promise((resolve) => {
    let settled = false
    dialog.addEventListener('close', () => {
      if (settled) return
      settled = true
      const outcome = dialog.returnValue || 'close'
      dialog.returnValue = ''
      dialog.remove()
      resolve(outcome)
      // 先彻底关闭关于框再触发后续弹窗或提示条，避免双层模态遮罩叠加并防止遮挡底部 toast。
      if (outcome === 'release-notes' && showReleaseNotes) {
        void guard(onShowReleaseNotes)()
      } else if (outcome === 'check-update' && showCheckUpdate) {
        void guard(onCheckUpdate)()
      }
    })
    document.body.append(dialog)
    dialog.showModal()
  })
}
