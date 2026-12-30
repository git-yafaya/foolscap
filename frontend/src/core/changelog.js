// 本模块提供版本比较、内置更新日志与 GitHub Release / NOTICE Markdown 的结构化解析。

export const CURRENT_VERSION = '0.8.9'

const REPO_RELEASES_TAG_BASE = 'https://github.com/git-yafaya/foolscap/releases/tag/v'

const NOTICE_HEADING_RE = /注意|破坏|提示|升级|警告|安装|重要|breaking|note|notice|warning|migration|upgrade/i
const FIX_HEADING_RE = /修复|改进|优化|安全|修补|调整|fix|bug|improv|perf|security|polish/i
const VERSION_HEADING_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(?:\s*[（(].*[)）])?$/i
const ISO_DATE_RE = /(?<!\d)(\d{4}-\d{2}-\d{2})(?!\d)/
const BULLET_LINE_RE = /^\s*[-*+]\s+(.*)$/
const BOLD_ITEM_RE = /^\*\*(.+?)\*\*\s*(?:[：:]\s*|[-—–]\s+)?([\s\S]*)$/
const COLON_ITEM_RE = /^([^：:，,。！？!?`]{1,20})(?:：\s*|:\s+)([\s\S]+)$/
const MAX_PLAIN_TITLE_LENGTH = 20

/** 去掉版本号前后空白与可选的 v 前缀。 */
export function cleanVersion(version) {
  return String(version ?? '').trim().replace(/^v/i, '')
}

/** 将 SemVer 字符串拆为可比较的主次修订号与预发布段。 */
function parseSemVer(raw) {
  const cleaned = cleanVersion(raw)
  if (!cleaned) return null
  const withoutBuild = cleaned.split('+', 1)[0]
  const dashIndex = withoutBuild.indexOf('-')
  const core = dashIndex === -1 ? withoutBuild : withoutBuild.slice(0, dashIndex)
  const prerelease = dashIndex === -1 ? '' : withoutBuild.slice(dashIndex + 1)
  const parts = core.split('.')
  if (parts.length !== 3) return null
  const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : NaN))
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return null
  return { major: nums[0], minor: nums[1], patch: nums[2], prerelease }
}

/** 按 SemVer 2.0.0 规则比较两个非空预发布标识串，返回 -1 / 0 / 1。 */
function comparePrerelease(a, b) {
  const partsA = a.split('.')
  const partsB = b.split('.')
  const len = Math.max(partsA.length, partsB.length)
  for (let i = 0; i < len; i++) {
    if (i >= partsA.length) return -1
    if (i >= partsB.length) return 1
    const pa = partsA[i]
    const pb = partsB[i]
    if (pa === pb) continue
    const numA = /^\d+$/.test(pa)
    const numB = /^\d+$/.test(pb)
    if (numA && numB) return Number(pa) < Number(pb) ? -1 : 1
    if (numA !== numB) return numA ? -1 : 1
    return pa < pb ? -1 : 1
  }
  return 0
}

/** 比较语义化版本号，仅当 toVer 严格高于 fromVer 时返回 true。 */
export function isNewerVersion(fromVer, toVer) {
  const from = parseSemVer(fromVer)
  const to = parseSemVer(toVer)
  if (!from || !to) return false
  if (to.major !== from.major) return to.major > from.major
  if (to.minor !== from.minor) return to.minor > from.minor
  if (to.patch !== from.patch) return to.patch > from.patch
  if (from.prerelease && !to.prerelease) return true
  if (!from.prerelease && to.prerelease) return false
  if (from.prerelease && to.prerelease) return comparePrerelease(from.prerelease, to.prerelease) < 0
  return false
}

/** 提取 YYYY-MM-DD 发布日期；无法识别时返回去空白后的原文。 */
function formatReleaseDate(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  const match = trimmed.match(ISO_DATE_RE)
  return match ? match[1] : trimmed
}

/** 将含行内反引号代码的字符串切分为纯文本与代码片段，供安全 DOM 渲染使用。 */
export function tokenizeInlineCode(text) {
  const source = String(text ?? '')
  if (!source) return []
  const tokens = []
  let lastIndex = 0
  for (const match of source.matchAll(/`([^`]+)`/g)) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: source.slice(lastIndex, match.index) })
    }
    tokens.push({ type: 'code', value: match[1] })
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < source.length) {
    tokens.push({ type: 'text', value: source.slice(lastIndex) })
  }
  return tokens
}

/** 内置发布日志，按版本从新到旧排列。 */
export const RELEASES = [
  {
    version: '0.8.9',
    previousVersion: '0.8.8',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.9`,
    summary: [
      '稿纸 0.8.9 升级标签页拖拽交互：栏内支持 60fps 实时跟手交换，拖离窗口时以原生透明纸墨悬浮标签随光标跨屏移动，并支持将标签直接拖回另一稿纸窗口的标签栏指定位置无损合并。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '新功能与体验升级',
        layout: 'cards',
        items: [
          {
            title: '标签页拖拽实时跟手与悬浮胶囊预览',
            body: '栏内拖动实时 60fps 跟随鼠标平滑交换（按 `Esc` 可随时取消）；拖离标签栏时生成原生透明纸墨悬浮标签随光标跨屏幕移动，松手按物理 DPI 坐标精准落窗，单标签窗口拖至桌面空白处直接平滑移位。',
          },
          {
            title: '跨窗口标签拖回合并',
            body: '支持将任意多标签窗口中的标签拖回另一稿纸窗口的标签栏指定位置（实时显示插入指示线并自动识别窗口遮挡）；采用两阶段原子交接无损保留未保存正文、编码、光标/滚动/阅读页码及草稿红笔标注，源窗口最后一个标签合入后自动安静关闭。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.8',
    previousVersion: '0.8.7',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.8`,
    summary: [
      '稿纸 0.8.8 修复 Markdown 编辑模式下仅输入数字加点或右括号的行按回车被清空、按退格被整块删除的问题，同时完整保留正常有序列表、引用块与嵌套列表的续写与退格体验。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '编辑体验修复',
        layout: 'cards',
        items: [
          {
            title: '数字加点或括号行按回车保留正文',
            body: '修复 Markdown 中仅包含 `1.`、`2)` 等无尾随空格有序标记的行按 `Enter` 时被列表续写误清空的问题；同时在引用块与嵌套列表中仍正常延续外层标记。',
          },
          {
            title: '未跟空格的数字标记按退格逐字删除',
            body: '修复光标紧跟在 `1.`、`12)` 等无尾随空格标记后按 `Backspace` 时整块误删的问题，改为逐字删除一个字符；已输入空格的正常列表与引用标记（如 `1. `、`- `、`> `）保持原有退格体验。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.7',
    previousVersion: '0.8.6',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.7`,
    summary: [
      '稿纸 0.8.7 优化启动时正文显示速度与大字体二进制加载通道，修复阅读模式重复文字红笔定位与编辑区裸网址识别问题，并支持覆盖安装时即时清理取消勾选的快捷方式与文件关联。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '性能与修复',
        layout: 'cards',
        items: [
          {
            title: '启动速度与大字体二进制加载提速',
            body: '启动时正文先行显示不再等待字体加载，字体就绪后平滑切换并重算折行；超过 256 KB 的缓存字体改走二进制流直传免 Base64 膨胀，同时支持多会话文件并发恢复。',
          },
          {
            title: '阅读模式重复文本红笔定位与裸网址识别修复',
            body: '修复阅读模式下重复文字的红笔标注高亮与采纳更改位置（选区跨图片时提示切回编辑模式）；完善编辑区加粗、斜体、删除线、表格竖线及外侧尾标点场景下的裸网址 `Ctrl+Click` 标记剥离，同时保留合法下划线与平衡括号。',
          },
          {
            title: '覆盖安装取消勾选项即时清理',
            body: '重新安装或升级时取消勾选桌面快捷方式、右键「打开方式」或默认程序关联可同步移除既有注册项并还原原默认程序（静默安装与应用内更新仍沿用原有设置），全新安装避免多余关联刷新。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.6',
    previousVersion: '0.8.5',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.6`,
    summary: [
      '稿纸 0.8.6 全新重绘应用图标为折角稿纸风格，并同步统一桌面程序与任务栏图标、关于与更新内容弹窗，以及 Windows 11 浅/深色原生安装与卸载界面的视觉呈现。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '视觉焕新',
        layout: 'cards',
        items: [
          {
            title: '折角稿纸全新应用图标',
            body: '重绘多尺寸 `icon.ico`、`appicon.png` 与前端矢量 `icon.svg`，采用温润折角纸页与青翠光标点缀；同步升级「关于稿纸」与「更新内容」弹窗图标及原生安装/卸载向导在浅色与深色模式下的无重影矢量描边渲染。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.5',
    previousVersion: '0.8.4',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.5`,
    summary: [
      '稿纸 0.8.5 修复 WebView2 下开源与本地导入字体回退至系统字体的问题，并解决阅读模式边界重复文本定位偏差、卸载日志清理范围与自动测试及 CI 构建速度问题。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留；此前已缓存的开源与导入字体升级后无需重新下载即可立即生效。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '安全与修复',
        layout: 'cards',
        items: [
          {
            title: '自定义字体与双槽混搭渲染修复',
            body: '修复 WebView2 下 `FontFace` 字体名重复包裹引号导致已下载开源字体（霞鹜文楷等宽、霞鹜新致宋、JetBrains Mono、IBM Plex Mono）与本地导入字体回退至系统字体的问题，同步修正导入字体预览条别名并消除字体就绪检测误判，已缓存字体无需重新下载即可立即生效。',
          },
          {
            title: '阅读模式重复文本精确定位',
            body: '消除纯空白换行与 Markdown 无格式子串偏置，使列表、标题与段落边界的重复词划词标注及一键采纳更改精准命中当前所选位置，冲突时显式提示而不误改他处。',
          },
          {
            title: '卸载日志精准清理与自动测试构建加速',
            body: '卸载勾选清除个人数据时仅按需删除 `update.log` 并在目录为空时移除目录（保留同目录其他文件且不中断卸载）；拆分大文件本机性能基准 `npm run test:perf`，并优化 Windows CI 缓存与 Go 并发构建速度、消除发布标签重复运行。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.4',
    previousVersion: '0.8.3',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.4`,
    summary: [
      '稿纸 0.8.4 新增编辑模式 Ctrl+Click 链接直达与本地 HTML 锚点 / PDF 页码外部打开能力，并全面升级原生安装与卸载向导的 Windows 11 深色适配、覆盖升级识别、空间预检与数据彻底清理体验。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '新功能与体验升级',
        layout: 'cards',
        items: [
          {
            title: '编辑模式 Ctrl+Click 打开链接与 HTML / PDF 锚点及页码直达',
            body: '编辑区按住 `Ctrl` 悬停链接呈现手型光标与半透明下划线，点击直接打开行内/引用/自动链接、裸网址与 `#章节` 跳转且不误触多光标；阅读模式点击本地 `.html` 默认用系统浏览器当网页打开并保留 `#锚点`、`Ctrl+Click` 在稿纸中查看源码；支持直接打开本地 `.pdf`（含 `#page=N` 浏览器及主流阅读器跳页）与图片/Office/音视频，同时严格拦截危险可执行程序。',
          },
          {
            title: '原生安装与卸载界面全面升级',
            body: '跟随 Windows 11 系统深色模式实时切换配色；手动运行安装包自动识别已安装旧版（展示版本过渡提示、保留既有勾选项并切换为「立即升级 / 重新安装」）；实时显示目标磁盘可用空间与容量预检；卸载彻底清理覆盖 `%LOCALAPPDATA%\\Foolscap` 并估算个人数据体积；主程序关闭后运行提醒自动消失、多行报错动态撑高防裁切、光标所在屏幕居中并支持路径框 `Ctrl+C` 复制。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.3',
    previousVersion: '0.8.2',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.3`,
    summary: [
      '稿纸 0.8.3 重新梳理左上角主菜单分类与无滚动条布局，细化多子菜单悬停与矮窗自适应体验，并补全全局动态快捷键提示与「快捷键…」自身自定义改键。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '体验优化与修复',
        layout: 'cards',
        items: [
          {
            title: '主菜单分类精简与无滚动条布局',
            body: '一级菜单收拢为文件、查找与校对、视图与设置、关于 4 组共 14 行，默认窗口高度下完整展示不再出现竖向滚动条；新增「红笔 ›」与「设置 ›」子菜单，将「恢复关闭的标签页」置于「最近打开 ›」顶部，并将「自动换行」「显示行号」实时拨动开关整合进「显示 ›」面板。',
          },
          {
            title: '多子菜单悬停与矮窗体验打磨',
            body: '支持兄弟子菜单互斥展开、鼠标滑回普通菜单项带斜穿保护延迟自动收起、悬停刚展开 250 ms 内点击触发项防误关保护，以及矮窗口下子面板高度动态自适应与内部滚动，并补齐 `Home`/`End` 键盘导航。',
          },
          {
            title: '全局快捷键提示同步与「快捷键…」自定义改键',
            body: '标签右键菜单、顶栏与浮条红笔按钮、状态栏行列号跳转与红笔空列表提示全面跟随自定义按键及清空状态实时刷新；命令表新增「快捷键…」命令，支持为快捷键面板本身绑定自定义快捷键并在「设置 ›」实时显示。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.2',
    previousVersion: '0.8.1',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.2`,
    summary: [
      '稿纸 0.8.2 全面加固应用内自动更新可靠性与文件替换容错，并修复红笔撤销防丢、阅读模式跨格式选区定位、另存为覆盖冲突与 Windows 网络共享路径统一等 5 项边界问题。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '安全与修复',
        layout: 'cards',
        items: [
          {
            title: '应用内自动更新可靠性加固',
            body: '文件替换与权限加固补充瞬态锁步进退避重试，拆分下载/刷盘/提权两阶段流程并缓存已校验安装包支持取消授权后免重下重试；提权窗口绑定主窗句柄并在置顶时临时避让防止 UAC 被遮挡，自动识别移动后的安装目录，升级脱权重启并记录限长 64 KB 的 `update.log`。',
          },
          {
            title: '文件保存替换备份与另存为冲突保护',
            body: 'Windows `ReplaceFileW` 覆盖写入时自动创建同目录临时备份并在成功后清理，遇到替换故障时检查磁盘状态优先补写新内容或回退备份，无法恢复时保留临时/备份文件并在报错中标明路径；另存为覆盖已打开的未保存标签时保留修改时间并标记冲突，旧标签再次保存前显式确认防止静默覆盖。',
          },
          {
            title: '红笔撤销防丢与阅读模式跨格式选区定位',
            body: '编辑区红笔撤销改用单事务按 ID 增量合并，撤销较早输入时不再误删后续新增红笔标注或回滚最新备注；阅读模式新增可见文本与行内语法偏移映射，跨加粗、斜体、行内代码与链接选区精准定位源码或显式提示切回编辑模式，避免错标与采纳串位。',
          },
          {
            title: '网络共享路径统一与标注存储模块整理',
            body: '统一 Windows 盘符与 UNC 网络共享路径归一化逻辑，读取 `annotations.json` 时自动兼容折叠旧版混大小写与正斜杠共享路径键并在后续保存时原子清理；将红笔标注持久化与跨进程增量合并逻辑拆出至独立的 `app/annotations-store.js`。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.1',
    previousVersion: '0.8.0',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.1`,
    summary: [
      '稿纸 0.8.1 聚焦多窗口数据安全、红笔校对防丢与单事务撤销、符号链接与权限保留、Windows 系统代理兼容，以及轻量续读状态、Markdown 阅读打印和智能输入等 35 项边界问题修复。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '安全与修复',
        layout: 'cards',
        items: [
          {
            title: '多窗口细粒度合并与配置/草稿损坏备份',
            body: '同一文件跨多窗口红笔标注升级为按标注 ID 增量合并，“最近打开”与自定义快捷键改为细粒度合并；`preferences.json` 与 `drafts.json` 损坏时均自动生成备份文件并提示用户，读取异常时停止覆盖原文件。',
          },
          {
            title: '符号链接与权限保留、系统代理及文件容错',
            body: '保存符号链接时解析真实目标并通过 `ReplaceFileW` 保留原文件权限与属性；支持多选打开部分失败容错、UNC 网络共享文件外部变更探测、改后缀保存旧文件占用提醒与同一文档连续 `Ctrl+S` 串行保护；应用内更新自动兼容 Windows 系统代理并在失败时提供下载页跳转。',
          },
          {
            title: '红笔校对防丢、单事务撤销与多字重字体',
            body: '“另存为”完整保留原文件红笔标注；误切编码或文件临时变化时未定位标注自动保留并在恢复后重现；采纳红笔更改完整保留换行缩进并与 `Ctrl+Z` 单事务原子撤销；阅读页重复文字按跨节点上下文精准定位；缓存字体临时读取异常时不重置偏好，导入同族不同字重采用独立字体别名即时生效。',
          },
          {
            title: '轻量续读状态、Markdown 阅读打印与智能输入',
            body: '光标与滚动位置独立存入轻量 `view_state`，避免移动光标重写大文件草稿；拖出标签保留光标滚动并保护启动间隙的新输入；更新下载完退出前二次刷写草稿与标注；关窗保存出错显式提示并阻止关窗；外部删除文件自动标脏提醒；手动编码跨重启与外部刷新持久记住；阅读模式勾选任务基于统一解析偏移并保留编辑撤销历史，修复 `---` 分隔线开头误判、分页跨页 `#章节` 跳转与围栏切分、全量打印代码上色与本地图片等待，以及智能回车对纯数字行与嵌套清单的处理。',
          },
        ],
      },
    ],
  },
  {
    version: '0.8.0',
    previousVersion: '0.7.0',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.8.0`,
    summary: [
      '稿纸 0.8.0 升级红笔校对为「划线 · 更改 · 备注」全流程并新增顶部/划词入口、开放全量自定义快捷键设置，同时系统性加固多窗口跨进程数据安全、大文件折行行号对齐、续读位置记忆与分页打印范围选择。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注、快捷键与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、旧版红笔标注、主题配色、双字体搭配及本地字体缓存均自动兼容并原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '新功能',
        layout: 'cards',
        items: [
          {
            title: '红笔校对升级（划线 · 更改 · 备注）与顶部/划词入口',
            body: '标题栏新增红笔按钮，划选文字自动浮出「划线 | 更改 | 备注」快捷条，默认快捷键优化为单手 `Ctrl+R`（划线）与 `Ctrl+Shift+R`（更改/备注）；「更改」支持记录“原文 → 建议改字”并在列表或弹窗中一键采纳写入正文（支持 `Ctrl+Z` 撤销），未存盘新文档的红笔标注亦随草稿持久化并在首次保存时自动迁入标注库。',
          },
          {
            title: '全量自定义快捷键',
            body: '主菜单新增「快捷键…」设置弹窗，支持搜索并自定义所有功能命令的按键组合（含 `Ctrl` / `Alt` / `Shift` 与 `F1`–`F12`），支持冲突提示与一键替换、单条清除/重置及恢复全部默认，界面菜单与按钮提示实时同步。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '数据安全与体验修复',
        layout: 'cards',
        items: [
          {
            title: '多窗口数据安全与两阶段草稿交接',
            body: '引入跨进程命名互斥体与按变更项原子合并存储，杜绝多窗口同时操作时 `preferences.json` 与 `annotations.json` 互相覆盖；`annotations.json` 损坏时自动创建备份并提示、读取失败时暂停覆盖保护原文件；独立 `PrimaryWindowMutex` 锁定唯一主窗口，标签拖出与遗留草稿恢复升级为“先落盘后确认清理”的两阶段交接。',
          },
          {
            title: '大文件折行行号、续读记忆与分页打印范围',
            body: '修复 100 MiB 文档开启自动换行时首屏行号错位重叠问题；草稿新增光标位置、滚动条与阅读页码记忆，重开无缝续读；阅读模式打印超 30 万字分页文档时支持选择“仅当前页”或“全部内容”并在打印后自动恢复原阅读位置。',
          },
        ],
      },
    ],
  },
  {
    version: '0.7.0',
    previousVersion: '0.6.2',
    date: '2026-12-30',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.7.0`,
    summary: [
      '稿纸 0.7.0 带来非侵入式红笔标注与批注、100 MiB 大文件秒开与零滞留内存架构、单标签/多标签页切换与标签拖出新窗口，以及主菜单「恢复上次会话」开关。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、红笔标注与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、红笔标注、主题配色、双字体搭配及本地字体缓存均原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '新功能',
        layout: 'cards',
        items: [
          {
            title: '非侵入式红笔标注与批注',
            body: '编辑与阅读模式均支持选中文字按 `Ctrl+Shift+M`（或右键）一键朱砂红笔划线、按 `Ctrl+Alt+M`（或点击 `✎` 角标）添加批注备注；状态栏动态显示 `● 红笔 N` 列表支持一键跨行/跨页定位，标注数据独立存于 `%AppData%\\Foolscap\\annotations.json`，不改动原 `.txt` / `.md` 文件半个字节。',
          },
          {
            title: '100 MiB 大文件秒开、低内存查找与瞬时分页阅读',
            body: '新增 Wails 二进制流 `64 KB` 磁盘直传（免 Base64 IPC 膨胀，主进程内存占用降低 98%）、零正则换行探测与分块文档树构建；重构大文件 `Ctrl+F` 分块查找告别内存暴涨与卡顿，超 300 KB 文档切入阅读模式自动启用 `O(log N)` 按行瞬时分页阅读，并彻底清除关闭大文件标签页后的内存驻留。',
          },
          {
            title: '单标签 / 多标签页模式与标签拖出新窗口',
            body: '「显示 → 标签页」新增“多标签 / 单标签”切换，单标签模式隐藏标签栏并在标题栏直接铺开显示完整文件名、以一窗一档独立打开文件；多标签模式支持将标签拖出标题栏（或右键“在新窗口中打开”）单开独立窗口。',
          },
          {
            title: '主菜单「恢复上次会话」开关',
            body: '默认开启自动保留草稿与未关闭标签页；关闭后点红叉退出时逐一询问保存/不保存未存修改并清空会话，下次启动打开全新空白页（应用内更新重启单次例外保护）。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '体验优化与修复',
        layout: 'cards',
        items: [
          {
            title: '外部打开文件置顶弹出与菜单/卸载细节修复',
            body: '修复从外部点击打开文件时已有窗口后台静默不弹出的问题；修复「显示」浮层内连续点击字号 `-/+` 导致浮层关闭的问题；修复本地 ICMP 回环受阻环境下卸载延迟清理等待超时的问题。',
          },
        ],
      },
    ],
  },
  {
    version: '0.6.2',
    previousVersion: '0.6.1',
    date: '2026-12-29',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.6.2`,
    summary: [
      '稿纸 0.6.2 集中修复了应用内更新与安装程序的三项可靠性与安全问题：慢速网络下改为断流超时避免中途失败、更新失败时弹出说明并自动重开恢复稿纸，以及命令行 `/D=` 目录自动补齐 `\\Foolscap` 与根目录保护。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、偏好与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、主题配色、双字体搭配及本地字体缓存均原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '安全与修复',
        layout: 'cards',
        items: [
          {
            title: '慢速网络下载改为断流超时',
            body: '移除应用内更新安装包与托管开源字体下载的总时长封顶，改为连续 30 秒无数据到达才中断并清理临时文件（字体镜像断流时独立取消并自动切源），避免慢速网络下下载中途被掐断。',
          },
          {
            title: '更新失败提示与自动重开恢复',
            body: '带 `--relaunch` 执行应用内更新时，若等待旧进程退出超时或安装出错，弹窗说明具体原因并提供手动下载指引；若旧进程已退出且原目录下 `foolscap.exe` 仍在则自动重新打开稿纸、完整恢复草稿（单独 `/S` 静默安装保持不弹窗）。',
          },
          {
            title: '`/D=` 目录安全补齐与根目录保护',
            body: '命令行 `/D=` 指定目录未以 `Foolscap` 结尾且非注册表既有安装路径时自动追加 `\\Foolscap`，并在写入任何文件前与权限加固入口双重拦截盘符根目录与 UNC 共享根目录，防止误收紧共用目录或盘符根目录权限。',
          },
        ],
      },
    ],
  },
  {
    version: '0.6.1',
    previousVersion: '0.6.0',
    date: '2026-12-29',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.6.1`,
    summary: [
      '稿纸 0.6.1 将项目开源许可证正式切换为 GPL-3.0，并修复 Windows 8.3 短路径临时目录环境下的自动化构建测试，保障 GitHub Actions 持续集成全绿通过。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、偏好与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、主题配色、双字体搭配及本地字体缓存均原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '变更与修复',
        layout: 'cards',
        items: [
          {
            title: '开源许可证切换为 GPL-3.0',
            body: '项目开源许可证正式由 `MIT` 切换为 `GNU General Public License v3.0`（`GPL-3.0`），同步更新「关于稿纸」弹窗与中英文文档说明。',
          },
          {
            title: 'Windows CI 云端构建修复',
            body: '兼容 Windows 8.3 短路径临时目录环境下的快捷方式往返测试，并在说明文档顶部接入实时 CI 状态徽章，确保 GitHub Actions 自动化测试与安装包构建流水线全绿通过。',
          },
        ],
      },
    ],
  },
  {
    version: '0.6.0',
    previousVersion: '0.5.0',
    date: '2026-12-29',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.6.0`,
    summary: [
      '稿纸 0.6.0 围绕日常编辑效率与跨语言编码体验，带来智能输入辅助与中文输入法防冲突保护、标签页拖拽与最近打开、跳转到行、阅读勾选任务与白底分页打印、窗口获焦外部同步，以及无损 Big5 / Shift_JIS 编解码与自动化构建流水线。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、偏好与字体缓存自动保留',
            body: '覆盖安装或应用内更新升级后，未保存草稿、主题配色、双字体搭配及本地字体缓存均原样保留；如使用输入法自带括号补全，可随时在主菜单切换“自动补全括号”开关。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '新功能',
        layout: 'cards',
        items: [
          {
            title: '智能输入辅助与输入法防冲突',
            body: '支持括号/反引号自动补全与选区包裹（含 `*` 二次加粗、`~` 二次删除线）、三反引号代码围栏闭合、选中文本粘贴网址转 `[文本](链接)`（支持两步撤销）与任务清单回车续写；内置三层中文输入法防重保护，并在主菜单提供“自动补全括号”开关。',
          },
          {
            title: '标签页增强与最近打开',
            body: '支持标签页横向拖拽排序、右键菜单（关闭 / 关闭其他 / 复制路径 / 在资源管理器中显示）、`Ctrl+Shift+T` 恢复刚关闭的标签页与主菜单“最近打开 ›”列表。',
          },
          {
            title: '跳转到行、阅读勾选与分页打印',
            body: '新增 `Ctrl+G`（或点击左下角行列号）跳转到指定行；阅读模式下可直接点击勾选任务清单回写源码，并支持 `Ctrl+P` 白底黑字分页打印或导出 PDF。',
          },
          {
            title: '外部修改自动同步与无损 Big5 / Shift_JIS',
            body: '窗口获焦时自动检测外部修改（未改标签静默刷新、未存草稿弹窗防覆盖）；新增零依赖 `Big5` 与 `Shift_JIS` 无损编解码与自动识别，字符存不下时中止保存保护原文件。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '优化与维护',
        layout: 'cards',
        items: [
          {
            title: '自动化测试与构建流水线',
            body: '新增 GitHub Actions Windows 自动测试与原生安装包构建流水线（`.github/workflows/ci.yml`），覆盖 Go / 前端测试、Wails 构建与 SHA-256 校验输出。',
          },
          {
            title: '文档结构与作者版权署名同步',
            body: '将开发计划整理至 `docs/PLAN.md`，全面同步中英文 `README`、`AGENTS.md` 与快捷键手势说明，并将作者与版权署名统一更新为 `git-yafaya`。',
          },
        ],
      },
    ],
  },
  {
    version: '0.5.0',
    previousVersion: '0.4.0',
    date: '2026-12-29',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.5.0`,
    summary: [
      '稿纸 0.5.0 新增中英双字体自由混搭与按语言智能匹配保存后缀，同时打磨了语言菜单滚动细节并全面更新了说明文档。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、偏好与字体自动迁移保留',
            body: '升级后既有草稿、主题配色、本地字体缓存均原样保留；旧版单字体偏好会自动平滑迁移为中英双槽配置。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '新功能',
        layout: 'cards',
        items: [
          {
            title: '中英双字体自由混搭',
            body: '「自定义字体…」新增“中文字体 / 英文字体”双栏独立设置与中西文代码混排实时预览，通过 `unicode-range` 精准隔离拉丁/代码字符与汉字全角标点；“显示 → 字体”单行展示组合名称并支持快捷拼合。',
          },
          {
            title: '按语言智能匹配保存后缀',
            body: '校准 140 余种语言标准后缀；未存盘新文件首次 `Ctrl+S` 与“另存为”自动填入并按当前语言过滤后缀，已存盘文件手动换语言后首次 `Ctrl+S` 支持一键安全原子重命名，含外部修改与同名文件防覆盖保护。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '优化与修复',
        layout: 'cards',
        items: [
          {
            title: '语言搜索菜单滚动裁切修复',
            body: '修复状态栏“搜索语言”输入框下方滚动列表 1px 透出问题，增加清晰的顶部分隔线与留白。',
          },
          {
            title: '中英文文档与界面配图更新',
            body: '精简重塑 `README.md` 与 `README_en.md` 产品介绍、安装指引与 2×2 功能图集，呈现最新的中英双字体混搭与版本界面。',
          },
        ],
      },
    ],
  },
  {
    version: '0.4.0',
    previousVersion: '0.3.0',
    date: '2026-12-29',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.4.0`,
    summary: [
      '稿纸 0.4.0 带来类 iA Writer 的 Markdown 静态微渲染与六级标题配色、按需下载免费商用开源字体与自定义字体、全局常驻阅读模式、本地文件链接跳转，以及精简的左上角主菜单与「关于」弹窗。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿、偏好与字体缓存自动保留',
            body: '覆盖安装或通过应用内更新升级时，未保存草稿、主题配色、编辑器设置及 `%AppData%\\Foolscap\\fonts\\` 中已下载或导入的字体均会原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '新功能',
        layout: 'cards',
        items: [
          {
            title: 'Markdown 静态微渲染与六级标题',
            body: '采用类 iA Writer 风格，始终保留并柔化 `#`/`**`/`*`/`~~` 等语法符号；`H1`–`H6` 拥有独立色相、阶梯字号与 `#` 标记胶囊，增强中文粗体与斜体辨识度，同时细分函数、属性、控制流、正则、装饰器与内嵌 HTML 高亮。',
          },
          {
            title: '按需下载开源字体与自定义字体',
            body: '「显示 → 字体」内置 4 款免费商用 `SIL OFL 1.1` 字体，采用国内免代理多镜像自动切源，确认后下载离线缓存且不增加安装包体积；「自定义字体…」支持本机字体实时搜索预览与导入本地 `.ttf`/`.otf`/`.woff2`。',
          },
          {
            title: '全局常驻阅读模式与本地链接',
            body: '按 `Ctrl+E` 或点击标题栏常驻切换，支持 Markdown 排版阅读、代码只读高亮与纯文本居中阅读；桌面阅读模式支持直接点击本地相对路径或 `file://` 文档链接并跳转 `#章节锚点`。',
          },
          {
            title: '左上角主菜单、「显示」与「关于」',
            body: '主菜单移至左上角“打开”按钮右侧，将字体、字号、外观、主题收拢为向右展开的「显示」浮层；新增「关于稿纸」弹窗集中管理版本与更新，跨版本升级后首次启动自动展示更新内容。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '修复与优化',
        layout: 'cards',
        items: [
          {
            title: '阅读模式与链接交互修复',
            body: '修复 Windows `CRLF` 文档开头 YAML Frontmatter 未隐藏、阅读模式右键点击链接误触跳转，以及重复同名标题 `#slug-1` 锚点无法准确定位的问题。',
          },
          {
            title: '路径去重与升级检测完善',
            body: '修复 Windows 混合正反斜杠路径打开同一文件产生重复标签的问题；安装程序写入 `PreviousVersion` 配合启动检测，确保从任意旧版升级后自动弹出更新内容。',
          },
        ],
      },
    ],
  },
  {
    version: '0.3.0',
    previousVersion: '0.2.0',
    date: '2026-12-29',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.3.0`,
    summary: [
      '稿纸 0.3.0 带来主菜单自绘主题下拉框、「更新内容」双列卡片视图、窗口置顶与半屏贴靠、应用内自动更新，以及多项安装与卸载安全加固。',
    ],
    sections: [
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿与偏好自动保留',
            body: '覆盖安装或通过应用内更新升级时，未保存草稿、主题配色与编辑器设置都会原样保留。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包目前未做代码签名；若 Windows 弹出安全提示，点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
      {
        kind: 'feature',
        label: '新功能',
        layout: 'cards',
        items: [
          {
            title: '主菜单自绘主题下拉框',
            body: '将主菜单中的主题选项收拢为紧凑的自绘下拉列表，与字号、外观行对齐；切换五套纸墨主题即时生效，亦可随时进入自定义调色盘。',
          },
          {
            title: '「更新内容」双列卡片视图',
            body: '支持在主菜单随时打开结构化更新说明，升级后首次启动自动展示版本过渡卡片与本次更新要点。',
          },
          {
            title: '窗口置顶与半屏贴靠',
            body: '右上角新增窗口置顶按钮；双击标题栏空白处最大化或还原，三击按当前屏幕位置就近贴靠左半屏或右半屏。',
          },
          {
            title: '应用内自动更新',
            body: '支持检查 GitHub Releases 新版本、代理失败直连回退与 SHA-256 校验；更新前自动落盘未保存草稿，静默升级后自动重开并恢复标签页。',
          },
        ],
      },
      {
        kind: 'fix',
        label: '安全与修复',
        layout: 'cards',
        items: [
          {
            title: '安装目录权限加固',
            body: '安装目录与可执行文件应用受保护的 NTFS 访问权限，防止非管理员用户篡改程序文件，同时保留目录中已有用户文件的原有权限。',
          },
          {
            title: '跨账号卸载与目录迁移修复',
            body: '跨账号 UAC 卸载时准确识别发起交互账号，避免误删提权管理员数据；卸载失败保留重试入口，变更目录重装自动同步文件关联并清理旧程序文件。',
          },
        ],
      },
    ],
  },
  {
    version: '0.2.0',
    previousVersion: '0.1.0',
    date: '2026-12-29',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.2.0`,
    summary: [
      '稿纸 0.2.0 新增多套纸墨主题预设与自定义三色调色盘，让日常读写拥有更合眼缘的纸色与墨色。',
    ],
    sections: [
      {
        kind: 'feature',
        label: '新功能',
        layout: 'cards',
        items: [
          {
            title: '五套纸墨主题预设',
            body: '内置稿纸、象牙白、宣纸、月白、净白五套风格，每套均包含浅色与深色两套配色，自动适配外观模式。',
          },
          {
            title: '自定义三色调色盘',
            body: '支持自由设置纸张底色、正文墨色与点缀主色，其余界面色值由三色自动推导。',
          },
          {
            title: '可读性保护与实时预览',
            body: '调整配色时实时预览并校验正文与代码对比度，支持随时切换回预设并持久保存个人偏好。',
          },
        ],
      },
      {
        kind: 'notice',
        label: '升级提示',
        layout: 'list',
        items: [
          {
            title: '草稿与偏好自动保留',
            body: '覆盖安装保留既有草稿与编辑器设置；安装包未签名，若遇 SmartScreen 提示点击“更多信息”后选择“仍要运行”即可。',
          },
        ],
      },
    ],
  },
  {
    version: '0.1.0',
    previousVersion: '',
    date: '2026-12-29',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}0.1.0`,
    summary: [
      '稿纸首个 Windows 桌面版本，提供安静、轻量的本地文本与 Markdown 读写体验。',
    ],
    sections: [
      {
        kind: 'feature',
        label: '新功能',
        layout: 'cards',
        items: [
          {
            title: '语法高亮',
            body: '根据文件后缀自动识别约 140 种语言，也可在右下角手动切换；超大文件自动跳过高亮以保持流畅。',
          },
          {
            title: '编码与换行保护',
            body: '支持 UTF-8、UTF-16 与 GBK，保存时沿用原编码与换行符；字符无法无损写入时中止保存，避免写坏文件。',
          },
          {
            title: '草稿自动恢复',
            body: '关闭窗口时自动保存未落盘草稿，下次打开原样恢复标签页与正文内容。',
          },
          {
            title: '外部修改冲突提醒',
            body: '检测到文件被其他程序改动后，保存前先弹出确认，防止意外覆盖他人修改。',
          },
          {
            title: 'Markdown 阅读模式',
            body: '按 `Ctrl+E` 切换排版阅读视图，支持表格、任务清单、代码块复制与相对路径本地图片。',
          },
          {
            title: '右键打开方式',
            body: '安装后自动注册资源管理器“打开方式”，并可按需勾选设为常见文本与 Markdown 文件的默认程序。',
          },
        ],
      },
      {
        kind: 'notice',
        label: '安装提示',
        layout: 'list',
        items: [
          {
            title: '系统要求',
            body: '支持 64 位 Windows 10 与 Windows 11；系统缺少 WebView2 运行时，安装程序会自动联网下载。',
          },
          {
            title: 'SmartScreen 安全提示',
            body: '安装包未签名；若 Windows 弹出安全提示，请点击“更多信息”，再点击“仍要运行”。',
          },
        ],
      },
    ],
  },
]

/** 深拷贝内置条目并补全 fromVersion 与 toVersion。 */
function cloneBuiltIn(entry, previousVersion) {
  const fromVersion = cleanVersion(previousVersion) || entry.previousVersion || ''
  return {
    version: entry.version,
    fromVersion,
    toVersion: entry.version,
    date: entry.date,
    releaseUrl: entry.releaseUrl,
    summary: [...entry.summary],
    sections: entry.sections.map((section) => ({
      kind: section.kind,
      label: section.label,
      layout: section.layout,
      items: section.items.map((item) => ({ title: item.title, body: item.body })),
    })),
  }
}

/** 按版本号查找内置条目；找不到返回 null。 */
function findBuiltInEntry(version) {
  const cleaned = cleanVersion(version)
  if (!cleaned) return RELEASES[0]
  return RELEASES.find((entry) => entry.version === cleaned) ?? null
}

/** 获取指定版本的内置结构化更新说明；未收录的版本返回干净的占位对象。 */
export function getBuiltInRelease(version = CURRENT_VERSION, previousVersion = '') {
  const cleaned = cleanVersion(version) || CURRENT_VERSION
  const entry = findBuiltInEntry(cleaned)
  if (entry) return cloneBuiltIn(entry, previousVersion)
  return {
    version: cleaned,
    fromVersion: cleanVersion(previousVersion),
    toVersion: cleaned,
    date: '',
    releaseUrl: `${REPO_RELEASES_TAG_BASE}${cleaned}`,
    summary: ['当前版本暂无内置更新说明，可在 GitHub 发布页查看完整变更记录。'],
    sections: [],
  }
}

/** 按分组标题关键词归类分组类型与默认布局。 */
function classifyHeading(label) {
  if (NOTICE_HEADING_RE.test(label)) return { kind: 'notice', layout: 'list' }
  if (FIX_HEADING_RE.test(label)) return { kind: 'fix', layout: 'cards' }
  return { kind: 'feature', layout: 'cards' }
}

/** 去掉外层成对斜体星号，便于兼容 NOTICE.md 里的备注段落。 */
function unwrapItalicNote(text) {
  const trimmed = text.trim()
  if (trimmed.length > 2 && trimmed.startsWith('*') && trimmed.endsWith('*') && !trimmed.startsWith('**')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/** 将一条列表项解析为 { title, body }。 */
function parseBulletItem(raw) {
  const trimmed = raw.trim()
  const boldMatch = trimmed.match(BOLD_ITEM_RE)
  if (boldMatch) {
    const title = boldMatch[1].trim().replace(/[：:]\s*$/, '')
    const body = boldMatch[2].trim()
    if (body) return { title, body }
    return { title: '', body: title }
  }
  const colonMatch = trimmed.match(COLON_ITEM_RE)
  if (colonMatch) {
    const title = colonMatch[1].trim()
    const body = colonMatch[2].trim()
    if (title && title.length <= MAX_PLAIN_TITLE_LENGTH && !/^https?$/i.test(title)) {
      return { title, body }
    }
  }
  return { title: '', body: trimmed }
}

/** 将 GitHub Release 或 NOTICE Markdown 解析为与内置日志一致的结构化对象。 */
export function parseReleaseMarkdown({
  version = CURRENT_VERSION,
  previousVersion = '',
  publishedAt = '',
  markdown = '',
  releaseUrl = '',
} = {}) {
  const cleanedVersion = cleanVersion(version) || CURRENT_VERSION
  const cleanedPrev = cleanVersion(previousVersion)
  let date = formatReleaseDate(publishedAt)
  const resolvedUrl = String(releaseUrl ?? '').trim()
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n').trim()

  if (!normalized) {
    const builtIn = findBuiltInEntry(cleanedVersion)
    if (builtIn) {
      const cloned = cloneBuiltIn(builtIn, cleanedPrev)
      if (date) cloned.date = date
      if (resolvedUrl) cloned.releaseUrl = resolvedUrl
      return cloned
    }
    return {
      version: cleanedVersion,
      fromVersion: cleanedPrev,
      toVersion: cleanedVersion,
      date,
      releaseUrl: resolvedUrl || `${REPO_RELEASES_TAG_BASE}${cleanedVersion}`,
      summary: [
        resolvedUrl
          ? '此版本暂未提供详细更新说明，可点击下方链接在 GitHub 上查看完整变更。'
          : '此版本暂未提供详细更新说明。',
      ],
      sections: [],
    }
  }

  const summary = []
  const sections = []
  let currentSection = null
  let paragraphLines = []
  let activeBulletLines = null

  const flushParagraph = () => {
    if (!paragraphLines.length) return
    const text = unwrapItalicNote(paragraphLines.join(' ').trim())
    paragraphLines = []
    if (!text) return
    if (currentSection) {
      currentSection.items.push({ title: '', body: text })
    } else {
      summary.push(text)
    }
  }

  const flushBullet = () => {
    if (!activeBulletLines) return
    const joined = activeBulletLines.join(' ').trim()
    activeBulletLines = null
    if (!joined) return
    if (!currentSection) {
      currentSection = { kind: 'feature', label: '更新内容', layout: 'cards', items: [] }
      sections.push(currentSection)
    }
    currentSection.items.push(parseBulletItem(joined))
  }

  for (const line of normalized.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) {
      flushBullet()
      flushParagraph()
      continue
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+?)\s*#*$/)
    if (headingMatch) {
      flushBullet()
      flushParagraph()
      const level = headingMatch[1].length
      const headingText = headingMatch[2].trim()
      if (!date) {
        const inlineDate = headingText.match(ISO_DATE_RE)
        if (inlineDate) date = inlineDate[1]
      }
      // 一级标题或类似 "## v0.2.0（2026-12-29）" 的版本头不单独建分组。
      if (level === 1 || (level === 2 && VERSION_HEADING_RE.test(headingText))) continue
      const { kind, layout } = classifyHeading(headingText)
      currentSection = { kind, label: headingText, layout, items: [] }
      sections.push(currentSection)
      continue
    }

    const bulletMatch = line.match(BULLET_LINE_RE)
    if (bulletMatch) {
      flushParagraph()
      flushBullet()
      activeBulletLines = [bulletMatch[1].trim()]
      continue
    }

    if (activeBulletLines && /^\s{2,}/.test(line)) {
      activeBulletLines.push(trimmed)
      continue
    }

    flushBullet()
    paragraphLines.push(trimmed)
  }

  flushBullet()
  flushParagraph()

  const finalSections = sections
    .filter((section) => section.items.length > 0)
    .map((section) => {
      const hasAnyTitle = section.items.some((item) => item.title.length > 0)
      return {
        ...section,
        layout: hasAnyTitle ? section.layout : 'list',
      }
    })

  if (!summary.length && !finalSections.length) {
    return parseReleaseMarkdown({
      version: cleanedVersion,
      previousVersion: cleanedPrev,
      publishedAt: date,
      markdown: '',
      releaseUrl: resolvedUrl,
    })
  }

  return {
    version: cleanedVersion,
    fromVersion: cleanedPrev,
    toVersion: cleanedVersion,
    date,
    summary,
    sections: finalSections,
    releaseUrl: resolvedUrl || `${REPO_RELEASES_TAG_BASE}${cleanedVersion}`,
  }
}
