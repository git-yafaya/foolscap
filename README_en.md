<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="Foolscap icon">

# Foolscap

[中文](README.md) | English | [Release notes](NOTICE.md)

[![Release](https://img.shields.io/github/v/release/git-yafaya/foolscap)](https://github.com/git-yafaya/foolscap/releases/latest)
[![CI](https://github.com/git-yafaya/foolscap/actions/workflows/ci.yml/badge.svg)](https://github.com/git-yafaya/foolscap/actions/workflows/ci.yml)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20%28x64%29-2f7a5c)
[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="Foolscap in its default light theme showing static Markdown micro-rendering, highlighted code block, and always-on-top pin button">

</div>

A paper-and-ink text and Markdown editor for Windows: open and write with quiet static micro-rendering, read any file cleanly, pair Chinese and English fonts freely, and never corrupt a file. The app interface is in Chinese.

## Download & Install

Download the installer from **[GitHub Releases (latest)](https://github.com/git-yafaya/foolscap/releases/latest)** (64-bit Windows 10 / 11, native Go frameless setup, ~13 MB).

- **Clean install**: Registers right-click "Open with" only without changing default programs; optionally associate common text and Markdown files during setup (restored automatically on uninstall).
- **Seamless upgrades**: The native installer adapts to Windows 11 dark mode, detects existing versions and preferences with drive-space checks, and both manual upgrades and **About → Check for Updates** preserve local drafts, cached fonts, and preferences while showing structured release notes on first launch.

> The installer is currently unsigned. If Windows SmartScreen warns you on first run, choose **More info**, then **Run anyway**.

## Features

- **Static Markdown micro-rendering & smart input**: Syntax marks softly recede while `H1`–`H6` step cleanly across 6 colors and sizes without cursor jumping; includes IME-safe bracket/backtick auto-pairing & selection wrapping (with a menu toggle), triple-backtick fence auto-close, paste-URL-over-text links with 2-step undo, and task-list `Enter` continuation.
- **Universal reading, link following, task toggling & print**: `Ctrl+Click` links directly in Edit Mode (Markdown, bare URLs, `#heading`, local `.html#anchor`, and `.pdf#page=N` without triggering multi-cursor); press `Ctrl+E` to read any file—formatted Markdown with tables, local images, clickable task checkboxes synced back to source, local `.md`/text links with `#heading` jumps, rendered `.html` in your browser (`Ctrl+Click` to view source), and `.pdf`/media in system viewers while blocking executables, or centered read-only code and plain text with instant pagination over 300 KB; press `Ctrl+P` for clean black-on-white printing or PDF export.
- **Non-destructive red-pen proofing & notes**: Supports Highlight, Suggest Change (with one-click undoable apply), and Note modes—mark selections via the floating toolbar, top title-bar pen button, right-click menu, or `Ctrl+R` / `Ctrl+Shift+R`, and jump from the status bar (`红笔 N`); synced across edit and reading modes and preserved on unsaved drafts, stored separately in local app data so original `.txt` / `.md` files are never touched.
- **Dual Chinese/English font pairing & on-demand fonts**: Pair separate Chinese and English/code fonts from installed system fonts or imported `.ttf` / `.otf` / `.woff2` files in **Custom Font…**; curated `SIL OFL 1.1` fonts (LXGW WenKai, LXGW Neo ZhiSong, JetBrains Mono, IBM Plex Mono) download on demand over fast multi-mirror CDNs and cache offline, keeping the installer slim.
- **Five paper-and-ink themes & 3-color palette**: Switch Foolscap, Ivory, Rice Paper, Moonlight, and Snow (light/dark) live from the top-left menu's **Display** submenu via custom-drawn dropdowns, or craft a custom paper/ink/accent palette with live WCAG contrast checks.
- **~140 languages, fast 100 MiB files & multi-encoding safety**: Fine-grained highlighting with language-matched save extensions, plus sub-second loading, OOM-free `Ctrl+F` search, and saving for files up to 100 MiB via a binary blob bridge, zero-RegExp detection, and chunked document trees (skipping highlighting above 2 MB); convert or reopen `UTF-8`, `UTF-16`, `GBK`, `Big5`, `Shift_JIS`, and line endings from the status bar with read-only protection so files are never corrupted.
- **Thoughtful desktop & multi-window workflow**: External file opens bring Foolscap straight to the foreground; switch **Multi-Tab** or **Single-Tab** (full filename in title bar, one window per document) under **Display → Tabs** (alongside Word Wrap & Line Numbers), drag tabs live with the cursor to reorder, tear off as a floating pill into a new window, drag tabs back to dock into another Foolscap window, or right-click **Open in New Window**, with cross-process atomic multi-window storage and cursor/reading-position draft recovery; organized into compact submenus (**Recent**, **Red Pen**, **Display**, **Settings**) including **Auto-pair brackets**, **Restore previous session**, full custom keybindings (**Settings → Shortcuts…** with conflict detection & basic-edit key protection), focus-sync, always-on-top pin, and half-screen snap.

| Ivory · Reading View & Display Submenu | Dark Mode · Fine-Grained Code Highlighting |
| :---: | :---: |
| <img src="docs/theme-ivory.jpg" alt="Ivory light theme in Markdown reading view with the top-left main menu, Display submenu (Font, Size, Appearance, Theme), and custom-drawn theme dropdown open"> | <img src="docs/theme-dark.jpg" alt="Dark mode with fine-grained Python syntax highlighting"> |

| Dual Font Pairing · Live CJK & Code Preview | What's New · Structured 2-Column Cards |
| :---: | :---: |
| <img src="docs/font-pairing.jpg" alt="Custom Font dialog showing separate Chinese and English font tabs, live mixed CJK and code preview banner, curated open-source presets, local import, and searchable system font list"> | <img src="docs/whats-new.jpg" alt="Foolscap 0.4.0 structured What's New dialog showing version transition cards, upgrade notes, and a 2-column feature card grid"> |

## Shortcuts & Window Actions

Defaults are listed below; open **Settings → Shortcuts…** in the top-left main menu to rebind, clear, or reset any command (`Ctrl` / `Alt` combos and `F1`–`F12`, with conflict detection and protection for core edit keys `Ctrl+C/V/X/Z/Y/A`).

| Action | Shortcut / Gesture |
| --- | --- |
| New tab / new window | `Ctrl+N` / `Ctrl+T` (`Ctrl+N` opens a new window in Single-Tab mode) |
| Open file | `Ctrl+O` or drag & drop files onto the window |
| Save / Save as | `Ctrl+S` / `Ctrl+Shift+S` |
| Close / reopen closed tab | `Ctrl+W` / `Ctrl+Shift+T` (or **middle-click** a tab to close) |
| Switch, reorder, tear off & re-dock tabs | `Ctrl+Tab` / `Ctrl+Shift+Tab`, **live drag to reorder**, **drag out with cursor to spawn or re-dock into another window**, **right-click → Open in New Window**, wheel scroll |
| Toggle edit / reading mode (all files) | `Ctrl+E` (Markdown checkboxes toggle live in reading mode) |
| Red-pen highlight / change & note | `Ctrl+R` / `Ctrl+Shift+R` (also via floating selection bar, title-bar **pen button**, right-click, and status bar **`红笔 N`** list to jump or apply changes) |
| Print / export to PDF | `Ctrl+P` (prompts for **current page** or **all content** on paginated documents) |
| Find / Replace | `Ctrl+F` / `Ctrl+H` (`Esc` closes the panel) |
| Find next / previous | `F3` / `Shift+F3` (`Enter` / `Shift+Enter` inside find box) |
| Go to line | `Ctrl+G` or click **line/column** in bottom-left (`line:col` supported) |
| Select next occurrence (multi-cursor) | `Ctrl+D` |
| Indent / outdent | `Tab` / `Shift+Tab` |
| Zoom in / out / reset font size | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Maximize / restore window | **Double-click** empty title bar |
| Snap to nearest left / right half-screen | **Triple-click** empty title bar |
| Keep window on top | Click the **pin button** in the top-right corner |

---

## Build from Source

Requires Go 1.26+, Node.js 24, WebView2 (preinstalled on Windows 11), and the Wails v2 CLI. See [docs/PLAN.md](docs/PLAN.md) for current progress and [AGENTS.md](AGENTS.md) before contributing (both in Chinese).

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
| `/D=<path>` | Set the installation directory (supports unquoted trailing paths containing spaces). Unless the path already ends with `Foolscap` or matches the existing registered install directory, `\Foolscap` is appended automatically (e.g. `/D=D:\Tools` → `D:\Tools\Foolscap`, `/D=D:\` → `D:\Foolscap`) so shared folders and drive roots are never tightened. |
| `/DEFAULT` | In silent mode, also registers Foolscap as the default app for 11 safe text, Markdown, and config extensions (backed up and restored on uninstall). |
| `--wait-pid=<pid>` | Wait for the given process ID to exit before installing (used by in-app silent updates). |
| `--relaunch` | Automatically relaunch Foolscap after a silent install succeeds; on update failure, shows an error dialog and reopens the existing app if still present on disk. |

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

## Tests & CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs Go and frontend tests plus full Wails and native installer packaging on `windows-latest` for every push and PR. Local verification:

```powershell
go vet ./...
go test ./...
cd frontend
npm test
npm run build
```

## License

[GPL-3.0](LICENSE) © [git-yafaya](https://github.com/git-yafaya)
