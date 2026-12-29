<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="稿纸图标">

# 稿纸 Foolscap

中文 | [English](README_en.md) | [更新公告](NOTICE.md)

[![Release](https://img.shields.io/github/v/release/git-yafaya/foolscap)](https://github.com/git-yafaya/foolscap/releases/latest)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20%28x64%29-2f7a5c)
[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="稿纸界面：默认稿纸主题下的 Markdown 文档、代码块高亮与窗口置顶按钮">

</div>

面向 Windows 的安静文本编辑器：打开就能写，界面克制，常见语言和编码都能认，不损坏原文件。

## 下载与安装

支持 64 位 Windows 10 和 Windows 11。前往 [GitHub Releases](https://github.com/git-yafaya/foolscap/releases/latest) 下载 `foolscap-<版本号>-amd64-installer.exe` 并运行。

安装程序默认仅注册右键“打开方式”，不改动系统默认程序；如有需要，可在安装时勾选将常见文本与 Markdown 文件设为默认程序（卸载时自动恢复原关联）。支持在应用内检查更新、浏览结构化更新内容并一键静默升级，覆盖安装会保留现有草稿与偏好。

> 安装包暂未代码签名。首次运行时如遇 Windows SmartScreen 提示，点击“更多信息”，再点击“仍要运行”。

## 特性

- **打开就能写**：无繁杂工具栏，未保存的草稿关闭即留、重开自动恢复；外部修改保存前主动提醒，编码存不下时中止写入，不损坏原文件。
- **高亮与编码齐全**：按后缀自动匹配约 140 种语言，超过 2 MB 大文件自动关闭高亮保持流畅；状态栏直接切换 `UTF-8`（含 BOM）、`UTF-16 LE/BE`、`GBK` 与 `CRLF` / `LF` / `CR`。
- **Markdown 阅读模式**：按 `Ctrl+E` 或点标题栏即可切换排版阅读视图，支持表格、任务清单、代码块上色与一键复制，以及相对路径本地图片。
- **多套纸墨主题与调色盘**：内置稿纸、象牙白、宣纸、月白、净白 5 套浅/深双模主题，在主菜单中通过自绘主题下拉框即时切换；支持自定义纸色、墨色与点缀色并实时预览对比度。
- **顺手的桌面细节**：支持窗口置顶、标题栏双击最大化 / 三击就近贴靠左或右半屏、右键“打开方式”与可选默认程序关联、单实例快速唤醒、应用内自动更新与“更新内容”预览。

| 象牙白 · 阅读模式与自绘主题下拉 | 深色模式 · 代码高亮 |
| :---: | :---: |
| <img src="docs/theme-ivory.jpg" alt="象牙白浅色主题下的 Markdown 阅读模式，同时展开右上角主菜单与自绘主题下拉列表"> | <img src="docs/theme-dark.jpg" alt="深色模式下的 Python 代码高亮"> |

## 快捷键与窗口操作

| 操作 | 快捷键 / 手势 |
| --- | --- |
| 新建标签页 | `Ctrl+N` / `Ctrl+T` |
| 打开文件 | `Ctrl+O` |
| 保存 / 另存为 | `Ctrl+S` / `Ctrl+Shift+S` |
| 关闭标签页 | `Ctrl+W` |
| 切换标签页 | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| 切换 Markdown 编辑 / 阅读模式 | `Ctrl+E` |
| 查找 / 替换 | `Ctrl+F` / `Ctrl+H` |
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
