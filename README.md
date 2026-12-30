<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="稿纸图标">

# 稿纸 Foolscap

中文 | [English](README_en.md) | [更新公告](NOTICE.md)

[![Release](https://img.shields.io/github/v/release/git-yafaya/foolscap)](https://github.com/git-yafaya/foolscap/releases/latest)
[![CI](https://github.com/git-yafaya/foolscap/actions/workflows/ci.yml/badge.svg)](https://github.com/git-yafaya/foolscap/actions/workflows/ci.yml)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20%28x64%29-2f7a5c)
[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="稿纸界面：默认稿纸主题下的 Markdown 静态微渲染、代码块高亮与窗口置顶按钮">

</div>

面向 Windows 的纸墨风文本与 Markdown 编辑器：打开就能写，编辑自带微渲染，全文件可切换阅读，中英字体与纸墨配色自由搭配，且不损坏原文件。

## 下载与安装

前往 **[GitHub Releases 最新安装包](https://github.com/git-yafaya/foolscap/releases/latest)** 下载安装（支持 64 位 Windows 10 / 11，Go 原生无边框向导，约 13 MB）。

- **干净安装**：默认仅注册右键“打开方式”，不篡改系统默认程序；可按需勾选关联常见文本与 Markdown，卸载自动恢复原关联。
- **无缝升级**：覆盖安装自动识别既有版本与勾选项、跟随 Windows 11 系统深色模式并显示磁盘空间预检，或在“关于”中一键检查更新，均自动保留本地草稿、字体与个人偏好，升级后首次启动自动展示本版更新内容。

> 安装包暂未代码签名。首次运行如遇 Windows SmartScreen 提示，点击“更多信息”，再点击“仍要运行”。

## 特性

- **Markdown 静态微渲染与智能输入**：语法符号柔和退后，`H1`–`H6` 六级配色字号分明，移动光标不跳动；支持括号/反引号补全与选区包裹（含中文输入法防冲突与菜单开关）、三反引号围栏自动闭合、选中粘贴网址转链接及任务清单回车续写。
- **全文件阅读、链接直达、勾选与打印**：编辑模式支持按住 `Ctrl+Click` 直接打开 Markdown / 裸网址、本地 `.html#锚点` 网页与 `.pdf#page=N` 页码（不误触多光标）；按 `Ctrl+E` 将任意文档切至阅读视图——Markdown 支持表格、本地图片、直接点击勾选任务回写源码、本地文档与 `#章节` 跳转（点 `.html` 浏览器打开、`Ctrl+Click` 看源码，点 `.pdf`/图片/音视频系统打开并拦截可执行程序），代码与纯文本居中只读，超 300 KB 大文件自动按页瞬时加载；按 `Ctrl+P` 输出白底黑字分页打印或 PDF，分页阅读文档可选仅当前页或全部内容。
- **非侵入式红笔校对与批注**：支持「划线 / 更改 / 备注」三种校对模式与一键采纳更改（可 `Ctrl+Z` 撤销）——选中文字后可通过划词快捷条、顶部标题栏红笔按钮、右键或 `Ctrl+R` / `Ctrl+Shift+R` 标记，点击状态栏 `红笔 N` 列表跳转；编辑与阅读双模式同步，未存盘草稿亦可保留，所有标注独立存于本地数据目录，绝不污染原 `.txt` / `.md` 文件。
- **中英双字体混搭与开源字体按需下载**：可在“自定义字体”中为中文与英文/代码分别指定本机字体或导入 `.ttf` / `.otf` / `.woff2`；精选霞鹜文楷、霞鹜新致宋、JetBrains Mono 等免费商用字体，确认后国内免代理高速下载并离线缓存，安装包不膨胀。
- **五套纸墨主题与三色调色盘**：左上角菜单“显示”浮层内置稿纸、象牙白、宣纸、月白、净白浅/深双模主题，自绘下拉框即时切换；亦支持自定义纸色、墨色与点缀色并实时校验对比度。
- **140 种代码高亮、100 MiB 大文件速开与多编码安全**：细粒度高亮并按语言匹配保存后缀，100 MiB 大文件经二进制流直传、零正则探测、分块文档树与低内存分块查找实现秒级打开、`Ctrl+F` 检索与保存（超 2 MB 自动跳过高亮）；状态栏一键转换或重读 `UTF-8`、`UTF-16`、`GBK`、`Big5`、`Shift_JIS` 与换行符，异常只读保护，绝不写坏原文件。
- **顺手的桌面与多窗口体验**：外部打开文件直接前台激活；“显示 → 标签页”可切多标签或单标签（完整显示文件名、一窗一档），多标签支持栏内实时跟手拖拽排序、拖出窗口以悬浮标签随鼠标移动、跨窗口拖回停靠合并或右键单开新窗口，多窗口偏好与标注跨进程原子合并且草稿自动恢复光标与阅读位置；主菜单按文件、查找与红笔、显示与设置分组收纳，在“设置”子菜单提供“自动补全括号”、“恢复上次会话”开关与全功能自定义快捷键（“快捷键…”自由改键、清除、冲突检测与基础编辑键保护），并配备外部修改同步、窗口置顶及标题栏双/三击贴靠半屏。

| 象牙白 · 阅读模式与“显示”浮层 | 深色模式 · 细粒度代码高亮 |
| :---: | :---: |
| <img src="docs/theme-ivory.jpg" alt="象牙白浅色主题下的 Markdown 阅读模式，同时展开左上角主菜单、含字体字号外观主题的“显示”浮层面板与自绘主题下拉列表"> | <img src="docs/theme-dark.jpg" alt="深色模式下的 Python 细粒度代码高亮"> |

| 中英双字体混搭 · 实时混排预览 | 更新内容 · 结构化双列卡片 |
| :---: | :---: |
| <img src="docs/font-pairing.jpg" alt="自定义字体弹窗：展示中文字体与英文字体双标签独立搭配、混排实时预览、精选开源字体、本地导入与本机字体搜索列表"> | <img src="docs/whats-new.jpg" alt="稿纸 0.4.0 结构化更新内容弹窗：展示版本过渡卡片、升级提示与双列新功能卡片"> |

## 快捷键与窗口操作

以下为默认快捷键；打开左上角主菜单 **设置 → 快捷键…** 可自由自定义所有命令按键（支持 `Ctrl` / `Alt` 组合与 `F1`–`F12`、冲突检测、单独清除及一键恢复默认，`Ctrl+C/V/X/Z/Y/A` 等基础编辑键受保护不可覆盖）。

| 操作 | 快捷键 / 手势 |
| --- | --- |
| 新建标签页 / 新窗口 | `Ctrl+N` / `Ctrl+T`（单标签模式下 `Ctrl+N` 直接新开独立窗口） |
| 打开文件 | `Ctrl+O` 或拖放文件到窗口 |
| 保存 / 另存为 | `Ctrl+S` / `Ctrl+Shift+S` |
| 关闭 / 恢复关闭的标签页 | `Ctrl+W` / `Ctrl+Shift+T`（或**中键点击**标签页关闭） |
| 切换、整理、拖出与跨窗口合并标签页 | `Ctrl+Tab` / `Ctrl+Shift+Tab`、**左右跟手拖拽排序**、**拖出窗口随光标悬浮新开或跨窗口拖回停靠**、**右键“在新窗口中打开”**、滚轮横滚 |
| 切换编辑 / 阅读模式（全文件支持） | `Ctrl+E`（阅读模式下可直接勾选 Markdown 任务清单） |
| 红笔划线 / 更改与备注 | `Ctrl+R` / `Ctrl+Shift+R`（支持划词快捷条、顶部标题栏**红笔按钮**、右键及状态栏**红笔 N**列表跳转与采纳更改） |
| 打印 / 导出 PDF | `Ctrl+P`（分页阅读文档可选**仅当前页**或**全部内容**） |
| 查找 / 替换 | `Ctrl+F` / `Ctrl+H`（`Esc` 关闭面板） |
| 查找下一个 / 上一个 | `F3` / `Shift+F3`（查找框内 `Enter` / `Shift+Enter`） |
| 跳转到指定行 | `Ctrl+G` 或点击左下角**行列位置**（支持 `行号:列号`） |
| 选中下一个相同词（多光标） | `Ctrl+D` |
| 缩进 / 取消缩进 | `Tab` / `Shift+Tab` |
| 放大 / 缩小 / 重置字号 | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| 最大化 / 还原窗口 | 标题栏空白处**双击** |
| 向最近一侧贴靠左 / 右半屏 | 标题栏空白处**三击** |
| 窗口置顶 | 点击右上角**图钉按钮** |

---

## 从源码构建

需要 Go 1.26+、Node.js 24、WebView2（Windows 11 默认自带）和 Wails v2 CLI。项目规划与现状见 [docs/PLAN.md](docs/PLAN.md)，参与开发请先阅读 [AGENTS.md](AGENTS.md)。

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
| `/D=<路径>` | 指定安装目录（支持末尾未加引号的含空格路径）；除非末尾已是 `Foolscap` 或与已注册原安装目录一致，否则自动追加 `\Foolscap` 子目录（如 `/D=D:\Tools` → `D:\Tools\Foolscap`、`/D=D:\` → `D:\Foolscap`），避免收紧共享目录或盘符根目录权限。 |
| `/DEFAULT` | 静默模式下同时将 11 种安全文本、Markdown 与配置文件后缀设为默认程序，卸载时自动恢复原关联。 |
| `--wait-pid=<PID>` | 等待指定进程退出后再继续安装（供应用内静默更新使用）。 |
| `--relaunch` | 静默安装完成后自动重新启动稿纸；若更新失败，弹出错误提示并在旧主程序仍在磁盘时尝试重新打开。 |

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

## 测试与 CI

仓库内置 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)，在 `windows-latest` 上自动运行 Go / 前端测试、Wails 构建与原生安装包打包。本地验证命令：

```powershell
go vet ./...
go test ./...
cd frontend
npm test
npm run build
```

## 许可证

[GPL-3.0](LICENSE) © [git-yafaya](https://github.com/git-yafaya)
