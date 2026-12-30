# 稿纸（Foolscap）开发计划

## 目标

一款 Windows 文本编辑器：打开就能写，界面安静，代码有高亮，常见后缀都能认，并且不会损坏用户的文件。

- 外观参考 GNOME 文本编辑器：标题栏与标签页合一，几乎没有工具栏，未保存的草稿自动保留。
- 功能参考 CotEditor：状态栏直接显示并切换语言、编码和换行符。

**第一版不做**：插件、AI、文件树、终端、自动补全、多窗口、界面多语言。

## 技术方案

| 部分 | 选择 | 理由 |
| --- | --- | --- |
| 外壳 | Wails v2（Go + WebView2） | 直接复用现有页面，安装包小 |
| 编辑区 | CodeMirror 6 | 高亮、查找、撤销和输入法支持成熟 |
| 界面 | 原生 JavaScript + CSS，Vite 打包 | 界面简单，不需要框架 |

代价：启动速度和内存占用不如原生编辑器，超大文件较吃力。第 1 步实测均达验收线（冷启动均值为 263 ms、空窗口专用工作集均值为 96.7 MB），继续沿用 Wails v2 方案。

## 当前进度

Windows 桌面端主体（第 1–3 步）及第 4 步自动检查已完成，可执行文件 `build/bin/foolscap.exe` 已在 Windows 11 上构建并通过实测，并已在 [GitHub Releases](https://github.com/git-yafaya/foolscap/releases) 发布 `v0.1.0`–`v0.8.9` 预编译 Windows x64 安装包；浏览器预览模式继续保留可用。

- 桌面窗口：Wails v2.17.5 无边框窗口、自定义标题栏（左上角“打开 / 菜单”与多标签栏或单标签完整文件名 `#doc-title` 合一、右上角红笔按钮 `#redpen`、“编辑 / 阅读”切换、置顶按钮 `#pin` 与窗口按钮）、外部打开文件自动前台弹出激活（`AllowSetForegroundWindow` + Win32 `BringMainWindowToFront` 并聚焦编辑区）、标题栏空白处双击最大化 / 三击就近贴靠左或右半屏（还原最大化并按 DWM 扩展边框内缩补偿）、多窗口独立运行、与 `tabMode` 解耦的 `PrimaryWindowMutex` 主窗口互斥锁（运行时热切多/单标签仍保持单实例转发且仅唯一主窗口持有 `drafts.json`）与 `RunningInstanceMutex` 跨窗口运行态检测、高分屏清单与图标（`build/appicon.png`、`build/windows/icon.ico`）。
- 文件读写与安全：原始字节读写（编码转换仅在 `core/encoding.js`）、超过 256 KB 的文件经 Wails 内部二进制流桥接（`GET /__foolscap_blob/<token>` 64 KB 缓冲区流式直读免百兆 Go 堆占用，`POST /__foolscap_upload/<token>` 大上传释放后防抖 `debug.FreeOSMemory()`）直传免 Base64 JSON IPC 膨胀、同目录临时文件 + `MoveFileEx` 原子保存、按当前语言自动匹配保存后缀（未命名文档 `Ctrl+S` 与另存为预填规范后缀，已保存文件手动切换语言后保存可一键安全重命名并校验同名覆盖）、切回窗口批量检查外部修改（`StatFiles`，未改动静默热重载、已改动单次询问保留或重载）、外部修改时间冲突提示与强制覆盖、单文件 100 MiB 上限；多窗口共享的偏好与红笔标注经 Win32 `StoreLockMutex` 跨进程原子增量合并（`PatchPreferences` / `PatchAnnotationsStore`），`annotations.json` 损坏时自动备份至 `annotations.corrupt-<时间戳>.json` 且读错时暂停写入保护原数据；超过 1600 万字符的已修改大文件跳过自动草稿 JSON 序列化并提醒及时保存。
- 多标签、单标签与草稿：新建、关闭、切换、中键关闭、栏内实时跟手水平拖拽排序（`translateX` 零跳动换位）、跨窗口标签拖出与停靠回并（脱离标签栏显示原生 Win32 透明悬浮标签随光标移动、悬停其他多标签窗口时绘制精确插入线、松手按插槽回并停靠或按物理 DPI 坐标撕离为独立新窗口、单标签窗口脱离拖回或直接随光标移动，通过两阶段原子 handoff 无损传递含未保存正文/视图位置/未存盘红笔在内的完整草稿并经 `AckHandoff` 确认清理）、右键上下文菜单（在新窗口中打开、关闭其他、复制文件路径、资源管理器高亮定位 `RevealInExplorer`）、`Ctrl+Shift+T` 恢复已关闭标签与主菜单“最近打开 ›”历史记录；支持在“显示 → 标签页”中切换**多标签 / 单标签**模式（单标签隐藏标签栏直接完整显示文件名并采用“一窗一档”策略，切至单标签时自动将非当前非空标签拆分为独立窗口）；主菜单提供“恢复上次会话”开关（默认开启自动保留草稿、标签页、光标/滚动位置与阅读页码，以及未存盘草稿的红笔标注；关闭后退出时对未保存更改弹出“不保存 / 取消 / 保存”确认并清空草稿，下次启动全新空白，应用内更新重启仍一次性保留现场）；主窗口草稿持久化至 `%AppData%\Foolscap\drafts.json`，次窗口独立落盘至 `drafts_<sessionId>.json`，异常退出的孤儿草稿与超 30 秒滞留 handoff 经 `ReadOrphanDrafts` 非破坏读回并在落盘确认后调用 `AckOrphanDraft` 清理。
- 高亮、智能输入与大文件：约 140 种语言按后缀自动匹配，可手动更换；细粒度区分函数、属性/特性、控制流与声明关键字、正则与转义序列、装饰器/宏、`self` 与运算符；新建文档默认按 Markdown 上色，编辑区采用类 iA Writer 静态微渲染（始终保留并柔化 `#`/`**`/`*`/`~~` 等语法符号，提供 `H1`–`H6` 六级递增字号、独立配色与 `#` 标记胶囊及一/二级标题底线、清晰的中文粗体/斜体/粗斜体与删除线、半透明行内代码胶囊、已完成 `[x]` 任务柔化、内嵌 HTML 标签、引用左竖线与表格分色，全部由三色种子经 OKLab `color-mix` 推导并在 10 套内置主题上满足 ≥ 4.5:1 对比度）；支持括号/反引号补全与选区包裹（含三层中文输入法防冲突保护及主菜单“自动补全括号”实时开关）、三反引号围栏自动闭合、选区粘贴 URL 两步撤销转 `[文字](链接)`、任务清单回车续写及 `Ctrl+G` 跳转到行弹窗；针对最大 100 MiB 大文件采用零正则换行探测、`Uint8Array.includes(0)` 与 64 KB 前置编码预检、分块 `toText` 文档树构建、在 `openSession` 预装配所有扩展槽位并在 `show`/字体就绪后触发 `requestMeasure()` 确保软换行行号槽精准对齐，超过 2 MB 自动关闭语法高亮、括号/选区匹配与 Markdown 装饰并按需释放原始 `doc.bytes`（超过 5 MB 且平均行长超 20,000 字时自适应关闭软换行），并配备 `WeakMap` 零滞留缓存与低内存大文件检索（无大小写字形查询走原生快路径、超 1 MB 输入防抖、匹配计数缓存与 15 ms 时间预算、超 2 MB 128 KB 分块查找与 `F3` 跳转），实现秒级加载、查找、保存与关闭后内存彻底释放；批处理（`.bat`、`.cmd`）为自行补充。
- 编码与换行符：UTF-8、UTF-8 BOM、UTF-16 LE/BE、GBK、Big5、Shift_JIS（零依赖懒加载查表无损编码，字符无法表示时中止保存），可转换，也可按另一种编码重新读取；CRLF、LF、CR 保存时沿用原文件写法。
- 全文件阅读与打印模式：标题栏常驻“编辑 / 阅读”切换，或按 `Ctrl+E`，支持所有文档类型：Markdown 排版阅读（6 级标题层级、表格、可直接勾选回写源码的任务清单、代码块上色与一键复制、CRLF Frontmatter 剥离、重名标题 `#slug-1` 锚点、桌面端相对路径本地图片及点击本地相对/`file://` 链接按类型打开：文本/代码在标签页打开并支持 `#heading` 跳转，`.html`/`.htm`/`.xhtml` 普通点击在系统浏览器打开并保留 `#锚点`、`Ctrl+Click` 在稿纸中编辑源码，`.pdf`/图片/Office/音视频由系统对应程序打开并保留 `#page=N` 页码，拦截 UNC 网络共享、设备路径与可执行程序/快捷方式；编辑区亦支持 `Ctrl+Click` 直接跳转各类链接且不影响空白处多光标）、代码文件居中只读高亮阅读（含一键复制与 2 MB 上限保护）、纯文本安静居中阅读；超过 300 KB（最大 100 MiB）的大文件自动切换至按 120 KB 字符偏移对齐行边界的即时分页阅读（免全量 `.toString()` 与百万节点阻塞，提供顶部/底部页码栏翻页与输入跳转，并支持红笔标注跨页定位）；在阅读模式下切换状态栏语言可即时重渲染，外链仅允许 `http`、`https` 与 `mailto`；支持 `Ctrl+P` 白底黑字多页打印与导出 PDF，分页阅读文档打印时弹出范围选择框（可选“仅当前页”或“全部内容”，选择全部内容时临时完整渲染并打印后精准还原原页码与滚动位置，超 500 万字符提示仅打印当前页或拆分文件）。
- 非侵入式红笔校对与批注：支持「划线（`mark`）/ 更改（`replace`）/ 备注（`note`）」三种校对模式与一键**采纳更改**（回写编辑区且支持 `Ctrl+Z` 撤销）；选中文字可通过划词快捷浮条（`[划线 | 更改 | 备注]`）、顶部标题栏红笔按钮 `#redpen`、右键菜单或 `Ctrl+R`（红笔划线）/ `Ctrl+Shift+R`（更改与备注）快速标记，状态栏 `红笔 N` 与主菜单“红笔标注列表…”支持按行号跳转、采纳更改、编辑、删除与清空；编辑区装饰全程采用 OKLab 半透明底色与下划线不遮挡选区并随编辑自动映射偏移，阅读模式经独立模块 `views/reader-annotations.js` 以 DOM `TreeWalker` 渲染 `<mark class="redpen-mark">`；未存盘草稿的红笔标注随草稿持久化并在首次存盘时无缝迁移，已保存文件的标注经跨进程原子合并存于 `%AppData%\Foolscap\annotations.json` 并随保存/重命名自动迁移与重新锚定，绝不改动或污染原 `.txt` / `.md` 文件。
- Windows 集成与 CI：命令行参数打开（支持中文与空格路径）、单实例唤醒并新建标签页、Wails 原生文件拖放、资源管理器定位（`SHOpenFolderAndSelectItems`）、Go 原生无边框安装与卸载程序（默认仅注册“打开方式”不改动默认程序，另提供可选勾选项与静默开关 `/DEFAULT` 将常见文本与 Markdown 文件设为默认程序，卸载时自动恢复原关联；支持 `--wait-pid=<PID>` 与 `--relaunch` 供应用内静默更新衔接，升级时在卸载注册表记录 `PreviousVersion` 配合前端首次启动自动展示版本更新内容，零外部打包工具依赖）；内置 GitHub Releases 自动更新（代理失败直连回退、下载地址白名单与 SHA-256 校验、UAC 提权安装、更新前刷写草稿），以及“关于…”弹窗集中呈现版本、运行环境与更新控制（含结构化“更新内容”弹窗）；仓库内置 `.github/workflows/ci.yml` 在 `windows-latest` 上自动执行 Go/前端测试、Wails 构建与原生安装包打包。
- 查找替换、自动换行、行号、字号、浅色与深色、内置纸墨主题（稿纸、象牙白、宣纸、月白、净白）与自定义三色调色盘（`--paper`、`--ink`、`--accent`）；左上角主菜单精简为文件 / 查找与校对 / 视图与设置 / 关于 4 组，将“恢复关闭的标签页”并入“最近打开 ›”顶部，红笔操作收拢至“红笔 ›”，“字体 / 字号 / 外观 / 主题 / 标签页（多标签 · 单标签）/ 自动换行 / 显示行号”收拢至“显示 ›”二级浮层面板（自绘下拉框、分段选择与即时开关，零原生 `<select>`），“自动补全括号 / 恢复上次会话 / 快捷键…”收拢至“设置 ›”二级浮层；提供“快捷键…”全功能自定义按键设置（支持所有命令搜索与自由改键、清除或恢复默认，支持 `Ctrl` / `Alt` 组合与 `F1`–`F12`、冲突替换确认、基础编辑键 `Ctrl+C/V/X/Z/Y/A` 保护，主菜单与按钮提示实时同步并经 `preferences.keybindings` 跨进程持久化）；支持 4 款免费商用开源字体（`SIL OFL 1.1`：霞鹜文楷等宽、霞鹜新致宋、JetBrains Mono、IBM Plex Mono）经确认后通过国内免代理多镜像按需下载并离线缓存在 `%AppData%\Foolscap\fonts\`（安装包零字体膨胀），以及“自定义字体…”双标签弹窗分别搭配中文字体与英文字体（基于 `unicode-range` 中英文分离、实时混排预览、搜索本机已安装字体与导入本地 `.ttf` / `.otf` / `.woff2` 字体）；禁用 WebView2 页面缩放，由编辑器统一处理快捷键。

### 代码结构

```text
.github/workflows/ GitHub Actions Windows CI（Go/前端测试、Wails 与原生安装包打包）
main.go            Wails 窗口、无边框、二进制流 Handler、拖放与单实例入口
wails.json         Wails 项目与产物配置
build/             图标、Windows 清单、版本信息与原生安装包构建脚本（build_installer.ps1）
docs/              开发计划（PLAN.md）与界面截图
cmd/
  installer/       Go 原生无边框安装程序入口、zlib 内嵌载荷（embedpayload 标签）与构建辅助工具
  uninstaller/     Go 原生无边框卸载程序入口（支持 %TEMP% 副本重拉起与 /S /PURGE 静默卸载）
internal/
  desktop/         桌面端 Go 绑定方法（app.go / atomic_windows.go / atomic_other.go：原始字节与批量容错读写、符号链接保留与 ReplaceFileW / MoveFileEx 原子保存、支持 UNC 的 StatFiles、应用数据、链接与本地图片校验、置顶状态；blob_bridge.go：>256 KB 一次性令牌 64 KB 流式直读与上传桥接、防抖 FreeOSMemory；session.go：PrimaryWindowMutex 角色判定 ResolveWindowRole、两阶段 GetWindowSession / AckHandoff / ReadOrphanDrafts / AckOrphanDraft 与新窗口派生；store_merge.go：StoreLockMutex 跨进程原子增量合并 PatchPreferences / PatchAnnotationsStore 与 LoadPreferencesStore / LoadDraftsStore / LoadAnnotationsStore 损坏备份保护；window_windows.go / window_other.go：DWM 边框补偿半屏贴靠、SHOpenFolderAndSelectItems 资源管理器定位与提权启动安装；tab_drag_windows.go / tab_drag_other.go：Win32 分层透明悬浮标签、GetCursorPos 实时跟随、Z 序目标标签栏探测与 WM_COPYDATA 跨窗口停靠；update.go / proxy.go / proxy_windows.go / proxy_other.go：GitHub Releases 版本检查、Windows 系统代理读取与代理失败直连回退、SHA-256 校验更新；fonts.go / fonts_windows.go / fonts_other.go：系统字体枚举、按需开源字体下载缓存与本地字体导入）
  setup/           纯 Go 安装/卸载核心（磁盘探测、互斥体检测、waitpid_windows.go 进程退出等待与既有安装偏好探测、WebView2 引导、快捷方式、注册表与 COFF .syso 生成）
  setupui/         纯 Go Win32 + DWM + GDI+ 无边框绿格稿纸卡片界面与 COM 目录选择器
frontend/
  assets_*.go      桌面构建嵌入 frontend/dist，测试与绑定阶段使用空占位
  index.html       页面骨架
  src/
    main.js        入口，只创建各模块并接在一起（架构测试限制 ≤ 220 行）
    platform.js    页面与系统之间唯一的接口（已接入 Wails、二进制流直传、跨进程原子合并与两阶段草稿确认，保留浏览器回退）
    core/          数据和规则，不涉及界面
      workspace.js   打开了哪些文档；修改文档的唯一入口，改动后发出事件
      paths.js       Windows 盘符与 UNC 网络共享路径规范化、路径比较与 RAW_BYTES_RELEASE_THRESHOLD 单一真相源
      document.js    单个文档：打开（含分块 toText 文档树构建）、光标与阅读位置、未存盘草稿红笔标注、是否有改动、草稿
      encoding.js    字节与文本互转（UTF-8 / UTF-16 / GBK / Big5 / Shift_JIS，零正则换行探测与 64 KB 预检）
      annotations.js 非侵入式红笔校对（划线/更改/备注）、共享 findAnnotationAt、上下文锚定与大文件免全量拼接重锚
      keybindings.js 全功能自定义快捷键规范化、按键捕获、冲突检测与基础编辑键保护
      languages.js   后缀与语言的对应关系及默认保存后缀
      highlight.js   代码配色，编辑和阅读共用
      themes.js      内置纸墨主题、自定义三色校验与对比度计算
      fonts.js       内置免费商用开源字体目录、双槽字体栈构造与偏好校验
      markdown-tasks.js GFM 任务清单安全回写（跳过 Frontmatter 与代码块）
      changelog.js   版本比较、内置更新日志与 Release Markdown 结构化解析
    app/           操作流程：命令表、打开保存关闭与外部同步、草稿（含独立 view_state 视图位置恢复、两阶段确认与大文件草稿保护）、红笔标注协调与生命周期（annotations.js）、红笔标注持久化与跨进程增量合并存储（annotations-store.js）、红笔交互与采纳控制器（red-pen-controller.js）、偏好（跨进程增量合并）、自动更新（updater.js）、字体管理（fonts.js）
    editor/        CodeMirror 封装、查找替换（WeakMap 缓存与低内存分块检索）、代码块、Markdown 视口语法装饰（markdown-decorations.js）、编辑区 Ctrl+Click 链接悬停与跳转（links.js）、红笔校对装饰/替换徽章与偏移映射（red-pen.js）、智能输入辅助（smart-input.js）
    views/         界面区域：标签页（拖拽与右键菜单）、状态栏、主菜单、调色盘、跳转到行弹窗（goto-line.js）、红笔校对与列表弹窗（annotations.js）、阅读模式红笔渲染与划词映射（reader-annotations.js）、划词快捷浮条（redpen-toolbar.js）、自定义字体弹窗（font-dialog.js）、快捷键设置弹窗（shortcuts-dialog.js）、关于弹窗（about.js）、更新内容弹窗（release-notes.js）、编辑/阅读共享链接分发器（link-handler.js）、正文与阅读页、快捷键（动态 keybindings 分发）、窗口
    ui/            通用部件：菜单与二级浮层（menu.js）、自绘下拉框（select.js）、确认框、提示条、分段选择、复制按钮
    styles/        样式，与 views 和 ui 对应（含 red-pen.css、annotations.css、shortcuts-dialog.css 与 print.css 分页打印）；种子色在 tokens.css
  test/            单元测试和架构测试（含依赖方向与 main.js ≤ 220 行守卫）
```

依赖方向（`test/architecture.test.js` 会检查，违反即失败）：

| 目录 | 可以依赖 |
| --- | --- |
| `core` | 只有自己 |
| `app` | `core` |
| `ui` | 只有自己 |
| `editor`、`views` | `core`、`ui` |
| `platform.js` | 无 |
| `main.js` | 全部 |

文档变化时，`workspace` 发出事件，标签页、状态栏、编辑区和草稿各自更新，彼此不直接调用。

### 新增功能改哪里

| 要做的事 | 改动位置 |
| --- | --- |
| 新增命令或快捷键 | `app/commands.js`；要放进主菜单，再加到 `views/main-menu.js` 的 `LAYOUT` |
| 新增后缀或默认保存后缀 | `core/languages.js`（`EXTRA_EXTENSIONS` 与 `PREFERRED_EXTENSIONS`） |
| 新增系统功能 | `platform.js` |
| 新增偏好 | `app/preferences.js` 的 `DEFAULTS` |
| 新增界面区域 | `views/` 新建模块，订阅 `workspace` 事件，在 `main.js` 接入 |
| 修改或新增主题 | `core/themes.js`（预设三色与对比度校验）、`styles/tokens.css`（`--paper`、`--ink`、`--accent` 种子色）、`views/palette.js`（自定义三色调色盘） |
| 新增或调整推荐开源字体 | `core/fonts.js`、`internal/desktop/fonts.go`（下载白名单与多镜像源）、`views/font-dialog.js` |
| 发布新版本与更新公告 | `internal/setup/constants.go`、`wails.json`、`frontend/package.json`（及 `package-lock.json`）、`build/windows/build_installer.ps1`、`core/changelog.js`、`NOTICE.md` |

### 必须守住的约定

1. **编码只在 `core/encoding.js` 处理。** Go 只读写原始字节，不转换文本。
2. **宁可报错，也不写坏文件。** 编码无法识别时只读；字符存不下时中止保存。
3. **页面不直接调用系统功能**，一律经过 `platform.js`。
4. **Markdown 必须先过滤再显示。** 页面能调用 Go 读写文件，未经过滤的脚本等于拿到了这些权限；不得绕过 `renderMarkdown`。
5. **颜色从 `--paper`、`--ink`、`--accent` 推导**，不逐个手调；正文与代码颜色的对比度不低于 4.5。
6. **修改文档一律经过 `workspace.update`**，不直接给文档赋值，否则界面和草稿不会更新。

## Windows 开发与构建

以下流程已在 Windows 11（Go 1.26.5、Node.js 24.18.0、WebView2 159、Wails v2.17.5）验证通过。

1. 安装 Node.js 24、Go、Git。Windows 11 通常自带 WebView2。
2. 克隆仓库并安装 Wails v2 CLI：

   ```powershell
   git clone https://github.com/git-yafaya/foolscap.git
   cd foolscap
   go install github.com/wailsapp/wails/v2/cmd/wails@latest
   & "$(go env GOPATH)\bin\wails.exe" doctor
   ```

3. 运行 Go 与前端测试（如需在本地校验 100 MiB 大文件严格性能上限，可额外运行 `npm run test:perf`）：

   ```powershell
   go vet ./...
   go test ./...
   cd frontend
   npm install
   npm test
   npm run test:perf
   npm run build
   ```

4. 开发调试或构建桌面程序（在仓库根目录执行）：

   ```powershell
   & "$(go env GOPATH)\bin\wails.exe" dev
   & "$(go env GOPATH)\bin\wails.exe" build
   ```

   产物位于 `build/bin/foolscap.exe`。如需构建自包含的 Windows 原生安装程序（无需安装 NSIS），在仓库根目录运行：

   ```powershell
   pwsh -File build/windows/build_installer.ps1
   ```

   脚本会依次构建主程序、生成带图标与 `PerMonitorV2` / `requireAdministrator` 清单的 `.syso` 资源、编译 `uninstall.exe`、以 zlib 最高压缩率打包内嵌载荷并输出 `build/bin/foolscap-amd64-installer.exe`，结束后自动清理临时 `.syso` 与暂存载荷。若 `build/bin/foolscap.exe` 已是最新，可追加 `-SkipWailsBuild`；如需对主程序、卸载程序与最终安装包执行 3 阶段 Authenticode 代码签名，可传入 `-SignThumbprint` 或 `-SignPfxPath`（可选 `-SignPfxPassword` 与 `-TimestampUrl`，也可通过 `FOOLSCAP_SIGN_THUMBPRINT` / `FOOLSCAP_SIGN_PFX` / `FOOLSCAP_SIGN_PASSWORD` 环境变量提供）。

## 开发步骤

### 第 1 步：套上窗口（已完成）

- 已创建 `main.go`、`internal/desktop/app.go`（原根目录 `app.go`）、`go.mod`、`wails.json` 和 `build/` 打包资源，开启无边框窗口与自定义标题栏。
- 已由 `frontend/public/icon.svg` 生成 1024×1024 `build/appicon.png` 及多尺寸 `build/windows/icon.ico`。
- **实测结果**：
  - 窗口属性：无边框、标题 `稿纸`、默认 `1040×720`、`WS_THICKFRAME` / 最小化 / 最大化样式齐全。
  - 冷启动（验收线 ≤ 1.5 秒）：全新 WebView2 配置首次启动 **405 ms**；3 次隔离冷启动 **277 ms / 251 ms / 261 ms**（均值 **263 ms**）。
  - 空窗口内存（验收线 ≤ 200 MB）：任务管理器口径专用工作集（`foolscap.exe` + 6 个 `msedgewebview2.exe` 子进程）**95.46–98.71 MB**（均值 **96.7 MB**）。
  - 可执行文件体积：`build/bin/foolscap.exe` 约 **12.51 MiB**。

### 第 2 步：读写真实文件（已完成）

已按 `platform.js` 约定接入 Go 绑定（`window.go.desktop.App`，兼容 `window.go.main.App`），保留浏览器预览回退：

| 函数 | Go 侧实现 |
| --- | --- |
| `openFiles` / `openFilesBatch` / `readFileByPath` / `readFilesByPaths` / `readFilesByPathsBatch` / `consumeStartupFilesBatch` / `statFiles` | 系统多选打开框、按路径单个或容错批量读取原始字节（上限 100 MiB；超过 256 KB 时返回一次性 32 位十六进制 `BlobToken` 经 `GET /__foolscap_blob/<token>` 以 64 KB 缓冲流式直读）及窗口获焦批量 `StatFiles` 外部修改与删除检测（支持 UNC 共享路径） |
| `revealInExplorer` | 通过 Win32 COM `SHOpenFolderAndSelectItems` 在资源管理器中安全高亮定位当前本地文件（拦截 UNC/设备路径与目录） |
| `saveFile` | `path` 为空或 `saveAs` 时弹出带当前后缀过滤器的保存框；超过 256 KB 时经 `PrepareUploadBlob` + `POST /__foolscap_upload/<token>` 二进制直传免 Base64 膨胀（大上传释放后防抖 `debug.FreeOSMemory()`）；写入既有目标时保留符号链接指向并优先以 `ReplaceFileW`（新文件回退 `MoveFileEx`）原子替换以保留 NTFS 权限；保存前比对 `modTime`，冲突时询问用户；支持 `renameTo` / `destExists` / `overwriteDest` 零丢数原子重命名保存并回报旧文件删除失败状态 |
| `load` / `store` / `loadPreferencesStore` / `loadDraftsStore` / `patchPreferences` / `loadAnnotationsStore` / `patchAnnotationsStore` | 原子读写 `%AppData%\Foolscap\<key>.json`（校验键名防止越界）；多窗口共享的偏好与红笔标注经 Win32 `StoreLockMutex` 跨进程原子增量合并（支持 `recentFiles` / `keybindings` 原子补丁与按标注 ID `itemPatches` 合并），`loadPreferencesStore` / `loadDraftsStore` / `loadAnnotationsStore` 对损坏 JSON 自动备份至 `*.corrupt-<时间戳>.json`，读取失败时拒绝静默覆盖 |
| `openLink` | 仅允许 `http`、`https` 和 `mailto`，调用 `BrowserOpenURL` |
| `resolveLocalLink` / `openLocalLink` | 解析并按文件类型打开本地相对与 `file://` 链接：拦截 UNC/设备路径与可执行程序/快捷方式；文本与代码类返回 `{ action: 'editor', path }` 在标签页打开，`.html`/`.htm`/`.xhtml` 普通点击交由默认浏览器打开并保留 `#锚点`/`?query`（`preferEditor: true` 则作为源码在稿纸打开），`.pdf`/图片/Office/音视频按系统关联或浏览器/PDF 阅读器打开并保留 `#page=N`；保留 `resolveLocalLink` 向后兼容 |
| `readLocalImage` | 按 `.md` 所在目录读取相对路径图片，校验后缀与文件头魔数，上限 20 MB |
| `setAlwaysOnTop` / `rememberWindowSide` / `snapNearestHalf` / `bringWindowToFront` | 切换窗口置顶状态；记录双击前窗口偏向并在三击时还原最大化、补偿 DWM 透明边框后贴靠左/右半屏；外部打开或新开窗口时通过 Win32 API 前台弹出激活 |
| `getWindowSession` / `ackHandoff` / `readOrphanDrafts` / `ackOrphanDraft` / `removeStore` / `spawnNewWindow` / `spawnWindowWithDraft` | 读取次窗口会话、`handoffToken` 与非破坏孤儿草稿列表，待前端 `drafts.flush()` 落盘成功后再两阶段确认删除（超 30 秒滞留 handoff 亦可自动回收）；移除草稿键及按坐标派生新窗口（支持单标签一窗一档与标签撕离无损传递未保存草稿） |
| `startTabDrag` / `setTabDragDetached` / `endTabDrag` / `onTabDragHover` / `onAcceptTab` | 跨窗口实时标签拖拽与停靠回并：Win32 `UpdateLayeredWindow` 透明悬浮标签随 `GetCursorPos` 物理坐标移动、Z 序与同可执行文件校验的目标标签栏命中探测、`WM_COPYDATA` 悬停插入线（`foolscap:tab-drag-hover`）与两阶段 handoff 停靠事件（`foolscap:accept-tab`），支持单标签窗口移位（`moved_self`）、跨窗口停靠（`docked`）与物理 DPI 定位新开窗口（`torn_off`） |
| `getAppVersion` / `getPreviousVersion` / `checkForUpdate` / `downloadUpdate` / `applyDownloadedUpdate` / `downloadAndApplyUpdate` | 查询当前版本、安装程序记录的升级前版本与 GitHub Releases 最新版（优先环境变量代理，其次读取 Windows 系统代理设置，代理失败直连回退）；支持两步拆分的下载校验（唯一临时文件、SHA-256 校验、同版本取消 UAC 后复用缓存免重下）与提权安装（携带当前安装目录与 UAC 属主窗口句柄，取消不清空缓存；保留旧 `downloadAndApplyUpdate` 兼容接口） |
| `listSystemFonts` / `getFontsState` / `downloadManagedFont` / `loadCachedFont` / `importLocalFont` / `removeImportedFont` | 经 Win32 `EnumFontFamiliesExW` 枚举本机字体；按白名单流式下载（支持多镜像快速切源与空闲断流超时）并魔数校验 4 款 `SIL OFL 1.1` 开源字体至 `%AppData%\Foolscap\fonts\` 离线缓存；支持本地 `.ttf`/`.otf`/`.woff2` 导入与移除 |

- 恢复草稿时，未改动的文件从磁盘重新读取且不在 `drafts.json` 中重复保存正文；文件已不存在时提示并跳过；草稿损坏时安全降级不阻塞启动。
- 关闭窗口前经 `OnBeforeClose` 等待草稿刷写完毕再调用 `ConfirmClose` 退出。
- 拖入文件已接入 Wails `OnFileDrop`（`DisableWebViewDrop: false`，`OnFileDrop(..., false)`）以取得真实路径。
- **实测结果**：`go test`（8 组测试）与 `npm test`（47 项测试，含架构边界检查）全过；UTF-8 / UTF-8 BOM / UTF-16 LE/BE BOM / GBK / CRLF / LF / CR / 0 字节文件 9 组往返逐字节一致；强杀进程保留草稿、重开重读磁盘与缺文件提示均已实机验证。

### 第 3 步：接入 Windows（已完成）

- 已支持命令行参数打开文件（含中文、空格路径）并自动去重过滤选项开关。
- 已接入 `SingleInstanceLock`，再次打开文件时唤醒现有窗口（仅在最小化时还原，避免取消最大化）并在新标签页打开；实测第二实例转发耗时 **22 ms**。
- 已用纯 Go 原生无边框安装与卸载程序完全替代 NSIS（零外部打包工具依赖、安装阶段不依赖 WebView2）：
  - **安装与卸载核心（`internal/setup/`）**：首次安装默认优先选择首个可用非系统固定磁盘的纯英文目录（如 `D:\Foolscap`，单盘环境回退至 `C:\Program Files\Foolscap`，覆盖安装保留原路径，目录浏览与 `/D=` 参数在末级非 `Foolscap` 且非已注册原安装目录时均自动追加 `\Foolscap`，安装入口前置拦截盘符根与 UNC 根路径避免误收紧共享目录权限）；支持 `/S`、`/D=`、`/DEFAULT`、`/PURGE` 以及供应用内更新衔接的 `--wait-pid=<PID>`、`--relaunch` 命令行开关（静默升级时经 `WaitForAppExit` 等待主进程与单实例互斥体释放，并通过 `DetectExistingInstallPreferences` 自动保留已有快捷方式与文件关联偏好；`--relaunch` 模式安装失败时弹出中文错误提示并在旧程序仍存在时尝试重拉起）；通过单实例互斥体拦截运行中主程序；自动检查并按需引导 WebView2；原子写入 `foolscap.exe` 与 `uninstall.exe`；通过 COM `IShellLinkW` 创建开始菜单与可选桌面快捷方式；默认注册 `HKLM\Software\Classes\Applications\foolscap.exe` 与 33 种常见文本/代码后缀的 `OpenWithList` 并调用 `SHChangeNotify`，不改动用户默认程序；若勾选“设为默认程序”（或静默安装传入 `/DEFAULT`），则额外注册 `Foolscap.Document` ProgID、Windows 默认应用 `Capabilities` 及 11 种安全文本/Markdown/配置后缀（不含 `.html`/`.bat`/`.cmd`/`.ps1`/`.sh`），备份既有默认关联并在卸载时自动恢复，若系统 `UserChoice` 保护生效则在安装完成页提供“默认应用设置…”快捷跳转；卸载程序在交互模式下自动复制到 `%TEMP%` 重拉起并在退出时延迟自删（静默卸载延迟自删），可选清理 `%AppData%\Foolscap` 草稿偏好与 `%AppData%\foolscap.exe` WebView2 缓存（默认不勾选以保留草稿），并仅删除自身文件后非递归 `os.Remove` 清理安装目录；内置纯 Go AMD64 COFF `.syso` 生成器嵌入多尺寸 `icon.ico`、`PerMonitorV2` + `requireAdministrator` 清单与 `VS_VERSIONINFO`。
  - **无边框绿格稿纸界面（`internal/setupui/`）**：基于 Win32 + DWM 圆角阴影 + 双缓冲 GDI+ 抗锯齿渲染（480×388 逻辑像素，支持 Per-Monitor DPI v2 与 `WM_DPICHANGED`，无闪烁）、严格复用 `tokens.css` 绿格稿纸色板与 `icon.svg` 矢量图标、调用现代 COM `IFileOpenDialog` 目录选择器并支持完整键盘导航。
  - **构建产物（`cmd/installer/`、`cmd/uninstaller/`、`build/windows/build_installer.ps1`）**：已通过 `pwsh -File build/windows/build_installer.ps1` 在 Windows 11 上构建生成 `build/bin/foolscap-amd64-installer.exe`（`13,600,256 B` / 约 **12.97 MiB**，内嵌 zlib 压缩的 `foolscap.exe` 与 `uninstall.exe`，并在构建结束自动清理临时 `.syso` 与暂存载荷；无 `embedpayload` 标签时使用空占位，保证全新克隆下 `go vet ./...` 与 `go test ./...` 直接通过）。

### 第 4 步：真机检查与发布（部分完成，待交互手测与安装验证）

- **已完成**：
  - WebView2 快捷键与缩放控制：`IsZoomControlEnabled: false`、`DisablePinchZoom: true`，`shortcuts.js` 动态读取 `preferences.keybindings` 分发所有命令快捷键（支持 `Ctrl` / `Alt` 组合与 `F1`–`F12`，排除 `isComposing` 与 `AltGraph`，录键弹窗打开时放行按键）。
  - 大文件策略与基准测试：超过 **2 MB** 关闭语法高亮，超过 **100 MB** 拒绝打开。实测（隔离 `APPDATA`、冷启动命令行打开至写入草稿与关闭）：
    - **1 MB**（12,053 行，开启高亮）：JS 解析 **8.2 ms**，端到端开窗落盘 **1074 ms**（含 600 ms 防抖，净耗时约 **474 ms**），专用工作集 **120.55 MB**，关闭 **27 ms**。
    - **10 MB**（120,526 行，关闭高亮）：JS 解析 **59.0 ms**，端到端开窗落盘 **1469 ms**（净耗时约 **869 ms**），专用工作集 **263.17 MB**，关闭 **28 ms**。
    - **50 MB**（602,630 行，关闭高亮）：JS 解析 **302.3 ms**，端到端开窗落盘 **3293 ms**（净耗时约 **2693 ms**），专用工作集 **904.42 MB**，关闭 **37 ms**，未改动文档 `drafts.json` 仅 **276 B**。
  - 安装包构建：已通过 `pwsh -File build/windows/build_installer.ps1` 生成 Go 原生无边框绿格稿纸安装程序 `build/bin/foolscap-amd64-installer.exe`（`13,600,256 B` / 约 `12.97 MiB`，无需 NSIS，默认优先非系统固定磁盘纯英文 `Foolscap` 目录，默认仅注册“打开方式”并提供可选勾选或 `/DEFAULT` 静默开关设为常见文本与 Markdown 默认程序及卸载备份恢复，含无边框卸载确认与运行检测页面、默认保留草稿并支持按需清理 `%AppData%\Foolscap`、非递归清理安装目录）。
  - 桌面交互、主题下拉与自动更新打磨：新增右上角窗口置顶按钮（`#pin`）、标题栏空白处双击最大化与三击就近贴靠左/右半屏（`internal/desktop/window_windows.go`）、GitHub Releases 应用内自动更新（`frontend/src/app/updater.js` + `internal/desktop/update.go` + 安装程序 `--wait-pid`/`--relaunch` 与 `PreviousVersion` 注册表追踪）、细粒度代码高亮与 Markdown 编辑区类 iA Writer 静态微渲染（`core/highlight.js` + `editor/markdown-decorations.js`）、全文件阅读模式（Markdown 排版 / 代码只读高亮 / 纯文本居中阅读，支持本地文件链接跳转 `ResolveLocalLink` + `views/content.js`）、按语言自动匹配保存后缀与安全重命名（`core/languages.js` + `app/files.js` + `SaveFile` 原子重命名）与 CRLF Frontmatter / 重名锚点 / 右键链接保护 / 语言搜索裁切等细节修复、精简左上角主菜单（置于“打开”按钮右侧，“字体 / 字号 / 外观 / 主题”收拢为向右展开的二级“显示”浮层面板与 `ui/select.js` 自绘下拉框，零原生 `<select>`）、国内免代理多镜像按需下载 `SIL OFL 1.1` 开源字体与“自定义字体…”中英双槽独立搭配弹窗（`unicode-range` 中英分离、`internal/desktop/fonts*.go` + `core/fonts.js` + `app/fonts.js` + `views/font-dialog.js`），以及“关于…”弹窗（`views/about.js`）与结构化“更新内容”弹窗（`core/changelog.js` + `views/release-notes.js`，跨版本升级后首次启动自动展示）。
  - 编辑效率、编码与 CI 扩展：新增 `Ctrl+Shift+T` 恢复已关闭标签页与“最近打开 ›”子菜单、`Ctrl+G` 跳转到行弹窗（点击状态栏行列亦可直达）、标签页拖拽排序与右键菜单（关闭其他/复制路径/资源管理器定位）、Markdown 阅读模式直接点击勾选任务回写源码（`core/markdown-tasks.js`）与 `Ctrl+P` 白底黑字多页打印（`styles/print.css`）、窗口获焦自动同步外部文件改动（`StatFiles`）、无损 `Big5` / `Shift_JIS` 编码支持、智能输入辅助与三层中文输入法防冲突 / `自动补全括号` 菜单开关（`editor/smart-input.js`），以及 `.github/workflows/ci.yml` Windows CI 自动测试与安装包构建流水线。
  - 多窗口、标签撕离、前台激活与会话开关：外部打开文件通过 `AllowSetForegroundWindow` + Win32 `BringMainWindowToFront` 直接前台弹出激活并聚焦编辑区；多标签支持垂直拖出标题栏或右键“在新窗口中打开”经原子 handoff 无损单开新窗口；“显示 → 标签页”新增多标签 / 单标签切换（单标签隐藏标签栏直接完整显示文件名 `#doc-title`、一窗一档新开独立窗口，配合 `RunningInstanceMutex` 与进程快照确保安装/卸载及应用内更新准确识别所有运行窗口）；主菜单新增“恢复上次会话”开关（`restoreSession`，关闭后退出逐一提示保存或放弃未保存更改并清除会话草稿、下次启动全新空白，仅应用内自动更新一次性保留重启现场）。
  - 100 MiB 大文件秒级引擎、即时分页阅读与非侵入式红笔标注：新增 Wails `AssetServer.Handler` 二进制流桥接（`internal/desktop/blob_bridge.go`，超过 256 KB 经一次性令牌 `GET /__foolscap_blob/` 64 KB 流式读盘与 `POST /__foolscap_upload/` 零 Base64 直传）、`core/encoding.js` 零正则换行探测与 64 KB 前置编码预检、`core/document.js` 分块 `toText` 文档树构建、`editor/editor.js` 超过 2 MB 关闭重型扩展、`editor/search.js` 低内存大文件查找（`WeakMap` 零滞留缓存、无大小写字形快路径、超 1 MB 防抖、匹配缓存与 15 ms 计数预算、超 2 MB 128 KB 分块查找及 `F3` 快速跳转）、`views/markdown.js` / `views/content.js` 超过 300 KB 大文件即时分页阅读（`120 KB` 按行对齐免全量 `.toString()`，含页码栏跳转）、`app/drafts.js` 1600 万字符脏草稿保护，以及 `ui/menu.js` 修复调整字号引起背景编辑区滚动误关“显示”二级浮层的问题；同步新增非侵入式红笔标注与批注（`core/annotations.js`、`app/annotations.js`、`editor/red-pen.js`、`views/annotations.js`、`styles/red-pen.css`、`styles/annotations.css`），标注独立存储于 `%AppData%\Foolscap\annotations.json` 不改动原文件。
  - 红笔 v2 校对升级、全功能自定义快捷键与 Issues `#9`–`#17` 系统加固：快捷键调整为 `Ctrl+R`（红笔划线）/ `Ctrl+Shift+R`（更改与备注），新增标题栏红笔按钮（`#redpen`）、划词快捷浮条（`views/redpen-toolbar.js`）及「划线 / 更改 / 备注」三种校对模式与一键采纳更改（支持 `Ctrl+Z` 撤销）；新增全功能自定义快捷键（`core/keybindings.js`、`views/shortcuts-dialog.js`、`styles/shortcuts-dialog.css` 与动态 `views/shortcuts.js`，经主菜单“快捷键…”自由改键、清除或一键恢复默认，含冲突检测、`Ctrl+C/V/X/Z/Y/A` 保护及菜单/按钮提示实时同步，`selectNextOccurrence` 并入命令表统一管理）；未存盘草稿同步持久化 `draftAnnotations` 并随首次保存迁移（`#15`）；分页阅读按 `Ctrl+P` 弹窗选择“仅当前页 / 全部内容”（超 500 万字符保护，`#16`）；草稿记录并恢复编辑区光标、滚动位置与阅读页码，同时修复 100 MiB 软换行行号槽对齐（`#9`）；新增 Win32 `StoreLockMutex` 跨进程原子增量合并存储（`internal/desktop/store_merge.go`，`PatchPreferences` / `PatchAnnotationsStore`）与 `annotations.json` 损坏备份/读错保护（`#10`–`#11`）；handoff 与孤儿草稿改为落盘后两阶段确认删除（`AckHandoff` / `AckOrphanDraft`，`#12`）；引入与 `tabMode` 解耦的 `PrimaryWindowMutex`（`ResolveWindowRole`，`#13`）；抽离 `core/paths.js`、`views/reader-annotations.js` 与 `createRedPenController` 并加入 `main.js ≤ 220` 行架构守卫（`#14`）；`blob_bridge.go` 注入确定性释放定时器消除防抖测试抖动（`#17`）。
  - GitHub Releases 发布：已按版本顺序在 [GitHub Releases](https://github.com/git-yafaya/foolscap/releases) 发布预编译 Windows x64 安装包（发布说明均附 SmartScreen 提示与安装包 SHA-256 校验值）：
    - [`v0.1.0`](https://github.com/git-yafaya/foolscap/releases/tag/v0.1.0)：`foolscap-0.1.0-amd64-installer.exe`（13,599,232 B / 约 12.97 MiB）。
    - [`v0.2.0`](https://github.com/git-yafaya/foolscap/releases/tag/v0.2.0)：`foolscap-0.2.0-amd64-installer.exe`（13,603,840 B / 约 12.97 MiB，新增 5 套内置纸墨主题与自定义三色调色盘）。
    - [`v0.3.0`](https://github.com/git-yafaya/foolscap/releases/tag/v0.3.0)：`foolscap-0.3.0-amd64-installer.exe`（13,728,768 B / 约 13.09 MiB，新增主菜单自绘主题下拉框、「更新内容」双列卡片视图、窗口置顶与双击最大化/三击半屏贴靠、GitHub Releases 应用内自动更新，以及安装权限与跨账号卸载安全加固）。
    - [`v0.4.0`](https://github.com/git-yafaya/foolscap/releases/tag/v0.4.0)：`foolscap-0.4.0-amd64-installer.exe`（13,810,176 B / 约 13.17 MiB，新增类 iA Writer Markdown 静态微渲染与 H1–H6 六级配色、精细代码高亮、国内免代理多镜像按需下载 SIL OFL 1.1 字体与自定义字体弹窗、全局常驻阅读模式、桌面本地文件链接与 `#章节` 跳转、左上角主菜单与「显示」浮层、「关于」弹窗及跨版本升级自动展示更新内容）。
    - [`v0.5.0`](https://github.com/git-yafaya/foolscap/releases/tag/v0.5.0)：`foolscap-0.5.0-amd64-installer.exe`（13,814,272 B / 约 13.17 MiB，新增中英双字体自由混搭与 `unicode-range` 隔离、140 余种语言保存后缀自动匹配与安全原子重命名、语言搜索框滚动裁切修复及中英文 README 与 2×2 图集重塑）。
    - [`v0.6.0`](https://github.com/git-yafaya/foolscap/releases/tag/v0.6.0)：`foolscap-0.6.0-amd64-installer.exe`（13,830,656 B / 约 13.19 MiB，新增智能输入辅助与三层中文输入法防冲突保护、标签页拖拽与右键菜单、`Ctrl+Shift+T` 恢复标签与最近打开、`Ctrl+G` 跳转到行、阅读模式直接勾选任务与 `Ctrl+P` 分页打印、窗口获焦外部修改同步、无损 `Big5` / `Shift_JIS` 编解码及 GitHub Actions Windows CI 流水线）。
    - [`v0.6.1`](https://github.com/git-yafaya/foolscap/releases/tag/v0.6.1)：`foolscap-0.6.1-amd64-installer.exe`（13,831,168 B / 约 13.19 MiB，开源许可证切换为 GNU GPL v3.0，修复 Windows 8.3 短路径临时目录快捷方式测试并接入 CI 状态徽章）。
    - [`v0.6.2`](https://github.com/git-yafaya/foolscap/releases/tag/v0.6.2)：`foolscap-0.6.2-amd64-installer.exe`（13,838,848 B / 约 13.20 MiB，修复慢速网络下载总时长封顶改为 30 秒断流超时、应用内更新失败提示与自动重开恢复，以及 `/D=` 自动补齐 `\Foolscap` 与盘符/UNC 根目录保护，关闭 Issues `#6`–`#8`）。
    - [`v0.7.0`](https://github.com/git-yafaya/foolscap/releases/tag/v0.7.0)：`foolscap-0.7.0-amd64-installer.exe`（13,888,000 B / 约 13.24 MiB，新增非侵入式红笔标注与批注、100 MiB 大文件 `64 KB` 二进制流秒开/低内存分块查找/瞬时分页阅读与零滞留内存释放、单标签/多标签切换与标签拖出新窗口、主菜单「恢复上次会话」开关、外部打开文件置顶弹出及菜单/卸载细节修复）。
    - [`v0.8.0`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.0)：`foolscap-0.8.0-amd64-installer.exe`（13,912,064 B / 约 13.27 MiB，新增红笔 v2「划线 · 更改 · 备注」全流程与顶部/划词入口、`Ctrl+R` / `Ctrl+Shift+R` 与一键采纳更改、全量自定义快捷键设置弹窗，并加固多窗口跨进程原子合并存储、两阶段草稿交接、未存盘红笔持久化、100 MiB 折行行号对齐、光标/滚动/页码续读记忆及分页打印范围选择，关闭 Issues `#9`–`#17`）。
    - [`v0.8.1`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.1)：`foolscap-0.8.1-amd64-installer.exe`（13,957,632 B / 约 13.31 MiB，全面修复多窗口细粒度合并与配置/草稿损坏备份、符号链接与 NTFS 权限保留、UNC 探测与系统代理、红笔防丢与单事务撤销、多字重字体、轻量 `view_state` 续读、Markdown 阅读勾选/分页/打印与智能输入等 35 项问题，关闭 Issues `#18`–`#52`）。
    - [`v0.8.2`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.2)：`foolscap-0.8.2-amd64-installer.exe`（14,009,344 B / 约 13.36 MiB，加固应用内自动更新瞬态锁重试、两阶段刷盘/提权与 UAC 置顶避让、移动目录自动识别、脱权重启与 `update.log`，并修复 `ReplaceFileW` 故障数据保护、另存为覆盖冲突、红笔撤销防丢、阅读跨格式选区定位与 Windows UNC 路径统一及 `app/annotations-store.js` 拆分，关闭 Issues `#53`–`#57`）。
    - [`v0.8.3`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.3)：`foolscap-0.8.3-amd64-installer.exe`（14,010,880 B / 约 13.36 MiB，重构主菜单为文件 / 查找与校对 / 视图与设置 / 关于 4 组 14 行无滚动条布局，新增「红笔 ›」「设置 ›」并将「自动换行」「显示行号」整合进「显示 ›」面板，打磨多子菜单悬停/斜穿/防误关与矮窗自适应滚动，并补全全局动态快捷键提示与「快捷键…」自定义绑定）。
    - [`v0.8.4`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.4)：`foolscap-0.8.4-amd64-installer.exe`（14,103,552 B / 约 13.45 MiB，新增编辑模式 `Ctrl+Click` 打开链接与本地 `.html#锚点` 浏览器渲染 / `.pdf#page=N` 跳页及媒体文件外部打开，并升级原生安装与卸载向导的 Windows 11 深色适配、覆盖升级识别、磁盘空间预检、运行警告自动消退、多行错误自适应、光标屏居中、路径复制及 `%LOCALAPPDATA%\Foolscap` 彻底清理）。
    - [`v0.8.5`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.5)：`foolscap-0.8.5-amd64-installer.exe`（14,106,112 B / 约 13.45 MiB，修复 WebView2 下 `FontFace` 字体名重复引号导致开源与导入字体回退系统字体的问题，修复阅读模式边界重复文本定位（`#58`）与卸载日志精确清理（`#60`），拆分本机严格性能基准 `npm run test:perf`（`#59`），并优化 Windows CI 缓存与 Go 并发构建速度、消除发布标签重复运行）。
    - [`v0.8.6`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.6)：`foolscap-0.8.6-amd64-installer.exe`（14,111,232 B / 约 13.46 MiB，合并 PR `#61` 重绘应用图标为折角稿纸风格，同步统一程序与任务栏图标、「关于稿纸」与「更新内容」弹窗及 Windows 11 浅/深色原生安装与卸载向导视觉呈现）。
    - [`v0.8.7`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.7)：`foolscap-0.8.7-amd64-installer.exe`（14,127,616 B / 约 13.47 MiB，合并 PR `#62` 并补全斜体尾标点与全新安装关联刷新优化：启动时正文先行显示不再等待字体加载、>256 KB 缓存字体改走二进制流直传并支持多会话文件并发恢复，修复阅读模式重复文字红笔定位与采纳更改位置及跨图片选区提示，完善编辑区加粗/斜体/删除线/表格与外侧尾标点裸网址 `Ctrl+Click` 识别，支持重新安装取消勾选桌面快捷方式/打开方式/默认程序时即时清理既有注册项且全新安装不触发多余关联刷新）。
    - [`v0.8.8`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.8)：`foolscap-0.8.8-amd64-installer.exe`（14,127,104 B / 约 13.47 MiB，合并 PR `#63` 修复 `#45` 后续问题：Markdown 模式下仅含数字加点或右括号且无尾随空格的行按 `Enter` 不再被清空并保留外层引用/列表续写，按 `Backspace` 改为逐字删除且保留带空格列表与引用标记原有退格行为）。
    - [`v0.8.9`](https://github.com/git-yafaya/foolscap/releases/tag/v0.8.9)（最新）：`foolscap-0.8.9-amd64-installer.exe`（14,179,328 B / 约 13.52 MiB，支持标签栏内 60fps 实时跟手拖拽排序与 `Esc` 取消、拖出窗口时 Win32 分层透明纸墨悬浮标签随 `GetCursorPos` 物理坐标跨屏移动并精准落窗/单标签移位，以及经 `WM_COPYDATA` 与两阶段原子 handoff 跨窗口拖回停靠指定位置并实时显示插入指示线，无损保留未保存正文、编码、视图位置与草稿红笔标注且最后标签合入后源窗口自动关闭）。
- **待人工验证**：
  - 交互 GUI 手测：标题栏鼠标拖动与 Aero Snap 贴边、100% / 150% / 200% 多屏 DPI 跨屏拖动、微软拼音输入法候选框位置、资源管理器直接拖放文件到窗口。
  - 实机运行 `build/bin/foolscap-amd64-installer.exe` 验证安装流程、右键“打开方式”菜单、可选设为默认程序（含系统默认应用设置跳转与卸载恢复）与卸载向导（运行中拦截提示、默认保留草稿与勾选清理 `%AppData%\Foolscap`）；未签名程序可能触发 SmartScreen 警告，发布说明与 README 已写明。

## 已知限制

- 阅读模式下桌面端支持在标签页中打开本地相对路径与 `file://` 文本/Markdown 链接（自动拦截 UNC 网络共享、设备路径、目录及可执行/二进制文件），浏览器预览版仍不支持打开本地文件链接；网络图片会直接联网加载；桌面端相对路径本地图片仅支持常见图片格式且单张不超过 20 MB，浏览器预览版仍不加载相对路径本地图片。
- 浏览器预览版的保存是下载文件，草稿受 `localStorage` 约 5 MB 上限限制，且 `Ctrl+N`、`Ctrl+T`、`Ctrl+W` 会被浏览器占用；桌面端已改为原子写盘与 `%AppData%\Foolscap` 持久化，不受此限。
- 桌面端单文件上限 100 MiB；超过 2 MB 的文件为保证编辑流畅会自动关闭语法高亮与重型装饰，超过 1600 万字符的已修改大文件不写入自动草稿缓存（关闭前仍会提醒保存）；分页阅读模式下选择“打印全部内容”上限为 500 万字符（超限提示仅打印当前页或拆分文件）。
- 没有 BOM 的 UTF-16 文件需要手动选择编码，保存后会补上 BOM。
- 混用多种换行符的文件，保存时统一为占多数的一种，打开时会提示。
- 未签名的 Windows 可执行文件与安装包可能触发 SmartScreen 警告。

## 待定

- 接入正式受信任的代码签名证书，消除 Windows SmartScreen 首次运行提示。
