//go:build windows

// 本文件负责检测系统是否已安装 Microsoft Edge WebView2 运行时，缺失时静默下载并引导安装。
package setup

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

const (
	webview2ClientGUID       = `{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`
	webview2HKLMWow64Path    = `SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\` + webview2ClientGUID
	webview2HKLMNativePath   = `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + webview2ClientGUID
	webview2HKCUPath         = `Software\Microsoft\EdgeUpdate\Clients\` + webview2ClientGUID
	webview2BootstrapperURL  = "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
	webview2BootstrapperName = "MicrosoftEdgeWebview2Setup.exe"
	webview2HTTPTimeout      = 2 * time.Minute
)

// IsWebView2Installed 检查本机（系统级或当前用户级）是否已安装有效的 WebView2 运行时。
func IsWebView2Installed() bool {
	return isWebView2InstalledWith(winRegStore{})
}

// EnsureWebView2 确保本机已安装 WebView2 运行时；若未安装，则在临时目录下载并静默运行官方引导程序。
func EnsureWebView2(report func(string)) error {
	if IsWebView2Installed() {
		return nil
	}

	if report != nil {
		report("正在下载 WebView2 运行时…")
	}

	tmpDir, err := os.MkdirTemp("", "foolscap-webview2-*")
	if err != nil {
		return fmt.Errorf("无法创建临时目录以下载 WebView2 运行时：%w", err)
	}
	defer os.RemoveAll(tmpDir)

	setupPath := filepath.Join(tmpDir, webview2BootstrapperName)
	if err := downloadFile(webview2BootstrapperURL, setupPath); err != nil {
		return fmt.Errorf("下载 WebView2 运行时失败，请检查网络连接后重试：%w", err)
	}

	if report != nil {
		report("正在安装 WebView2 运行时…")
	}

	cmd := exec.Command(setupPath, "/silent", "/install")
	cmd.Dir = tmpDir
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
	}
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("安装 WebView2 运行时失败：%w", err)
	}

	if !IsWebView2Installed() {
		return fmt.Errorf("未检测到已安装的 WebView2 运行时，请手动安装 Microsoft Edge WebView2 后重试。")
	}
	return nil
}

func isWebView2InstalledWith(store regStore) bool {
	checks := []struct {
		root regRoot
		path string
	}{
		{regHKLM, webview2HKLMWow64Path},
		{regHKLM, webview2HKLMNativePath},
		{regHKCU, webview2HKCUPath},
	}
	for _, c := range checks {
		pv, err := store.getString(c.root, c.path, "pv")
		if err == nil && isValidWebView2Version(pv) {
			return true
		}
	}
	return false
}

func isValidWebView2Version(pv string) bool {
	trimmed := strings.TrimSpace(pv)
	return trimmed != "" && trimmed != "0.0.0.0"
}

func downloadFile(rawURL, dstPath string) error {
	client := &http.Client{Timeout: webview2HTTPTimeout}
	resp, err := client.Get(rawURL)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("服务器返回异常状态码 %d", resp.StatusCode)
	}

	f, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o700)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(f, resp.Body)
	closeErr := f.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}
