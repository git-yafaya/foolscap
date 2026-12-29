<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="Foolscap icon">

# Foolscap

[中文](README.md) | English | [Release notes](NOTICE.md)

[![Release](https://img.shields.io/github/v/release/git-yafaya/foolscap)](https://github.com/git-yafaya/foolscap/releases/latest)
[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="Foolscap showing a Markdown document with a highlighted code block">

</div>

A quiet text editor for Windows with syntax highlighting, a Markdown reading view, tabs, draft recovery, UTF-8 / UTF-16 / GBK encoding support, and 5 built-in light/dark paper themes (Foolscap, Ivory / 象牙白, Rice Paper, Moonlight, Snow) plus a custom 3-seed color palette (`--paper`, `--ink`, `--accent`).

The Windows desktop app is built on Wails v2 (atomic saves, external-modification prompts, `%AppData%\Foolscap` draft persistence, CLI & single-instance open, and relative local Markdown images), while keeping browser preview support. The UI is in Chinese. See [PLAN.md](PLAN.md) for current progress and [AGENTS.md](AGENTS.md) before contributing (both in Chinese).

## Install

Runs on 64-bit Windows 10 and Windows 11. Download `foolscap-<version>-amd64-installer.exe` from [Releases](https://github.com/git-yafaya/foolscap/releases/latest) and run it.

The installer is unsigned, so Windows SmartScreen may warn you on first run. Choose "More info", then "Run anyway".

## Build on Windows

Requires Go 1.26+, Node.js 24, WebView2 (preinstalled on Windows 11), and the Wails v2 CLI.

```powershell
git clone https://github.com/git-yafaya/foolscap.git
cd foolscap
go install github.com/wailsapp/wails/v2/cmd/wails@latest
& "$(go env GOPATH)\bin\wails.exe" build
```

The built binary is written to `build/bin/foolscap.exe`; use `wails dev` for live desktop development. To build the native Go frameless Windows installer and uninstaller (registers Foolscap in "Open with" by default without changing default associations, and provides an optional checkbox—or `/DEFAULT` in silent mode—to register Foolscap as the default program for common text & Markdown files with backup/restore on uninstall; no NSIS required), run from the repository root:

```powershell
pwsh -File build/windows/build_installer.ps1
```

The installer is written to `build/bin/foolscap-amd64-installer.exe` (pass `-SkipWailsBuild` if `build/bin/foolscap.exe` is already up to date). For optional 3-stage Authenticode signing (main app, uninstaller, and final installer), pass `-SignThumbprint` or `-SignPfxPath` (with optional `-SignPfxPassword` and `-TimestampUrl`, or set `FOOLSCAP_SIGN_THUMBPRINT` / `FOOLSCAP_SIGN_PFX` / `FOOLSCAP_SIGN_PASSWORD`). Unsigned binaries and installers may trigger a Windows SmartScreen warning.

## Browser preview

Requires Node.js 24 only.

```sh
cd frontend
npm install
npm run dev
```

Open the address shown in the terminal. Add `?frame` to the address to see the window buttons. In the browser preview, saving downloads a file and leaves the original untouched.

## Test

```powershell
go vet ./...
go test ./...
cd frontend
npm test
npm run build
```

## License

[MIT](LICENSE)
