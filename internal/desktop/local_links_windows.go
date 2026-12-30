//go:build windows

// 本文件负责在 Windows 上安全地通过系统浏览器或默认查看器打开本地文档与离线网页，并在存在 #fragment 或 ?query 时可靠保留锚点与页码参数。
package desktop

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modShlwapiLocal        = windows.NewLazySystemDLL("shlwapi.dll")
	procAssocQueryStringW  = modShlwapiLocal.NewProc("AssocQueryStringW")
	modShell32Local        = windows.NewLazySystemDLL("shell32.dll")
	procShellExecuteWLocal = modShell32Local.NewProc("ShellExecuteW")

	pdfPageFragmentPattern = regexp.MustCompile(`(?i)(?:^|&)page=(\d+)(?:&|$)`)

	knownBrowserExes = map[string]bool{
		"msedge.exe":        true,
		"chrome.exe":        true,
		"firefox.exe":       true,
		"brave.exe":         true,
		"vivaldi.exe":       true,
		"opera.exe":         true,
		"arc.exe":           true,
		"librewolf.exe":     true,
		"zen.exe":           true,
		"waterfox.exe":      true,
		"thorium.exe":       true,
		"chromium.exe":      true,
		"floorp.exe":        true,
		"360chrome.exe":     true,
		"360chromex.exe":    true,
		"qqbrowser.exe":     true,
		"quark.exe":         true,
		"sogouexplorer.exe": true,
	}

	nonBrowserEditorExes = map[string]bool{
		"foolscap.exe":     true,
		"code.exe":         true,
		"code - insiders.exe": true,
		"cursor.exe":       true,
		"notepad.exe":      true,
		"notepad++.exe":    true,
		"sublime_text.exe": true,
	}

	adobeLikePDFViewerExes = map[string]bool{
		"acrobat.exe":        true,
		"acrord32.exe":       true,
		"pdfxedit.exe":       true,
		"foxitpdfreader.exe": true,
		"foxitreader.exe":    true,
		"foxitpdfeditor.exe": true,
	}
)

const (
	assocfNone         = 0x00000000
	assocStrExecutable = 2
)

type externalLaunchDeps struct {
	assocExe     func(assoc string) (string, error)
	startCommand func(exePath string, args ...string) error
	shellExecute func(filePath, workDir string) error
}

// openLocalFileExternal 使用系统浏览器或关联查看器打开已校验的本地文件，尽可能完整保留 #fragment 与 ?query。
func openLocalFileExternal(cleanPath, query, fragment string, preferBrowser bool) error {
	return openLocalFileExternalWith(cleanPath, query, fragment, preferBrowser, defaultExternalLaunchDeps())
}

func defaultExternalLaunchDeps() externalLaunchDeps {
	return externalLaunchDeps{
		assocExe:     assocQueryExecutable,
		startCommand: startDetachedProcess,
		shellExecute: shellExecuteOpen,
	}
}

func openLocalFileExternalWith(
	cleanPath, query, fragment string,
	preferBrowser bool,
	deps externalLaunchDeps,
) error {
	workDir := filepath.Dir(cleanPath)
	ext := strings.ToLower(filepath.Ext(cleanPath))
	hasURLSuffix := query != "" || fragment != ""
	fileURL := buildLocalFileURL(cleanPath, query, fragment)

	if preferBrowser {
		// 优先查询系统默认 https/http 浏览器，避免开发者将 .html 关联到编辑器或稿纸本身导致无法预览渲染网页。
		if deps.assocExe != nil && deps.startCommand != nil {
			for _, scheme := range []string{"https", "http"} {
				if exe, err := deps.assocExe(scheme); err == nil && exe != "" && !isSelfOrEditorExecutable(exe) {
					if startErr := deps.startCommand(exe, fileURL); startErr == nil {
						return nil
					}
				}
			}
			if ext != "" {
				if exe, err := deps.assocExe(ext); err == nil && exe != "" && isKnownBrowserExecutable(exe) {
					if startErr := deps.startCommand(exe, fileURL); startErr == nil {
						return nil
					}
				}
			}
		}
		if deps.shellExecute != nil {
			return deps.shellExecute(cleanPath, workDir)
		}
		return errors.New("无法启动系统浏览器打开该网页。")
	}

	if hasURLSuffix && deps.assocExe != nil && deps.startCommand != nil && ext != "" {
		if exe, err := deps.assocExe(ext); err == nil && exe != "" {
			if isKnownBrowserExecutable(exe) {
				if startErr := deps.startCommand(exe, fileURL); startErr == nil {
					return nil
				}
			} else if ext == ".pdf" {
				if page, ok := extractPDFPageNumber(fragment); ok {
					if args, supported := pdfViewerPageArgs(exe, page, cleanPath); supported {
						if startErr := deps.startCommand(exe, args...); startErr == nil {
							return nil
						}
					}
				}
			}
		}
	}

	if deps.shellExecute != nil {
		return deps.shellExecute(cleanPath, workDir)
	}
	return errors.New("无法使用系统默认程序打开该文件。")
}

// isKnownBrowserExecutable 判断关联程序是否为已知支持 file:///...#fragment 的现代浏览器。
func isKnownBrowserExecutable(exePath string) bool {
	base := strings.ToLower(strings.TrimSpace(filepath.Base(exePath)))
	return knownBrowserExes[base]
}

// isSelfOrEditorExecutable 避免将浏览器启动回退误路由回稿纸自身或常见代码编辑器。
func isSelfOrEditorExecutable(exePath string) bool {
	base := strings.ToLower(strings.TrimSpace(filepath.Base(exePath)))
	return nonBrowserEditorExes[base]
}

// extractPDFPageNumber 从 #page=22 或 #page=22&zoom=150 中提取正整数页码。
func extractPDFPageNumber(fragment string) (int, bool) {
	m := pdfPageFragmentPattern.FindStringSubmatch(strings.TrimSpace(fragment))
	if len(m) < 2 {
		return 0, false
	}
	n, err := strconv.Atoi(m[1])
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

// pdfViewerPageArgs 为常见原生 PDF 阅读器构造带页码定位的命令行参数。
func pdfViewerPageArgs(exePath string, page int, cleanPath string) ([]string, bool) {
	base := strings.ToLower(strings.TrimSpace(filepath.Base(exePath)))
	pageStr := strconv.Itoa(page)
	if strings.HasPrefix(base, "sumatrapdf") {
		return []string{"-page", pageStr, cleanPath}, true
	}
	if adobeLikePDFViewerExes[base] {
		return []string{"/A", "page=" + pageStr, cleanPath}, true
	}
	return nil, false
}

// assocQueryExecutable 通过 shlwapi!AssocQueryStringW 查询文件后缀或 URL 协议对应的默认可执行文件路径。
func assocQueryExecutable(assoc string) (string, error) {
	trimmed := strings.TrimSpace(assoc)
	if trimmed == "" {
		return "", errors.New("empty assoc")
	}
	assocPtr, err := windows.UTF16PtrFromString(trimmed)
	if err != nil {
		return "", err
	}
	verbPtr, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return "", err
	}

	var size uint32
	hr, _, _ := procAssocQueryStringW.Call(
		assocfNone,
		assocStrExecutable,
		uintptr(unsafe.Pointer(assocPtr)),
		uintptr(unsafe.Pointer(verbPtr)),
		0,
		uintptr(unsafe.Pointer(&size)),
	)
	// 第一步查询长度通常返回 S_FALSE (1)；负值表示无关联或查询失败。
	if int32(hr) < 0 || size == 0 || size > 32768 {
		return "", fmt.Errorf("AssocQueryStringW(%s) length failed: 0x%x", trimmed, uint32(hr))
	}

	buf := make([]uint16, size)
	hr, _, _ = procAssocQueryStringW.Call(
		assocfNone,
		assocStrExecutable,
		uintptr(unsafe.Pointer(assocPtr)),
		uintptr(unsafe.Pointer(verbPtr)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&size)),
	)
	if int32(hr) < 0 {
		return "", fmt.Errorf("AssocQueryStringW(%s) query failed: 0x%x", trimmed, uint32(hr))
	}

	exePath := strings.Trim(strings.TrimSpace(windows.UTF16ToString(buf)), `"`)
	if exePath == "" {
		return "", errors.New("empty executable path")
	}
	info, statErr := os.Stat(exePath)
	if statErr != nil || info.IsDir() {
		return "", fmt.Errorf("associated executable unavailable: %s", exePath)
	}
	return exePath, nil
}

// startDetachedProcess 启动外部浏览器或 PDF 查看器并立即释放进程句柄，防止句柄泄漏。
func startDetachedProcess(exePath string, args ...string) error {
	cmd := exec.Command(exePath, args...)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("启动系统查看器失败：%w", err)
	}
	if cmd.Process != nil {
		_ = cmd.Process.Release()
	}
	return nil
}

// shellExecuteOpen 使用 ShellExecuteW("open", filePath) 打开已校验的本地文件。
func shellExecuteOpen(filePath, workDir string) error {
	verbPtr, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return errors.New("无法打开目标文件。")
	}
	filePtr, err := windows.UTF16PtrFromString(filePath)
	if err != nil {
		return errors.New("无法打开目标文件。")
	}
	var dirArg uintptr
	if workDir != "" {
		if dirPtr, dirErr := windows.UTF16PtrFromString(workDir); dirErr == nil {
			dirArg = uintptr(unsafe.Pointer(dirPtr))
		}
	}

	r, _, _ := procShellExecuteWLocal.Call(
		0,
		uintptr(unsafe.Pointer(verbPtr)),
		uintptr(unsafe.Pointer(filePtr)),
		0,
		dirArg,
		swShowNormal,
	)
	if r <= 32 {
		return fmt.Errorf("无法使用系统默认程序打开该文件（错误码 %d）。", r)
	}
	return nil
}
