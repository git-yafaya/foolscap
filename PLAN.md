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

Windows 桌面端主体（第 1–3 步）及第 4 步自动检查已完成，可执行文件 `build/bin/foolscap.exe` 已在 Windows 11 上构建并通过实测；浏览器预览模式继续保留可用。

- 桌面窗口：Wails v2.17.5 无边框窗口、自定义标题栏与窗口按钮、高分屏清单与图标（`build/appicon.png`、`build/windows/icon.ico`）。
- 文件读写与安全：原始字节读写（编码转换仅在 `core/encoding.js`）、同目录临时文件 + `MoveFileEx` 原子保存、外部修改时间冲突提示与强制覆盖、单文件 100 MB 上限。
- 多标签与草稿：新建、关闭、切换、中键关闭、未保存标记、关闭前等草稿刷写完毕再退出；桌面端持久化至 `%AppData%\Foolscap\drafts.json`，未改动文件从磁盘重读并省略草稿正文，已删除文件给出提示。
- 高亮与大文件：约 140 种语言按后缀自动匹配，可手动更换；新建文档默认按 Markdown 上色；超过 2 MB 自动关闭语法高亮以保持流畅；批处理（`.bat`、`.cmd`）为自行补充。
- 编码与换行符：UTF-8、UTF-8 BOM、UTF-16 LE/BE、GBK，可转换，也可按另一种编码重新读取；CRLF、LF、CR 保存时沿用原文件写法。
- Markdown 阅读模式：在标题栏切换“编辑 / 阅读”，或按 `Ctrl+E`；支持表格、任务清单、代码块上色与一键复制；桌面端支持相对路径本地图片（校验扩展名与文件头，上限 20 MB），外链仅允许 `http`、`https` 与 `mailto`。
- Windows 集成：命令行参数打开（支持中文与空格路径）、单实例唤醒并新建标签页、Wails 原生文件拖放、NSIS 安装脚本注册“打开方式”但不改动默认程序。
- 查找替换、自动换行、行号、字号、浅色与深色；禁用 WebView2 页面缩放，由编辑器统一处理快捷键。

### 代码结构

```text
main.go            Wails 窗口、无边框、拖放与单实例入口
app.go             Go 绑定方法（原始字节读写、原子保存、应用数据、链接与本地图片校验）
atomic_*.go        Windows MoveFileEx 原子替换实现
assets_*.go        桌面构建嵌入 frontend/dist，测试与绑定阶段使用空占位
wails.json         Wails 项目与产物配置
build/             图标、Windows 清单、版本信息与 NSIS 安装脚本（project.nsi、uninstall_pages.nsh）
frontend/
  index.html       页面骨架
  src/
    main.js        入口，只创建各模块并接在一起
    platform.js    页面与系统之间唯一的接口（已接入 Wails，保留浏览器回退）
    core/          数据和规则，不涉及界面
      workspace.js   打开了哪些文档；修改文档的唯一入口，改动后发出事件
      document.js    单个文档：打开、是否有改动、草稿
      encoding.js    字节与文本互转
      languages.js   后缀与语言的对应关系
      highlight.js   代码配色，编辑和阅读共用
    app/           操作流程：命令表、打开保存关闭、草稿、偏好
    editor/        CodeMirror 封装、查找替换、代码块
    views/         界面区域：标签页、状态栏、主菜单、正文与阅读页、快捷键、窗口
    ui/            通用部件：菜单、确认框、提示条、分段选择、复制按钮
    styles/        样式，与 views 和 ui 对应；种子色在 tokens.css
  test/            单元测试和架构测试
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
| 新增后缀 | `core/languages.js` |
| 新增系统功能 | `platform.js` |
| 新增偏好 | `app/preferences.js` 的 `DEFAULTS` |
| 新增界面区域 | `views/` 新建模块，订阅 `workspace` 事件，在 `main.js` 接入 |
| 修改主题 | `styles/tokens.css` |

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

3. 运行 Go 与前端测试：

   ```powershell
   go vet ./...
   go test ./...
   cd frontend
   npm install
   npm test
   npm run build
   ```

4. 开发调试或构建桌面程序（在仓库根目录执行）：

   ```powershell
   & "$(go env GOPATH)\bin\wails.exe" dev
   & "$(go env GOPATH)\bin\wails.exe" build
   ```

   产物位于 `build/bin/foolscap.exe`。如需同时生成安装包，先安装 NSIS（确保 `makensis` 在 `PATH` 中），再运行：

   ```powershell
   & "$(go env GOPATH)\bin\wails.exe" build -nsis
   ```

## 开发步骤

### 第 1 步：套上窗口（已完成）

- 已创建 `main.go`、`app.go`、`go.mod`、`wails.json` 和 `build/` 打包资源，开启无边框窗口与自定义标题栏。
- 已由 `frontend/public/icon.svg` 生成 1024×1024 `build/appicon.png` 及多尺寸 `build/windows/icon.ico`。
- **实测结果**：
  - 窗口属性：无边框、标题 `稿纸`、默认 `1040×720`、`WS_THICKFRAME` / 最小化 / 最大化样式齐全。
  - 冷启动（验收线 ≤ 1.5 秒）：全新 WebView2 配置首次启动 **405 ms**；3 次隔离冷启动 **277 ms / 251 ms / 261 ms**（均值 **263 ms**）。
  - 空窗口内存（验收线 ≤ 200 MB）：任务管理器口径专用工作集（`foolscap.exe` + 6 个 `msedgewebview2.exe` 子进程）**95.46–98.71 MB**（均值 **96.7 MB**）。
  - 可执行文件体积：`build/bin/foolscap.exe` 约 **12.51 MiB**。

### 第 2 步：读写真实文件（已完成）

已按 `platform.js` 约定接入 Go 绑定（`window.go.main.App`），保留浏览器预览回退：

| 函数 | Go 侧实现 |
| --- | --- |
| `openFiles` / `readFileByPath` / `readFilesByPaths` | 系统多选打开框及按路径读取原始字节，上限 100 MB |
| `saveFile` | `path` 为空或 `saveAs` 时弹出保存框；同目录临时文件 + `MoveFileEx` 原子替换；保存前比对 `modTime`，冲突时询问用户 |
| `load` / `store` | 原子读写 `%AppData%\Foolscap\<key>.json`，校验键名防止越界 |
| `openLink` | 仅允许 `http`、`https` 和 `mailto`，调用 `BrowserOpenURL` |
| `readLocalImage` | 按 `.md` 所在目录读取相对路径图片，校验后缀与文件头魔数，上限 20 MB |

- 恢复草稿时，未改动的文件从磁盘重新读取且不在 `drafts.json` 中重复保存正文；文件已不存在时提示并跳过；草稿损坏时安全降级不阻塞启动。
- 关闭窗口前经 `OnBeforeClose` 等待草稿刷写完毕再调用 `ConfirmClose` 退出。
- 拖入文件已接入 Wails `OnFileDrop`（`DisableWebViewDrop: false`，`OnFileDrop(..., false)`）以取得真实路径。
- **实测结果**：`go test`（8 组测试）与 `npm test`（47 项测试，含架构边界检查）全过；UTF-8 / UTF-8 BOM / UTF-16 LE/BE BOM / GBK / CRLF / LF / CR / 0 字节文件 9 组往返逐字节一致；强杀进程保留草稿、重开重读磁盘与缺文件提示均已实机验证。

### 第 3 步：接入 Windows（已完成）

- 已支持命令行参数打开文件（含中文、空格路径）并自动去重过滤选项开关。
- 已接入 `SingleInstanceLock`，再次打开文件时唤醒现有窗口（仅在最小化时还原，避免取消最大化）并在新标签页打开；实测第二实例转发耗时 **22 ms**。
- 已编写 `build/windows/installer/project.nsi` 与 `uninstall_pages.nsh`（均含 UTF-8 BOM 与 `Unicode true`），首次安装默认优先选择首个可用非系统固定磁盘的纯英文目录（如 `D:\Foolscap`，单盘环境回退至 `C:\Program Files\Foolscap`，覆盖安装与 `/D=` 参数保留原路径，目录浏览自动追加 `\Foolscap`），使用 `SHELL_CONTEXT` 注册 `Applications\foolscap.exe` 与 33 种常见文本/代码后缀的 `OpenWithList` 并调用 `SHChangeNotify`，不改动用户默认程序；卸载向导提供运行实例互斥体检测、可选清理 `%AppData%\Foolscap` 草稿偏好与 WebView2 缓存（默认不勾选以保留草稿，静默卸载仅在 `/PURGE` 时清理），并按单文件与非递归 `RMDir` 安全清理安装目录。
- 已在 Windows 11 上通过 NSIS v3.13 与 `wails build -nsis` 编译生成 `build/bin/foolscap-amd64-installer.exe`（约 **6.59 MiB**，`makensis` 零警告，安装与卸载界面中英文文案无乱码）。

### 第 4 步：真机检查与发布（部分完成，待交互手测与安装验证）

- **已完成**：
  - WebView2 快捷键与缩放控制：`IsZoomControlEnabled: false`、`DisablePinchZoom: true`，`shortcuts.js` 拦截 `Ctrl+N/T/W/F/H/=/+/-/0/E/S/Shift+S/O` 并排除 `isComposing` 与 `Alt`。
  - 大文件策略与基准测试：超过 **2 MB** 关闭语法高亮，超过 **100 MB** 拒绝打开。实测（隔离 `APPDATA`、冷启动命令行打开至写入草稿与关闭）：
    - **1 MB**（12,053 行，开启高亮）：JS 解析 **8.2 ms**，端到端开窗落盘 **1074 ms**（含 600 ms 防抖，净耗时约 **474 ms**），专用工作集 **120.55 MB**，关闭 **27 ms**。
    - **10 MB**（120,526 行，关闭高亮）：JS 解析 **59.0 ms**，端到端开窗落盘 **1469 ms**（净耗时约 **869 ms**），专用工作集 **263.17 MB**，关闭 **28 ms**。
    - **50 MB**（602,630 行，关闭高亮）：JS 解析 **302.3 ms**，端到端开窗落盘 **3293 ms**（净耗时约 **2693 ms**），专用工作集 **904.42 MB**，关闭 **37 ms**，未改动文档 `drafts.json` 仅 **276 B**。
  - 安装包构建：已通过 `wails build -nsis` 生成 `build/bin/foolscap-amd64-installer.exe`（`6,914,614 B` / 约 `6.59 MiB`，默认优先非系统固定磁盘纯英文 `Foolscap` 目录，含卸载确认与运行检测向导页、按需清理用户数据及非递归清理 `$INSTDIR`）。
- **待人工验证**：
  - 交互 GUI 手测：标题栏鼠标拖动与 Aero Snap 贴边、100% / 150% / 200% 多屏 DPI 跨屏拖动、微软拼音输入法候选框位置、资源管理器直接拖放文件到窗口。
  - 实机运行 `build/bin/foolscap-amd64-installer.exe` 验证安装流程、右键“打开方式”菜单与卸载向导（运行中拦截提示、默认保留草稿与勾选清理 `%AppData%\Foolscap`）；未签名程序可能触发 SmartScreen 警告，发布说明中须写明。

## 已知限制

- 阅读模式不支持打开指向本地文件的链接；网络图片会直接联网加载；桌面端相对路径本地图片仅支持常见图片格式且单张不超过 20 MB，浏览器预览版仍不加载相对路径本地图片。
- 浏览器预览版的保存是下载文件，草稿受 `localStorage` 约 5 MB 上限限制，且 `Ctrl+N`、`Ctrl+T`、`Ctrl+W` 会被浏览器占用；桌面端已改为原子写盘与 `%AppData%\Foolscap` 持久化，不受此限。
- 桌面端单文件上限 100 MB；超过 2 MB 的文件为保证编辑流畅会自动关闭语法高亮。
- 没有 BOM 的 UTF-16 文件需要手动选择编码，保存后会补上 BOM。
- 混用多种换行符的文件，保存时统一为占多数的一种，打开时会提示。
- 未签名的 Windows 可执行文件与安装包可能触发 SmartScreen 警告。

## 待定

- 是否增加 Big5、Shift_JIS 等编码。
- 开工前试用同类软件 [Notepads](https://github.com/0x7c13/Notepads)，确认差异足够明显。
