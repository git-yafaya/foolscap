// 本模块提供“自定义字体”模态对话框，支持中英文双槽分设、开源字体按需下载、本机搜索与本地导入实时预览。
import {
  DEFAULT_CJK_SLOT,
  DEFAULT_FONT_PREF,
  DEFAULT_LATIN_SLOT,
  FOLLOW_LATIN_SLOT,
  LATIN_UNICODE_RANGE,
  MANAGED_FONTS,
  buildFontStack,
  cloneFontPreference,
  fontDisplayLabel,
  fontSlotLabel,
  importedFontCssFamily,
  isDefaultFontPref,
  isSameFontPref,
  quoteFontFamily,
  sanitizeFontPreference,
} from '../core/fonts.js'
import { el } from '../ui/dom.js'
import { closeMenu } from '../ui/menu.js'
import { guard } from '../ui/toast.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const SAMPLE_TEXT = '稿纸 Foolscap 0123 Aa'
const MIXED_PREVIEW_TEXT = '春江潮水连海平 · const count = 42; // 稿纸 Foolscap'
const LATIN_STYLE_ID = 'foolscap-latin-font'
const LATIN_SYS_ALIAS = '__FoolscapLatinSys'

const TABS = [
  { id: 'cjk', label: '中文字体', tabId: 'font-tab-cjk' },
  { id: 'latin', label: '英文字体', tabId: 'font-tab-latin' },
]

const CJK_MANAGED = MANAGED_FONTS.filter((font) => font.category === 'cjk')
const LATIN_MANAGED = MANAGED_FONTS.filter((font) => font.category === 'mono')

/** 创建命名空间正确的 SVG 节点，避免使用 innerHTML 拼接标记。 */
function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  node.append(...children)
  return node
}

/** 创建上传/导入图标。 */
function createImportIcon() {
  return svgEl(
    'svg',
    { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    svgEl('path', { d: 'M8 10.5V3.5M5.25 6.25 8 3.5l2.75 2.75' }),
    svgEl('path', { d: 'M3 10.5v1.75A1.25 1.25 0 0 0 4.25 13.5h7.5A1.25 1.25 0 0 0 13 12.25V10.5' }),
  )
}

/** 创建搜索图标。 */
function createSearchIcon() {
  return svgEl(
    'svg',
    { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    svgEl('circle', { cx: '7', cy: '7', r: '4.25' }),
    svgEl('path', { d: 'm10.2 10.2 3.05 3.05' }),
  )
}

/** 创建勾选图标。 */
function createCheckIcon() {
  return svgEl(
    'svg',
    { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    svgEl('path', { d: 'm3.5 8.5 3 3 6-7' }),
  )
}

/** 创建删除小叉图标。 */
function createCloseIcon() {
  return svgEl(
    'svg',
    { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    svgEl('path', { d: 'm4.5 4.5 7 7M11.5 4.5l-7 7' }),
  )
}

/** 构造单个预览行使用的安全 font-family 字符串。 */
function sampleFontFamily(family) {
  const quoted = quoteFontFamily(family)
  return quoted ? `${quoted}, var(--font-ui)` : 'var(--font-ui)'
}

/** 为无外部预览回调时的兜底预览管理本机英文字体 unicode-range 规则。 */
function syncFallbackLatinStyle(pref) {
  const head = document.head
  const existing = document.getElementById?.(LATIN_STYLE_ID)
  const needsSys =
    pref.latin.source === 'system' ||
    (pref.latin.source === 'builtin' && pref.cjk.source !== 'builtin')
  if (!needsSys || !head) {
    existing?.remove?.()
    return ''
  }

  const rawFamily = pref.latin.source === 'system' ? pref.latin.family : 'Cascadia Mono'
  const escaped = rawFamily.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const styleNode = existing ?? el('style', { id: LATIN_STYLE_ID })
  styleNode.textContent = `@font-face { font-family: '${LATIN_SYS_ALIAS}'; src: local("${escaped}"), local("${escaped} Regular"); unicode-range: ${LATIN_UNICODE_RANGE}; }`
  if (!existing) head.append(styleNode)

  const check = document.fonts?.check
  if (typeof check === 'function') {
    try {
      return check.call(document.fonts, `15px '${LATIN_SYS_ALIAS}'`, 'A') ? LATIN_SYS_ALIAS : ''
    } catch {
      return ''
    }
  }
  return ''
}

/** 将候选字体搭配实时应用到编辑区与预览横幅；优先委托外部 onPreview（支持托管/导入字体隔离）。 */
function applyLivePreview(fontPref, { onPreview, fonts }) {
  const clean = sanitizeFontPreference(fontPref)
  if (typeof onPreview === 'function') {
    onPreview(clean)
    return
  }
  if (typeof fonts?.previewFont === 'function') {
    fonts.previewFont(clean)
    return
  }
  const isolatedLatinFamily = syncFallbackLatinStyle(clean)
  document.documentElement?.style?.setProperty?.('--font-text', buildFontStack(clean, { isolatedLatinFamily }))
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
    if (pressedOutside && outside(event)) dialog.close('cancel')
  })
}

/** 读取当前已导入的本地字体清单，兼容同步或异步数据源。 */
async function readImportedFonts(fonts) {
  if (typeof fonts?.getImportedFonts === 'function') {
    const list = await fonts.getImportedFonts()
    return Array.isArray(list) ? list : []
  }
  if (typeof fonts?.getState === 'function') {
    const state = await fonts.getState()
    return Array.isArray(state?.imported) ? state.imported : []
  }
  return []
}

/** 规范化导入字体元数据条目。 */
function normalizeImportedItem(item) {
  if (!item || typeof item !== 'object') return null
  const id = String(item.id ?? '').trim()
  const family = String(item.family ?? '').trim()
  if (!id || !family) return null
  const label = String(item.label ?? '').trim() || family
  return { id, label, family }
}

/** 判断某精选/预设条目在当前槽位是否处于选中态。 */
function isPresetSelected(slot, preset) {
  if (preset.source === 'builtin') return slot.source === 'builtin'
  if (preset.source === 'follow') return slot.source === 'follow'
  return slot.source === 'managed' && slot.id === preset.id
}

/** 打开“自定义字体”模态对话框；支持中英文独立搭配与实时预览，取消或按 Esc 时完整回滚两槽。 */
export function openFontDialog({ preferences, fonts, onPreview } = {}) {
  closeMenu()
  if (document.querySelector('dialog.font-dialog')) return Promise.resolve('cancel')

  let saved = cloneFontPreference(preferences?.get?.('font'))
  let draft = cloneFontPreference(saved)
  let activeTab = 'cjk'
  let importedList = []
  let systemFonts = []
  let systemStatus = 'loading'
  let disposed = false
  let importing = false
  let busyManagedId = ''

  const dialog = el('dialog', {
    className: 'font-dialog',
    aria: { labelledby: 'font-dialog-title' },
  })
  dialog.setAttribute('closedby', 'any')

  // 顶栏
  const header = el(
    'header',
    { className: 'font-header' },
    el('h2', { id: 'font-dialog-title', textContent: '自定义字体' }),
    el('p', { className: 'font-subtitle', textContent: '分别搭配中文与英文字体，支持精选开源字体、本机字体与本地导入。' }),
  )

  // 中英文双槽切换标签栏
  const tabEntries = new Map()
  const tablist = el('div', {
    className: 'font-tabs',
    role: 'tablist',
    aria: { label: '字体槽位' },
  })

  for (const tab of TABS) {
    const valueBadge = el('span', { className: 'font-tab-value' })
    const button = el(
      'button',
      {
        id: tab.tabId,
        type: 'button',
        className: 'font-tab',
        role: 'tab',
        tabIndex: tab.id === activeTab ? 0 : -1,
        aria: { selected: String(tab.id === activeTab) },
        onclick: () => switchTab(tab.id),
      },
      el('span', { className: 'font-tab-label', textContent: tab.label }),
      valueBadge,
    )
    button.setAttribute('data-slot', tab.id)
    tabEntries.set(tab.id, { button, valueBadge, tabId: tab.tabId })
    tablist.append(button)
  }

  tablist.onkeydown = (event) => {
    const order = TABS.map((t) => t.id)
    const index = order.indexOf(activeTab)
    let next = -1
    if (event.key === 'ArrowRight') next = (index + 1) % order.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + order.length) % order.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = order.length - 1
    else return
    event.preventDefault()
    const targetId = order[next]
    switchTab(targetId)
    tabEntries.get(targetId)?.button.focus()
  }

  // 中英混排实时预览横幅（直接继承根元素 --font-text，与下方编辑区渲染完全同步）
  const previewPairBadge = el('span', { className: 'font-preview-pair' })
  const previewBanner = el(
    'div',
    { className: 'font-preview-banner', aria: { label: '中英混排预览' } },
    el(
      'div',
      { className: 'font-preview-head' },
      el('span', { className: 'font-preview-caption', textContent: '混排预览' }),
      previewPairBadge,
    ),
    el('p', { className: 'font-preview-sample', textContent: MIXED_PREVIEW_TEXT }),
  )

  // 精选与预设快捷区（随当前标签页切换中文/英文精选）
  const presetsContainer = el('div', { className: 'font-presets' })
  const presetsSection = el(
    'section',
    { className: 'font-section', aria: { labelledby: 'font-presets-heading' } },
    el('div', { className: 'font-section-head' }, el('h3', { id: 'font-presets-heading', textContent: '精选与预设' })),
    presetsContainer,
  )

  // 已导入本地字体区
  const importButton = el(
    'button',
    {
      type: 'button',
      className: 'button font-import-btn',
    },
    createImportIcon(),
    el('span', { textContent: '导入字体文件…' }),
  )
  const importedContainer = el('div', { className: 'font-imported-list' })
  const importedSection = el(
    'section',
    { className: 'font-section', aria: { labelledby: 'font-imported-heading' } },
    el(
      'div',
      { className: 'font-section-head' },
      el('h3', { id: 'font-imported-heading', textContent: '本地导入字体' }),
      importButton,
    ),
    importedContainer,
  )

  // 本机已安装字体搜索与列表区
  const countBadge = el('span', { className: 'font-count', aria: { live: 'polite' } })
  const searchInput = el('input', {
    type: 'search',
    className: 'font-search-input',
    placeholder: '搜索本机已安装字体…',
    spellcheck: false,
    autocomplete: 'off',
    autofocus: true,
    aria: { label: '搜索本机已安装字体' },
  })
  const searchBox = el(
    'div',
    { className: 'font-search-box' },
    el('span', { className: 'font-search-icon', aria: { hidden: 'true' } }, createSearchIcon()),
    searchInput,
  )
  const listbox = el('div', {
    className: 'font-listbox',
    role: 'listbox',
    aria: { label: '本机已安装字体' },
  })
  const systemSection = el(
    'section',
    { className: 'font-section font-system-section', aria: { labelledby: 'font-system-heading' } },
    el(
      'div',
      { className: 'font-section-head' },
      el('h3', { id: 'font-system-heading', textContent: '本机已安装字体' }),
      countBadge,
    ),
    searchBox,
    listbox,
  )

  const panel = el(
    'div',
    {
      className: 'font-panel',
      role: 'tabpanel',
      aria: { labelledby: 'font-tab-cjk' },
    },
    presetsSection,
    importedSection,
    systemSection,
  )

  const body = el('div', { className: 'font-body' }, tablist, previewBanner, panel)

  // 底栏：当前搭配读数 + 恢复默认 + 取消/应用
  const currentName = el('strong', { className: 'font-current-name' })
  const resetButton = el('button', {
    type: 'button',
    className: 'font-reset-btn',
    textContent: '恢复默认',
    onclick: () => {
      draft = cloneFontPreference(DEFAULT_FONT_PREF)
      syncAll()
      applyLivePreview(draft, { onPreview, fonts })
    },
  })
  const currentReadout = el(
    'div',
    { className: 'font-current' },
    el('span', { className: 'font-current-label', textContent: '当前搭配：' }),
    currentName,
    resetButton,
  )
  const cancelButton = el('button', {
    type: 'button',
    className: 'button',
    textContent: '取消',
    onclick: () => dialog.close('cancel'),
  })
  const applyButton = el('button', {
    type: 'button',
    className: 'button primary',
    textContent: '应用',
    onclick: () => dialog.close('apply'),
  })
  const footer = el(
    'footer',
    { className: 'font-footer' },
    currentReadout,
    el('div', { className: 'font-actions' }, cancelButton, applyButton),
  )

  dialog.append(header, body, footer)
  bindBackdropFallback(dialog)

  const optionButtons = new Map()

  const activeSlot = () => draft[activeTab]

  function setSlotDraft(slotKey, nextSlot) {
    draft = sanitizeFontPreference({ ...draft, [slotKey]: nextSlot })
    syncAll()
    applyLivePreview(draft, { onPreview, fonts })
  }

  function syncTabs() {
    for (const tab of TABS) {
      const entry = tabEntries.get(tab.id)
      const selected = tab.id === activeTab
      entry.button.setAttribute('aria-selected', String(selected))
      entry.button.tabIndex = selected ? 0 : -1
      entry.valueBadge.textContent = fontSlotLabel(draft[tab.id], tab.id)
    }
    panel.setAttribute('aria-labelledby', tabEntries.get(activeTab).tabId)
  }

  function syncReadout() {
    const summary = fontDisplayLabel(draft)
    currentName.textContent = summary
    previewPairBadge.textContent = summary
    resetButton.hidden = isDefaultFontPref(draft)
  }

  function syncSelectionMarks() {
    const slot = activeSlot()
    for (const [family, entry] of optionButtons) {
      const selected = slot.source === 'system' && slot.family === family
      entry.button.setAttribute('aria-selected', String(selected))
      entry.check.replaceChildren(...(selected ? [createCheckIcon()] : []))
    }
    for (const chip of importedContainer.querySelectorAll('button.font-imported-select')) {
      const selected = slot.source === 'imported' && chip.getAttribute('data-font-id') === slot.id
      chip.setAttribute('aria-pressed', String(selected))
    }
  }

  function renderPresets() {
    const slot = activeSlot()
    const presets =
      activeTab === 'cjk'
        ? [
            { source: 'builtin', id: DEFAULT_CJK_SLOT.id, label: '默认中文（微软雅黑）' },
            ...CJK_MANAGED.map((font) => ({ source: 'managed', ...font })),
          ]
        : [
            { source: 'builtin', id: DEFAULT_LATIN_SLOT.id, label: '默认等宽（Cascadia Mono）' },
            { source: 'follow', id: FOLLOW_LATIN_SLOT.id, label: '跟随中文字体' },
            ...LATIN_MANAGED.map((font) => ({ source: 'managed', ...font })),
          ]

    const buttons = presets.map((preset) => {
      const selected = isPresetSelected(slot, preset)
      const isManaged = preset.source === 'managed'
      const downloaded = !isManaged || Boolean(fonts?.isDownloaded?.(preset.id))
      const isBusy = isManaged && busyManagedId === preset.id
      const children = [el('span', { className: 'font-preset-label', textContent: preset.label })]
      if (isManaged && !downloaded) {
        children.push(el('span', { className: 'font-preset-hint', textContent: isBusy ? '下载中…' : '需下载' }))
      }

      const button = el(
        'button',
        {
          type: 'button',
          className: 'font-preset-chip',
          disabled: Boolean(busyManagedId),
          aria: { pressed: String(selected) },
          onclick: guard(async () => {
            if (preset.source === 'builtin') {
              setSlotDraft(activeTab, activeTab === 'cjk' ? DEFAULT_CJK_SLOT : DEFAULT_LATIN_SLOT)
              return
            }
            if (preset.source === 'follow') {
              setSlotDraft('latin', FOLLOW_LATIN_SLOT)
              return
            }
            if (busyManagedId) return
            const targetTab = activeTab
            busyManagedId = preset.id
            renderPresets()
            try {
              let result = true
              if (typeof fonts?.ensureManagedFont === 'function') {
                result = await fonts.ensureManagedFont(preset.id)
              }
              if (disposed || !result) return
              setSlotDraft(targetTab, {
                source: 'managed',
                id: preset.id,
                family: result?.family || preset.family,
                label: preset.label,
              })
            } finally {
              busyManagedId = ''
              if (!disposed) renderPresets()
            }
          }),
        },
        ...children,
      )
      button.setAttribute('data-preset-id', preset.id)
      return button
    })
    presetsContainer.replaceChildren(...buttons)
  }

  function renderImported() {
    if (!importedList.length) {
      importedContainer.replaceChildren(
        el('p', {
          className: 'font-imported-empty',
          textContent: '支持 .ttf、.otf、.woff2，导入后保存在本地数据目录，可自由分配给中文或英文槽位。',
        }),
      )
      return
    }

    const slot = activeSlot()
    const chips = importedList.map((item) => {
      const selected = slot.source === 'imported' && slot.id === item.id
      const selectBtn = el(
        'button',
        {
          type: 'button',
          className: 'font-imported-select',
          aria: { pressed: String(selected) },
          onclick: guard(async () => {
            const targetTab = activeTab
            if (typeof fonts?.ensureImportedFontLoaded === 'function') {
              await fonts.ensureImportedFontLoaded(item.id)
            }
            if (disposed) return
            setSlotDraft(targetTab, { source: 'imported', id: item.id, family: item.family, label: item.label })
          }),
        },
        el('span', { className: 'font-imported-label', textContent: item.label }),
      )
      selectBtn.setAttribute('data-font-id', item.id)
      selectBtn.style.fontFamily = sampleFontFamily(importedFontCssFamily(item.id) || item.family)

      const removeBtn = el(
        'button',
        {
          type: 'button',
          className: 'font-imported-remove',
          title: `移除 ${item.label}`,
          aria: { label: `移除字体 ${item.label}` },
          onclick: guard(async (event) => {
            event.stopPropagation?.()
            await fonts?.removeImportedFont?.(item.id)
            if (disposed) return
            importedList = importedList.filter((entry) => entry.id !== item.id)

            let savedChanged = false
            if (saved.cjk.source === 'imported' && saved.cjk.id === item.id) {
              saved.cjk = { ...DEFAULT_CJK_SLOT }
              savedChanged = true
            }
            if (saved.latin.source === 'imported' && saved.latin.id === item.id) {
              saved.latin = { ...DEFAULT_LATIN_SLOT }
              savedChanged = true
            }
            if (savedChanged) {
              preferences?.set?.('font', cloneFontPreference(saved))
            }

            let draftChanged = false
            if (draft.cjk.source === 'imported' && draft.cjk.id === item.id) {
              draft.cjk = { ...DEFAULT_CJK_SLOT }
              draftChanged = true
            }
            if (draft.latin.source === 'imported' && draft.latin.id === item.id) {
              draft.latin = { ...DEFAULT_LATIN_SLOT }
              draftChanged = true
            }

            renderImported()
            syncAll()
            if (draftChanged) applyLivePreview(draft, { onPreview, fonts })
          }),
        },
        createCloseIcon(),
      )

      return el('div', { className: 'font-imported-chip' }, selectBtn, removeBtn)
    })
    importedContainer.replaceChildren(...chips)
  }

  function renderSystemList() {
    optionButtons.clear()
    if (systemStatus === 'loading') {
      countBadge.textContent = ''
      listbox.replaceChildren(el('p', { className: 'font-empty', textContent: '正在读取本机字体…' }))
      return
    }
    if (systemStatus === 'error') {
      countBadge.textContent = ''
      listbox.replaceChildren(
        el('p', { className: 'font-empty', textContent: '无法读取本机字体列表，可先使用精选字体或导入本地字体文件。' }),
      )
      return
    }
    if (!systemFonts.length) {
      countBadge.textContent = '0 种'
      listbox.replaceChildren(
        el('p', {
          className: 'font-empty',
          textContent: '当前环境未检测到可用系统字体，可使用上方精选字体或导入本地字体文件。',
        }),
      )
      return
    }

    const query = searchInput.value.trim().toLowerCase()
    const filtered = query
      ? systemFonts.filter((family) => family.toLowerCase().includes(query))
      : systemFonts

    countBadge.textContent = query ? `匹配 ${filtered.length} / ${systemFonts.length} 种` : `共 ${systemFonts.length} 种`

    if (!filtered.length) {
      listbox.replaceChildren(el('p', { className: 'font-empty', textContent: '未找到匹配的字体。' }))
      return
    }

    const slot = activeSlot()
    const nodes = filtered.map((family) => {
      const selected = slot.source === 'system' && slot.family === family
      const sample = el('span', { className: 'font-option-sample', textContent: SAMPLE_TEXT, aria: { hidden: 'true' } })
      sample.style.fontFamily = sampleFontFamily(family)
      const check = el('span', { className: 'font-option-check', aria: { hidden: 'true' } })
      if (selected) check.append(createCheckIcon())

      const button = el(
        'button',
        {
          type: 'button',
          className: 'font-option',
          role: 'option',
          aria: { selected: String(selected) },
          onclick: () => setSlotDraft(activeTab, { source: 'system', id: family, family, label: family }),
        },
        el('span', { className: 'font-option-name', textContent: family }),
        sample,
        check,
      )
      button.setAttribute('data-family', family)
      optionButtons.set(family, { button, check })
      return button
    })
    listbox.replaceChildren(...nodes)
  }

  function syncAll() {
    syncTabs()
    syncReadout()
    renderPresets()
    syncSelectionMarks()
  }

  function switchTab(nextTab) {
    if (nextTab === activeTab || !tabEntries.has(nextTab)) return
    activeTab = nextTab
    syncAll()
  }

  // 搜索即时过滤，方向键可直达列表首项
  searchInput.oninput = () => renderSystemList()
  searchInput.onkeydown = (event) => {
    if (event.key !== 'ArrowDown') return
    const first = listbox.querySelector('button.font-option')
    if (!first) return
    event.preventDefault()
    first.focus()
    first.scrollIntoView?.({ block: 'nearest' })
  }

  // 列表框内支持上下与首尾键盘导航，确保 content-visibility: auto 离屏项也可达
  listbox.onkeydown = (event) => {
    const items = [...listbox.querySelectorAll('button.font-option')]
    if (!items.length) return
    const index = items.indexOf(document.activeElement)
    let next = -1
    if (event.key === 'ArrowDown') next = (index + 1) % items.length
    else if (event.key === 'ArrowUp') next = index <= 0 ? items.length - 1 : index - 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    else return
    event.preventDefault()
    items[next].focus()
    items[next].scrollIntoView?.({ block: 'nearest' })
  }

  importButton.onclick = guard(async () => {
    if (importing || typeof fonts?.importLocalFont !== 'function') return
    const targetTab = activeTab
    importing = true
    importButton.disabled = true
    const labelSpan = importButton.querySelector('span')
    if (labelSpan) labelSpan.textContent = '正在导入…'
    try {
      const added = normalizeImportedItem(await fonts.importLocalFont())
      if (disposed || !added) return
      const existingIndex = importedList.findIndex((entry) => entry.id === added.id)
      if (existingIndex >= 0) importedList[existingIndex] = added
      else importedList = [...importedList, added]
      renderImported()
      setSlotDraft(targetTab, { source: 'imported', id: added.id, family: added.family, label: added.label })
    } finally {
      importing = false
      if (!disposed) {
        importButton.disabled = false
        if (labelSpan) labelSpan.textContent = '导入字体文件…'
      }
    }
  })

  if (typeof fonts?.importLocalFont !== 'function') {
    importButton.hidden = true
  }

  syncAll()
  renderImported()
  renderSystemList()

  // 异步拉取已导入清单与本机系统字体
  void Promise.resolve(readImportedFonts(fonts))
    .then((items) => {
      if (disposed) return
      importedList = items.map(normalizeImportedItem).filter(Boolean)
      renderImported()
      syncSelectionMarks()
    })
    .catch(() => {})

  void Promise.resolve(fonts?.listSystemFonts?.())
    .then((list) => {
      if (disposed) return
      systemFonts = Array.isArray(list) ? list.filter((name) => typeof name === 'string' && name.trim()) : []
      systemStatus = 'ready'
      renderSystemList()
    })
    .catch(() => {
      if (disposed) return
      systemStatus = 'error'
      renderSystemList()
    })

  return new Promise((resolve) => {
    let settled = false
    dialog.addEventListener('close', () => {
      if (settled) return
      settled = true
      disposed = true
      const outcome = dialog.returnValue || 'cancel'
      dialog.returnValue = ''
      dialog.remove()
      if (outcome === 'apply') {
        const finalPref = cloneFontPreference(draft)
        if (!isSameFontPref(finalPref, saved)) {
          preferences?.set?.('font', finalPref)
        }
        applyLivePreview(finalPref, { onPreview, fonts })
        resolve('apply')
        return
      }
      applyLivePreview(saved, { onPreview, fonts })
      resolve('cancel')
    })
    document.body.append(dialog)
    dialog.showModal()
  })
}
