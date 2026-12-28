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

代价：启动速度和内存占用不如原生编辑器，超大文件较吃力。第 1 步完成后先测量，若达不到下文的验收线，再考虑改用 WinUI 3。

## 当前进度

页面已完成，可在浏览器中运行。

- 多标签：新建、关闭、切换、中键关闭、未保存标记、关闭前确认。
- 草稿与偏好自动保留，重新打开后恢复。
- 高亮：约 140 种语言按后缀自动匹配，可手动更换；新建的文档默认按 Markdown 上色；批处理（`.bat`、`.cmd`）为自行补充。
- 编码：UTF-8、UTF-8 BOM、UTF-16 LE/BE、GBK，可转换，也可按另一种编码重新读取。
- 换行符：CRLF、LF、CR，保存时沿用原文件的写法。
- Markdown 阅读模式：在标题栏切换“编辑 / 阅读”，或按 `Ctrl+E`；支持表格、任务清单、代码块上色和一键复制。
- 查找替换、自动换行、行号、字号、浅色与深色。

### 代码结构

```text
frontend/
  index.html       页面骨架
  src/
    main.js        入口，只创建各模块并接在一起
    platform.js    页面与系统之间唯一的接口（接入 Go 改这里）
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

## 搬到 Windows

1. 安装 Node.js 24、Go、Git。Windows 11 通常自带 WebView2。
2. 克隆仓库：

   ```powershell
   git clone https://github.com/git-yafaya/foolscap.git
   cd foolscap
   ```

3. 确认页面能运行：

   ```powershell
   cd frontend
   npm install
   npm test
   npm run dev
   ```

4. 安装 Wails v2 并检查环境：

   ```powershell
   go install github.com/wailsapp/wails/v2/cmd/wails@latest
   wails doctor
   ```

第 4 条及以下步骤尚未在 Windows 上验证，命令与配置以 Wails v2 官方文档为准。

## 开发步骤

### 第 1 步：套上窗口

- 在临时目录用 `wails init` 生成 vanilla 模板，把 `main.go`、`app.go`、`go.mod`、`wails.json` 和 `build/` 移到项目根目录，保留现有 `frontend/`。
- 开启无边框窗口。标题栏拖动区和窗口按钮已写好，检测到 Wails 后自动显示。
- 用 `frontend/public/icon.svg` 生成 `build/appicon.png`。

**验收**：窗口可拖动、缩放、贴边、最小化、最大化和关闭；冷启动不超过 1.5 秒；空窗口总内存（含 WebView2 进程）不超过 200 MB。

### 第 2 步：读写真实文件

按 `platform.js` 现有的函数约定，用 Go 实现：

| 函数 | Go 侧要做的事 |
| --- | --- |
| `openFiles` | 系统打开框，返回文件名、路径和字节 |
| `saveFile` | `path` 为空或 `saveAs` 为真时弹出保存框，取消时返回 `null` |
| `load` / `store` | 读写 `%AppData%\Foolscap` 下的 JSON 文件 |

- `openLink` 改用 Wails 的 `BrowserOpenURL`，只允许 `http`、`https` 和 `mailto`。
- 阅读模式中的相对路径图片，由 Go 按 `.md` 文件所在目录读取，只允许图片类型。
- Go 的 `[]byte` 传到页面是 Base64 字符串，需要在 `platform.js` 中转成 `Uint8Array`。
- 保存时先写同目录的临时文件，成功后再替换原文件，中途失败不影响原文件。
- 保存前比对修改时间；文件已被其他程序改动时，先询问用户。
- 恢复草稿时，没有改动的文件应从磁盘重新读取；文件已不存在时提示用户。
- 关闭窗口前，等草稿写完再退出。
- 拖入文件改用 Wails 的拖放事件，以取得真实路径。

**验收**：Go 的保存逻辑有测试；GBK、UTF-16、CRLF 文件打开后直接另存，逐字节一致；强制结束进程后，草稿最多丢失 1 秒内的输入。

### 第 3 步：接入 Windows

- 支持用命令行参数打开文件：`foolscap.exe a.txt`。
- 只运行一个实例，再次打开文件时在现有窗口中新建标签页。
- 安装包注册到“打开方式”。默认程序由用户在系统设置中选择，软件不强行修改。

**验收**：在资源管理器中右键可选择“稿纸”；文件名含中文、空格时能正常打开。

### 第 4 步：真机检查与发布

- 微软拼音等输入法：候选框位置正确，组字时不触发快捷键。
- 屏幕缩放 100%、150%、200%，以及跨屏拖动。
- 快捷键不被 WebView2 占用，重点检查 `Ctrl+N`、`Ctrl+T`、`Ctrl+W`、`Ctrl+F`、`Ctrl+H` 和 `Ctrl+加减号`。
- 打开 1 MB、10 MB、50 MB 文件，记录耗时，据此决定何时关闭高亮或拒绝打开。
- 打包安装程序。未签名的程序可能触发 SmartScreen 警告，发布说明中要写明。

## 已知限制

- 阅读模式暂不显示相对路径的图片，也不能打开指向本地文件的链接；网络图片会直接联网加载。
- 浏览器预览版的保存是下载文件，草稿上限约 5 MB；第 2 步完成后解决。
- 浏览器会占用 `Ctrl+N`、`Ctrl+T`、`Ctrl+W`，预览时请点按钮操作。
- 没有 BOM 的 UTF-16 文件需要手动选择编码，保存后会补上 BOM。
- 混用多种换行符的文件，保存时统一为占多数的一种，打开时会提示。

## 待定

- 是否增加 Big5、Shift_JIS 等编码。
- 开工前试用同类软件 [Notepads](https://github.com/0x7c13/Notepads)，确认差异足够明显。
