# 稿纸（Foolscap）协作说明

本文件是所有 AI 助手和开发者的共同入口。`CLAUDE.md` 直接引用本文件，规则只改这里。

## 项目现状

面向 Windows 的纸墨风文本与 Markdown 编辑器，现已迭代至 **`v0.8.9`** 并在 Windows 11 上验证发布（浏览器预览模式继续保留可用）：

- **桌面外壳与文件安全**：Wails v2（v2.17.5）无边框窗口、`MoveFileEx` 原子读写、窗口获焦外部修改自动同步（`StatFiles`）与保存冲突检测、`%AppData%\Foolscap` 草稿（含次窗口独立草稿、两阶段确认交接与孤儿回收 `AckHandoff` / `AckOrphanDraft`、光标/滚动/阅读页码恢复及主菜单“恢复上次会话”开关）、`StoreLockMutex` 跨进程原子增量合并偏好与红笔标注（`PatchPreferences` / `PatchAnnotationsStore` + `annotations.json` 损坏备份与读错保护）及最近打开持久化、无损编码覆盖 `UTF-8`（含 BOM）/ `UTF-16 LE/BE` / `GBK` / `Big5` / `Shift_JIS`、按语言自动匹配保存后缀与安全原子重命名（校准 140 余种语言）、100 MiB 大文件秒级加载与保存（>256 KB 经 Wails 二进制流桥接 `/__foolscap_blob/` 64 KB 流式直读与 `/__foolscap_upload/` 零 Base64 直传，配零正则换行探测、64 KB 编码预检、分块 `toText` 文档树与低内存分块 `Ctrl+F` 查找，>2 MB 关闭高亮与装饰并释放原始字节、>16M 字符跳过草稿缓存、>100 MiB 拒绝打开）、命令行与单实例前台弹出激活（`AllowSetForegroundWindow` + `BringMainWindowToFront`）、与 `tabMode` 解耦的 `PrimaryWindowMutex` 与 `RunningInstanceMutex` 多窗口运行态识别、资源管理器高亮定位（`SHOpenFolderAndSelectItems`）、右上角窗口置顶与标题栏双击最大化 / 三击就近贴靠半屏。
- **编辑效率与全文件阅读**：细粒度代码高亮、类 iA Writer 的 Markdown 静态微渲染（`H1`–`H6` 独立色相与字号阶梯、语法符号柔化退后、中文粗体/斜体与已完成任务样式）、编辑区 `Ctrl+Click` 直接打开 Markdown/裸网址/本地 `.html#锚点` 与 `.pdf#page=N` 链接（含悬停手型下划线提示且不误触多光标）、智能输入辅助（括号/反引号补全与选区包裹、三层中文输入法防冲突保护与“自动补全括号”开关、三反引号围栏闭合、选区粘贴 URL 两步撤销转链接、任务清单回车续写）、非侵入式红笔校对与批注（`Ctrl+R` 划线 / `Ctrl+Shift+R` 更改与备注 / 顶部红笔按钮 `#redpen` 与划词浮条 / 「划线 · 更改 · 备注」三种模式与一键采纳更改 / 状态栏 `红笔 N` 列表跳转，编辑与阅读双模式同步、未存盘草稿亦可保留、独立存于 `%AppData%\Foolscap\annotations.json` 不改动原文件）、`Ctrl+G` 跳转到行、多标签栏内实时跟手拖拽排序 / 拖出窗口以透明悬浮标签随光标移动并支持跨窗口拖回合并（单标签拖出移位）或右键“在新窗口中打开” / `Ctrl+Shift+T` 恢复关闭标签，以及单标签模式（标题栏完整显示文件名、一窗一档）；全文件常驻阅读模式（`Ctrl+E`，超 300 KB 大文件自动按页瞬时渲染），支持 Markdown 排版、点击勾选任务回写源码、相对路径本地图片、点击本地相对/`file://` 链接（`.md`/文本站内打开并跳 `#章节`、`.html` 浏览器打开保留 `#锚点` 或 `Ctrl+Click` 看源码、`.pdf#page=N` 与图片/Office/音视频系统打开并拦截可执行程序）、代码只读高亮、纯文本居中阅读及 `Ctrl+P` 白底黑字分页打印（分页阅读支持选“仅当前页 / 全部内容”）。
- **主题、字体与菜单**：5 套内置浅/深纸墨主题与自定义三色调色盘（`--paper`、`--ink`、`--accent`）；左上角主菜单分为文件 / 查找与校对 / 视图与设置 / 关于 4 组，含“最近打开 ›”（顶部置“恢复关闭的标签页”）、“红笔 ›”、“显示 ›”（字体 / 字号 / 外观 / 主题 / 标签页多单模式 / 自动换行 / 显示行号）与“设置 ›”（自动补全括号 / 恢复上次会话 / “快捷键…”全功能自定义按键弹窗，支持改键、清除、恢复默认、冲突检测与基础编辑键保护）及自绘下拉框；支持 4 款免费商用 `SIL OFL 1.1` 开源字体经国内免代理多镜像确认后按需下载并离线缓存，以及“自定义字体…”中英双槽独立混搭（`unicode-range` 隔离）与本地 `.ttf`/`.otf`/`.woff2` 导入；“关于…”弹窗集中呈现版本信息、应用内 GitHub Releases 自动更新与结构化“更新内容”视图。
- **打包、安装与 CI**：Go 原生无边框安装与卸载程序（`pwsh -File build/windows/build_installer.ps1`，无需 NSIS；适配 Windows 11 系统深色模式、交互式识别既有安装版本与偏好、磁盘可用空间预检、运行警告自动消退、多行错误自适应横幅、光标所在屏居中、路径框 `Ctrl+C` 复制及按需安全清理更新日志 `update.log` 并保留非空目录；默认仅注册“打开方式”，支持可选关联与 `/DEFAULT` 静默开关、受保护 NTFS 权限、跨账号卸载识别、`--wait-pid`/`--relaunch` 静默升级与 `PreviousVersion` 追踪，以及可选 `-SignThumbprint` / `-SignPfxPath` 3 阶段 Authenticode 代码签名），并配备 `.github/workflows/ci.yml` 自动测试与打包流水线。

**下一步**：获取受信任 CA 代码签名证书并接入 `build_installer.ps1` 3 阶段签名以消除 Windows SmartScreen 首次运行提示，以及持续的多屏 DPI 缩放与微软拼音输入法交互回归检查。

技术路线已确定为 Wails v2 + 现有页面：第 1 步实测冷启动均值 263 ms（≤ 1.5 s）、空窗口专用工作集均值 96.7 MB（≤ 200 MB），均达验收线。

## 开工前

1. 阅读 [docs/PLAN.md](docs/PLAN.md)：目标、代码结构、依赖方向、“新增功能改哪里”、约定、各步骤的验收标准、实测数据与已知限制。
2. 确认后端和前端测试全部通过，再开始改动。

```powershell
go vet ./...
go test ./...
cd frontend
npm install
npm test
npm run dev
```

浏览器预览打开终端里显示的网址，末尾加 `?frame` 可看到窗口按钮。不要直接双击 `index.html`，那样样式和脚本不会加载。如需单独校验 100 MiB 大文件打开与查找的严格性能预算，可在 `frontend` 下运行 `npm run test:perf`。

在 Windows 上开发或打包桌面程序（仓库根目录执行）：

```powershell
& "$(go env GOPATH)\bin\wails.exe" dev
& "$(go env GOPATH)\bin\wails.exe" build
```

需要打包安装程序时（无需安装 NSIS），在仓库根目录运行 `pwsh -File build/windows/build_installer.ps1`（若 `build/bin/foolscap.exe` 已是最新，可追加 `-SkipWailsBuild`）。

## 不可违反的规则

这些规则关系到用户文件的安全和架构边界，完整说明见 `docs/PLAN.md` 的“必须守住的约定”。

- 宁可报错，也不写坏文件。编码无法识别的文件只读；字符存不下时中止保存。
- 编码转换只在 `core/encoding.js` 进行，Go 只读写原始字节。
- 页面调用系统功能一律经过 `platform.js`。接入 Go 时改这个文件，保持现有函数的参数和返回值不变。
- 修改文档一律经过 `workspace.update`，不直接给文档赋值。
- Markdown 必须经过 `renderMarkdown` 过滤后才能显示。
- 依赖方向与入口体积（`main.js ≤ 220` 行）由 `test/architecture.test.js` 检查。测试失败时调整代码，不要放宽规则来通过测试。

## 容易踩的坑

- **编辑区刷新顺序**：重建编辑状态后，必须先 `show` 再 `loadLanguage`。顺序反了，旧内容会覆盖新内容，换编码后正文不刷新。
- **代码块、红笔标注及所有编辑区 Markdown 装饰底色/边线都必须半透明**：使用 `color-mix(in oklab, transparent, ...)`，因为 CodeMirror 选区画在文字下层，不透明底色会盖住选区。
- **复制按钮**：空代码块和未写结尾的代码块不显示按钮，避免清空剪贴板或误复制后文。
- **快捷键与智能补全**：全局快捷键（`views/shortcuts.js`）动态读取 `preferences.keybindings`，需排除 `isComposing` 与 `AltGraph`（`dialog.shortcuts-dialog[open]` 录键时直接放行，并保护 `Ctrl+C/V/X/Z/Y/A` 基础编辑键）；`editor/smart-input.js` 的括号自动补全保留单字符判定、`compositionend` 30 ms 保护窗与关闭符吞并，避免干扰中文输入法与 AltGr 键盘。
- **阅读模式打印**：进入阅读模式时 `#editor` 设的是 `inert` 而非 `hidden`，`styles/print.css` 必须同时隐藏 `#editor[inert]` 以免重复打印源码。
- **浏览器预览的限制**：保存是下载文件；`Ctrl+N`、`Ctrl+T`、`Ctrl+W` 会被浏览器占用。
- **测试范围**：自动测试覆盖数据、流程和架构，不覆盖界面操作。改动 `editor/`、`views/`、`ui/` 后，必须实际运行并操作一遍。

## 代码

- 注释用简洁中文：文件开头一句说明职责，函数上方一句说明作用，其余只解释“为什么”。
- 一个模块只做一件事。优先沿用已有的函数和写法，不提前做用不到的抽象。
- 不吞错误：界面触发的操作用 `guard` 包装，其他情况带上下文抛出。
- 不留死代码和调试打印；有含义的数字提成常量。
- 涉及分支、解析、安全或写入文件的逻辑，至少配一个测试。
- 新增依赖前，先向用户说明加什么、为什么。

## 界面

- 保持简洁，只放必要的元素，不加装饰性文案。出错提示、空状态和无障碍标签必须保留。
- 主题只有 `--paper`、`--ink`、`--accent` 三个种子色，其他颜色用 `color-mix(in oklab, …)` 推导。
- 不使用浏览器默认的蓝色高亮和原生 `<select>`；键盘焦点保留中性色细环。
- 同级切换用滑动，跨层级用淡入淡出；系统开启“减弱动态效果”时全部关闭。
- 界面文案用书面中文和全角标点，只写用户需要知道的结果。

## Git

- 完成一个完整可用的改动后可以提交；**推送、打标签和发布 Release 必须等用户明确要求**。
- 提交信息用中文，加 Conventional Commits 前缀，一行写清改了什么、为什么。例：`fix: 修复换编码后正文不刷新`。
- 提交信息和 PR 中不加 AI 署名。
- 提交前查看 diff，不提交密钥、`.env`、大文件和无关改动。
- 未经用户要求，不强制推送、不 `reset --hard`、不删除分支。

## 完成的标准

1. `go vet ./...`、`go test ./...`、前端 `npm test` 和 `npm run build` 全部通过；涉及桌面端改动时额外确认 `wails build` 通过。
2. 对照 `docs/PLAN.md` 中该步骤的验收标准逐条检查。
3. 更新 `docs/PLAN.md` 的进度；安装方式、命令或配置有变化时，同步更新 `README.md` 和 `README_en.md`。
4. 如实说明验证了什么、没有验证什么；失败时附上报错。
