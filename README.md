<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="稿纸图标">

# 稿纸 Foolscap

中文 | [English](README_en.md) | [更新公告](NOTICE.md)

[![Release](https://img.shields.io/github/v/release/git-yafaya/foolscap)](https://github.com/git-yafaya/foolscap/releases/latest)
[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="稿纸界面：Markdown 文档与代码块高亮">

</div>

面向 Windows 的简洁文本编辑器，支持语法高亮、Markdown 阅读模式、多标签、草稿保留、UTF-8 / UTF-16 / GBK 编码，以及 5 套内置浅/深纸墨主题（稿纸、象牙白、宣纸、月白、净白）与自定义三色调色盘（`--paper`、`--ink`、`--accent`）。

目前已基于 Wails v2 接入 Windows 桌面端（原子保存、外部修改提示、`%AppData%\Foolscap` 草稿持久化、命令行与单实例打开、本地图片预览），也保留浏览器预览模式。详细进度见 [PLAN.md](PLAN.md)，参与开发请先阅读 [AGENTS.md](AGENTS.md)。

## 安装

支持 64 位的 Windows 10 和 Windows 11。从 [Releases](https://github.com/git-yafaya/foolscap/releases/latest) 下载 `foolscap-<版本号>-amd64-installer.exe` 并运行。

安装包未签名，首次运行时可能触发 Windows SmartScreen 提示，点击“更多信息”，再点击“仍要运行”。

## 构建桌面端（Windows）

需要 Go 1.26+、Node.js 24、WebView2（Windows 11 默认自带）和 Wails v2 CLI。

```powershell
git clone https://github.com/git-yafaya/foolscap.git
cd foolscap
go install github.com/wailsapp/wails/v2/cmd/wails@latest
& "$(go env GOPATH)\bin\wails.exe" build
```

生成的程序位于 `build/bin/foolscap.exe`；开发调试可使用 `wails dev`。如需打包 Windows 原生安装程序（含无边框安装/卸载向导，默认仅注册右键“打开方式”而不修改默认程序，另提供可选勾选项与静默开关 `/DEFAULT` 将常见文本与 Markdown 文件设为默认程序并在卸载时自动恢复原关联，无需安装 NSIS），在仓库根目录执行：

```powershell
pwsh -File build/windows/build_installer.ps1
```

生成的安装包位于 `build/bin/foolscap-amd64-installer.exe`（若 `build/bin/foolscap.exe` 已是最新，可追加 `-SkipWailsBuild`）。如需执行 3 阶段 Authenticode 代码签名（主程序、卸载程序与安装包），可传入 `-SignThumbprint` 或 `-SignPfxPath`（配合 `-SignPfxPassword` / `-TimestampUrl`，或环境变量 `FOOLSCAP_SIGN_THUMBPRINT` / `FOOLSCAP_SIGN_PFX` / `FOOLSCAP_SIGN_PASSWORD`）；未签名的可执行文件与安装包在首次运行时可能触发 Windows SmartScreen 提示。

## 浏览器预览

仅需 Node.js 24。

```sh
cd frontend
npm install
npm run dev
```

打开终端里显示的网址即可使用。网址末尾加 `?frame` 可查看带窗口按钮的样子。浏览器预览版的「保存」会下载文件，不会改动原文件。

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
