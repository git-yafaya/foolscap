<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="Foolscap icon">

# Foolscap

[中文](README.md) | English | [Release notes](NOTICE.md)

[![Release](https://img.shields.io/github/v/release/git-yafaya/foolscap)](https://github.com/git-yafaya/foolscap/releases/latest)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20%28x64%29-2f7a5c)
[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="Foolscap in its default light theme showing rich Markdown syntax highlighting, highlighted code block, and always-on-top pin button">

</div>

A quiet text editor for Windows: open and write in an uncluttered window, with broad syntax and encoding support that never corrupts your files. The app interface is in Chinese.

## Download & Install

Runs on 64-bit Windows 10 and Windows 11. Download `foolscap-<version>-amd64-installer.exe` from [GitHub Releases](https://github.com/git-yafaya/foolscap/releases/latest) and run it.

By default, the installer only adds Foolscap to the "Open with" menu without changing your default programs. You can optionally set it as the default app for common text and Markdown files during setup (original associations are restored on uninstall). In-app update checks, a structured What's New dialog, and one-click silent upgrades are built into the About dialog, preserving existing drafts and preferences.

> The installer is currently unsigned. If Windows SmartScreen warns you on first run, choose **More info**, then **Run anyway**.

## Features

- **Layered syntax highlighting & universal reading mode**: Auto-matches ~140 languages with distinct hues for functions, properties/attributes, control vs declaration keywords, regexes/escapes, decorators/macros, and operators. Markdown edit mode uses iA Writer-style static micro-rendering: syntax marks stay visible yet softly recede, while `H1`–`H6` step cleanly across 6 colors, sizes, and `#` mark badges (with H1/H2 dividers), alongside crisp CJK bold, italic, bold-italic, strikethrough, semi-transparent inline `` `code` `` pills, dimmed completed `[x]` tasks, embedded HTML tags, blockquote bars, and GFM table headers. Press `Ctrl+E` or toggle from the title bar to enter **Reading Mode** on any file: formatted Markdown (with relative local images and clickable local file links + `#heading` anchor jumps), centered read-only highlighted code with one-click copy, or a quiet centered plain-text view.
- **Calm menu & Display submenu**: Title bar and tabs share one quiet strip with no cluttered toolbars. The top-left main menu folds font, font size, system/light/dark appearance, and 5 built-in light/dark paper-and-ink themes (Foolscap, Ivory, Rice Paper, Moonlight, Snow) into a compact **Display** submenu with custom-drawn dropdowns, plus a custom 3-color palette (paper, ink, accent) with live WCAG contrast checks.
- **On-demand open-source fonts & custom font picker**: Keeps the installer slim with zero bundled font bloat. **Display → Font** curates 4 commercial-free `SIL OFL 1.1` fonts (LXGW WenKai Mono, LXGW Neo ZhiSong, JetBrains Mono, IBM Plex Mono) downloaded only after confirmation and cached offline in `%AppData%\Foolscap\fonts\`, alongside a **Custom Font…** picker to search and live-preview installed system fonts or import local `.ttf` / `.otf` / `.woff2` files.
- **File safety & local drafts**: Files larger than 2 MB skip syntax highlighting in both edit and reading modes to stay responsive. Search languages, convert or reopen `UTF-8` (with/without BOM), `UTF-16 LE/BE`, and `GBK`, or switch `CRLF` / `LF` / `CR` from the status bar. Undecodable files stay read-only, writes abort when characters cannot be encoded, external edits trigger a prompt before saving, and unsaved drafts persist in `%AppData%\Foolscap`.
- **Thoughtful desktop integration & About / What's New**: Always-on-top window pin, double-click title bar to maximize / triple-click to snap to the nearest half-screen, middle-click tab close, horizontal wheel scrolling on the tab bar, native file drag-and-drop, and single-instance focus. The **About** dialog brings together version info, auto-update toggle, manual update checks, and the structured 2-column **What's New** dialog that opens automatically after upgrades.

| Ivory · Reading View & Display Submenu | Dark Mode · Python Syntax Highlighting |
| :---: | :---: |
| <img src="docs/theme-ivory.jpg" alt="Ivory light theme in Markdown reading view with the top-left main menu, Display submenu (Font, Size, Appearance, Theme), and custom-drawn theme dropdown open"> | <img src="docs/theme-dark.jpg" alt="Dark mode with Python syntax highlighting"> |

| About Foolscap · Version & Auto-Updates | What's New · Structured 2-Column Cards |
| :---: | :---: |
| <img src="docs/about-updates.jpg" alt="About Foolscap dialog showing version info, data folder, project links, auto-update toggle, What's New, and Check for Updates buttons"> | <img src="docs/whats-new.jpg" alt="Structured What's New dialog showing version transition cards, upgrade notes, and a 2-column feature card grid"> |

## Shortcuts & Window Actions

| Action | Shortcut / Gesture |
| --- | --- |
| New tab | `Ctrl+N` / `Ctrl+T` |
| Open file | `Ctrl+O` or drag & drop files onto the window |
| Save / Save as | `Ctrl+S` / `Ctrl+Shift+S` |
| Close tab | `Ctrl+W` or **middle-click** a tab |
| Switch tabs | `Ctrl+Tab` / `Ctrl+Shift+Tab` (mouse wheel scrolls the tab strip) |
| Toggle edit / reading mode (all files) | `Ctrl+E` |
| Find / Replace | `Ctrl+F` / `Ctrl+H` (`Esc` closes the panel) |
| Find next / previous | `F3` / `Shift+F3` (`Enter` / `Shift+Enter` inside find box) |
| Select next occurrence (multi-cursor) | `Ctrl+D` |
| Indent / outdent | `Tab` / `Shift+Tab` |
| Zoom in / out / reset font size | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Maximize / restore window | **Double-click** empty title bar |
| Snap to nearest left / right half-screen | **Triple-click** empty title bar |
| Keep window on top | Click the **pin button** in the top-right corner |

---

## Build from Source

Requires Go 1.26+, Node.js 24, WebView2 (preinstalled on Windows 11), and the Wails v2 CLI. See [PLAN.md](PLAN.md) for current progress and [AGENTS.md](AGENTS.md) before contributing (both in Chinese).

```powershell
git clone https://github.com/git-yafaya/foolscap.git
cd foolscap
go install github.com/wailsapp/wails/v2/cmd/wails@latest
& "$(go env GOPATH)\bin\wails.exe" build
```

The app binary is written to `build/bin/foolscap.exe`; use `wails dev` for live desktop development. To build the native Go frameless Windows installer (no NSIS required), run from the repository root:

```powershell
pwsh -File build/windows/build_installer.ps1
```

The installer is written to `build/bin/foolscap-amd64-installer.exe` (pass `-SkipWailsBuild` if `build/bin/foolscap.exe` is already up to date).

<details>
<summary>Installer CLI Flags & Code Signing</summary>

### Installer flags (`foolscap-<version>-amd64-installer.exe`)

| Flag | Description |
| --- | --- |
| `/S` | Silent install; preserves existing shortcut and file-association preferences on upgrade. Exits with code `2` if Foolscap is currently running. |
| `/D=<path>` | Set the installation directory (supports unquoted trailing paths containing spaces). |
| `/DEFAULT` | In silent mode, also registers Foolscap as the default app for 11 safe text, Markdown, and config extensions (backed up and restored on uninstall). |
| `--wait-pid=<pid>` | Wait for the given process ID to exit before installing (used by in-app silent updates). |
| `--relaunch` | Automatically relaunch Foolscap after a silent install succeeds. |

### Uninstaller flags (`uninstall.exe`)

| Flag | Description |
| --- | --- |
| `/S` | Silent uninstall, keeping `%AppData%\Foolscap` drafts and preferences by default. Exits with code `2` if Foolscap is currently running. |
| `/PURGE` | Also remove `%AppData%\Foolscap` drafts, preferences, and WebView2 cache during uninstall. |

### 3-Stage Authenticode Code Signing

When running `build/windows/build_installer.ps1`, you can sign `foolscap.exe`, the embedded `uninstall.exe`, and the final installer with SHA-256 + RFC 3161 timestamps (requires `signtool.exe` from the Windows SDK):

- **Certificate store thumbprint**: `-SignThumbprint <SHA1>` (or `FOOLSCAP_SIGN_THUMBPRINT`)
- **PFX certificate file**: `-SignPfxPath <path>` (or `FOOLSCAP_SIGN_PFX`), with optional `-SignPfxPassword <password>` (or `FOOLSCAP_SIGN_PASSWORD`)
- **Timestamp server**: optional `-TimestampUrl <url>` (defaults to `http://timestamp.digicert.com`)

</details>

## Browser Preview

Requires Node.js 24 only.

```sh
cd frontend
npm install
npm run dev
```

Open the address shown in the terminal, and append `?frame` to display the full title bar and window buttons. In browser preview, saving downloads a file and leaves the original untouched.

## Tests

```powershell
go vet ./...
go test ./...
cd frontend
npm test
npm run build
```

## License

[MIT](LICENSE)
