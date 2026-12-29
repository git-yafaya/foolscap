<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="稿纸图标">

# 稿纸 Foolscap

中文 | [English](README_en.md) | [更新公告](NOTICE.md)

[![Release](https://img.shields.io/github/v/release/git-yafaya/foolscap)](https://github.com/git-yafaya/foolscap/releases/latest)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20%28x64%29-2f7a5c)
[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="稿纸界面：默认稿纸主题下的 Markdown 分层语法高亮、代码块与窗口置顶按钮">

</div>

面向 Windows 的安静文本编辑器：打开就能写，界面克制，常见语言和编码都能认，不损坏原文件。

## 下载与安装

支持 64 位 Windows 10 和 Windows 11。前往 [GitHub Releases](https://github.com/git-yafaya/foolscap/releases/latest) 下载 `foolscap-<版本号>-amd64-installer.exe` 并运行。

安装程序默认仅注册右键“打开方式”，不改动系统默认程序；如有需要，可在安装时勾选将常见文本与 Markdown 文件设为默认程序（卸载时自动恢复原关联）。可在“关于”弹窗内检查更新、浏览结构化“更新内容”并一键静默升级，覆盖安装会保留现有草稿与偏好。

> 安装包暂未代码签名。首次运行时如遇 Windows SmartScreen 提示，点击“更多信息”，再点击“仍要运行”。

## 特性

- **分层语法高亮与全文件阅读模式**：按后缀识别约 140 种语言，细粒度区分函数、属性与特性、控制流与声明关键字、正则转义、装饰器与运算符；Markdown 编辑模式采用类 iA Writer 静态微渲染——始终保留并柔化语法符号，为 `H1`–`H6` 提供 6 级递增字号、独立配色与 `#` 标记胶囊（含一/二级标题底线），并清晰区分中文粗体、斜体、粗斜体、删除线、半透明行内代码胶囊、已完成任务柔化、内嵌 HTML 标签、引用左竖线与 GFM 表格表头。按 `Ctrl+E` 或点击标题栏可在任意文件上切换**阅读模式**——Markdown 呈现排版阅读视图（支持相对路径本地图片及点击本地相对/`file://` 文件链接与 `#标题` 锚点跳转），代码文件呈现居中只读高亮视图（含一键复制），纯文本呈现安静的居中正文视图。
- **清爽菜单与「显示」浮层**：标题栏与标签页合一，无繁杂工具栏；左上角主菜单将“字体 / 字号 / 外观 / 主题”收拢为二级“显示”浮层，内置稿纸、象牙白、宣纸、月白、净白 5 套浅/深双模纸墨主题，通过自绘下拉框即时切换，亦支持自定义纸色、墨色与点缀色并实时校验对比度。
- **按需开源字体与自定义字体**：安装包不捆绑大体积字体以保持轻量；“显示 → 字体”提供 4 款免费商用开源字体（`SIL OFL 1.1`：霞鹜文楷等宽、霞鹜新致宋、JetBrains Mono、IBM Plex Mono），选用时经确认后按需下载并缓存至 `%AppData%\Foolscap\fonts\` 供离线使用；点击“自定义字体…”可搜索并实时预览本机已安装字体，或导入本地 `.ttf` / `.otf` / `.woff2` 字体文件。
- **文件安全与本地数据**：超过 2 MB 大文件在编辑与阅读模式下均自动跳过语法高亮以保持流畅；状态栏支持搜索语言、转换或重新读取 `UTF-8`（含 BOM）/ `UTF-16 LE/BE` / `GBK` 及切换 `CRLF` / `LF` / `CR`。编码无法识别时只读保护，字符存不下时中止写入，外部修改保存前主动提醒，草稿自动留存在 `%AppData%\Foolscap`。
- **顺手的桌面集成与「关于 / 更新内容」**：支持右上角窗口置顶、标题栏双击最大化 / 三击就近贴靠左或右半屏、中键关闭标签页、滚轮横向滚动标签栏、拖放文件打开与单实例快速唤醒；“关于…”弹窗集中呈现版本与数据目录、自动检查更新开关、手动检查更新与结构化双列“更新内容”视图（跨版本升级后首次启动自动展示）。

| 象牙白 · 阅读模式与“显示”浮层 | 深色模式 · Python 代码高亮 |
| :---: | :---: |
| <img src="docs/theme-ivory.jpg" alt="象牙白浅色主题下的 Markdown 阅读模式，同时展开左上角主菜单、含字体字号外观主题的“显示”浮层面板与自绘主题下拉列表"> | <img src="docs/theme-dark.jpg" alt="深色模式下的 Python 代码高亮"> |

| 关于稿纸 · 版本与自动更新 | 更新内容 · 结构化双列卡片 |
| :---: | :---: |
| <img src="docs/about-updates.jpg" alt="关于稿纸弹窗：展示版本信息、数据目录、项目链接、自动检查更新开关以及更新内容与检查更新按钮"> | <img src="docs/whats-new.jpg" alt="结构化更新内容弹窗：展示版本过渡卡片、升级提示与双列新功能卡片"> |

## 快捷键与窗口操作

| 操作 | 快捷键 / 手势 |
| --- | --- |
| 新建标签页 | `Ctrl+N` / `Ctrl+T` |
| 打开文件 | `Ctrl+O` 或拖放文件到窗口 |
| 保存 / 另存为 | `Ctrl+S` / `Ctrl+Shift+S` |
| 关闭标签页 | `Ctrl+W` 或**中键点击**标签页 |
| 切换标签页 | `Ctrl+Tab` / `Ctrl+Shift+Tab`（标签栏支持滚轮横向滚动） |
| 切换编辑 / 阅读模式（全文件支持） | `Ctrl+E` |
| 查找 / 替换 | `Ctrl+F` / `Ctrl+H`（`Esc` 关闭面板） |
| 查找下一个 / 上一个 | `F3` / `Shift+F3`（查找框内 `Enter` / `Shift+Enter`） |
| 选中下一个相同词（多光标） | `Ctrl+D` |
| 缩进 / 取消缩进 | `Tab` / `Shift+Tab` |
| 放大 / 缩小 / 重置字号 | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| 最大化 / 还原窗口 | 标题栏空白处**双击** |
| 向最近一侧贴靠左 / 右半屏 | 标题栏空白处**三击** |
| 窗口置顶 | 点击右上角**图钉按钮** |

---

## 从源码构建

需要 Go 1.26+、Node.js 24、WebView2（Windows 11 默认自带）和 Wails v2 CLI。项目规划与现状见 [PLAN.md](PLAN.md)，参与开发请先阅读 [AGENTS.md](AGENTS.md)。

```powershell
git clone https://github.com/git-yafaya/foolscap.git
cd foolscap
go install github.com/wailsapp/wails/v2/cmd/wails@latest
& "$(go env GOPATH)\bin\wails.exe" build
```

主程序输出至 `build/bin/foolscap.exe`，开发调试可使用 `wails dev`。如需打包 Windows 原生无边框安装程序（无需 NSIS），在仓库根目录运行：

```powershell
pwsh -File build/windows/build_installer.ps1
```

安装包输出至 `build/bin/foolscap-amd64-installer.exe`；若 `build/bin/foolscap.exe` 已是最新，可追加 `-SkipWailsBuild`。

<details>
<summary>安装包命令行参数与代码签名</summary>

### 安装程序参数（`foolscap-<版本号>-amd64-installer.exe`）

| 参数 | 说明 |
| --- | --- |
| `/S` | 静默安装；覆盖升级时自动保留已有快捷方式与关联偏好。若检测到稿纸正在运行，返回退出码 `2`。 |
| `/D=<路径>` | 指定安装目录（支持末尾未加引号的含空格路径）。 |
| `/DEFAULT` | 静默模式下同时将 11 种安全文本、Markdown 与配置文件后缀设为默认程序，卸载时自动恢复原关联。 |
| `--wait-pid=<PID>` | 等待指定进程退出后再继续安装（供应用内静默更新使用）。 |
| `--relaunch` | 静默安装完成后自动重新启动稿纸。 |

### 卸载程序参数（`uninstall.exe`）

| 参数 | 说明 |
| --- | --- |
| `/S` | 静默卸载，默认保留 `%AppData%\Foolscap` 草稿与偏好；若检测到稿纸正在运行，返回退出码 `2`。 |
| `/PURGE` | 卸载时一并清除 `%AppData%\Foolscap` 草稿、偏好与 WebView2 缓存。 |

### 3 阶段 Authenticode 代码签名

运行 `build/windows/build_installer.ps1` 时，可传入证书参数对主程序 `foolscap.exe`、内嵌 `uninstall.exe` 与最终安装包依次执行 SHA-256 + RFC3161 时间戳签名（需已安装 Windows SDK 的 `signtool.exe`）：

- **证书存储指纹**：`-SignThumbprint <SHA1 指纹>`（或环境变量 `FOOLSCAP_SIGN_THUMBPRINT`）
- **PFX 证书文件**：`-SignPfxPath <路径>`（或环境变量 `FOOLSCAP_SIGN_PFX`），可选 `-SignPfxPassword <密码>`（或环境变量 `FOOLSCAP_SIGN_PASSWORD`）
- **时间戳服务**：可选 `-TimestampUrl <地址>`（默认 `http://timestamp.digicert.com`）

</details>

## 浏览器预览

仅需 Node.js 24。

```sh
cd frontend
npm install
npm run dev
```

打开终端里显示的网址即可使用，末尾加 `?frame` 可查看完整标题栏与窗口按钮。浏览器预览版的“保存”会下载文件，不会改动磁盘原文件。

## 测试

```powershell
go vet ./...
go test ./...
cd frontend
npm test
npm run build
```

## 许可证

[MIT](LICENSE)
