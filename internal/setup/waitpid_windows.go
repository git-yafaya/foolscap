//go:build windows

// 本文件实现静默自动更新所需的旧实例退出等待（PID 与单实例互斥体双阶段等待）及既有安装偏好探测。
package setup

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

const (
	defaultWaitExitTimeout = 15 * time.Second
	minMutexWaitGrace      = 3 * time.Second
	mutexPollInterval      = 100 * time.Millisecond
)

type waitExitDeps struct {
	waitPID       func(pid int, timeout time.Duration) error
	isAppRunning  func() bool
	now           func() time.Time
	sleep         func(time.Duration)
	pollInterval  time.Duration
	minMutexGrace time.Duration
}

// WaitForAppExit 等待指定进程退出，随后轮询确认 Wails 单实例互斥体已释放，确保静默覆盖安装不被运行锁拦截。
func WaitForAppExit(pid int, timeout time.Duration) error {
	return waitForAppExitWith(pid, timeout, defaultWaitExitDeps())
}

// QueryProcessImagePath 查询指定 PID 的完整可执行文件绝对路径，供旧版客户端未传 --target-dir 时原地识别安装目录。
func QueryProcessImagePath(pid int) (string, error) {
	if pid <= 0 || int64(pid) > math.MaxUint32 {
		return "", fmt.Errorf("无效进程号 %d", pid)
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)

	buf := make([]uint16, windows.MAX_PATH)
	for {
		size := uint32(len(buf))
		err := windows.QueryFullProcessImageName(handle, 0, &buf[0], &size)
		if err == nil {
			return cleanInstallDir(windows.UTF16ToString(buf[:size])), nil
		}
		if errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) && len(buf) < 32768 {
			buf = make([]uint16, len(buf)*2)
			continue
		}
		return "", err
	}
}

// DetectInstalledDirFromPID 在旧进程退出前查询其可执行文件目录；仅当目录包含常规 uninstall.exe 且合法时返回该精确目录。
func DetectInstalledDirFromPID(pid int) string {
	return detectInstalledDirFromPIDWith(pid, QueryProcessImagePath, isRegularFile)
}

func detectInstalledDirFromPIDWith(
	pid int,
	queryImagePath func(int) (string, error),
	checkRegularFile func(string) bool,
) string {
	if pid <= 0 || queryImagePath == nil {
		return ""
	}
	exePath, err := queryImagePath(pid)
	if err != nil || strings.TrimSpace(exePath) == "" {
		return ""
	}
	dir := cleanInstallDir(filepath.Dir(exePath))
	if dir == "" || ValidateInstallDir(dir) != nil {
		return ""
	}
	if checkRegularFile == nil {
		checkRegularFile = isRegularFile
	}
	if !checkRegularFile(filepath.Join(dir, UninstallExeName)) {
		return ""
	}
	return dir
}

func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode().IsRegular()
}

// DetectExistingInstallPreferences 探测本机已有安装偏好；若已安装则保留原快捷方式、“打开方式”与默认程序状态，首次安装默认开启快捷方式与“打开方式”。
func DetectExistingInstallPreferences(cliSetDefault bool) InstallOptions {
	return detectExistingInstallPreferencesWith(cliSetDefault, winRegStore{}, desktopShortcutCandidates)
}

func defaultWaitExitDeps() waitExitDeps {
	return waitExitDeps{
		waitPID:       waitForProcessExit,
		isAppRunning:  IsAppRunning,
		now:           time.Now,
		sleep:         time.Sleep,
		pollInterval:  mutexPollInterval,
		minMutexGrace: minMutexWaitGrace,
	}
}

func waitForAppExitWith(pid int, timeout time.Duration, deps waitExitDeps) error {
	if timeout <= 0 {
		timeout = defaultWaitExitTimeout
	}
	if deps.now == nil {
		deps.now = time.Now
	}
	if deps.sleep == nil {
		deps.sleep = time.Sleep
	}
	if deps.pollInterval <= 0 {
		deps.pollInterval = mutexPollInterval
	}
	if deps.minMutexGrace < 0 {
		deps.minMutexGrace = 0
	}

	start := deps.now()
	if pid > 0 && deps.waitPID != nil {
		if err := deps.waitPID(pid, timeout); err != nil {
			return err
		}
	}

	// 计算互斥体释放的剩余等待时长，并至少保留 minMutexGrace（默认 3 秒），确保内核完成互斥体句柄回收。
	remaining := timeout - deps.now().Sub(start)
	if remaining < deps.minMutexGrace {
		remaining = deps.minMutexGrace
	}

	if deps.isAppRunning == nil || !deps.isAppRunning() {
		return nil
	}

	deadline := deps.now().Add(remaining)
	for {
		now := deps.now()
		if !now.Before(deadline) {
			break
		}
		step := deps.pollInterval
		if left := deadline.Sub(now); left < step {
			step = left
		}
		deps.sleep(step)
		if !deps.isAppRunning() {
			return nil
		}
	}
	return fmt.Errorf("等待稿纸退出并释放单实例锁超时：%w", ErrAppRunning)
}

func waitForProcessExit(pid int, timeout time.Duration) error {
	if pid <= 0 || int64(pid) > math.MaxUint32 {
		return nil
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		// 目标进程已退出或句柄不可打开时，交由后续互斥体轮询兜底确认。
		return nil
	}
	defer windows.CloseHandle(handle)

	event, waitErr := windows.WaitForSingleObject(handle, durationToWaitMillis(timeout))
	switch event {
	case windows.WAIT_OBJECT_0:
		return nil
	case uint32(windows.WAIT_TIMEOUT):
		return fmt.Errorf("等待进程 %d 退出超时：%w", pid, ErrAppRunning)
	default:
		if waitErr != nil {
			return fmt.Errorf("等待进程 %d 退出失败：%w", pid, waitErr)
		}
		return fmt.Errorf("等待进程 %d 退出返回异常状态（0x%08X）", pid, event)
	}
}

func durationToWaitMillis(d time.Duration) uint32 {
	if d <= 0 {
		return 0
	}
	ms := d.Milliseconds()
	if ms == 0 {
		return 1
	}
	// 避免溢出或误等于 windows.INFINITE (0xFFFFFFFF)。
	if ms >= math.MaxUint32 {
		return math.MaxUint32 - 1
	}
	return uint32(ms)
}

func detectExistingInstallPreferencesWith(
	cliSetDefault bool,
	store regStore,
	desktopPaths func() []string,
) InstallOptions {
	installed, err := store.keyExists(regHKLM, UninstallRegKey)
	if err != nil || !installed {
		return InstallOptions{
			DesktopShortcut:  true,
			RegisterOpenWith: true,
			SetDefaultApp:    cliSetDefault,
		}
	}

	hasDesktopShortcut := false
	if desktopPaths != nil {
		for _, p := range desktopPaths() {
			if info, statErr := os.Stat(p); statErr == nil && !info.IsDir() {
				hasDesktopShortcut = true
				break
			}
		}
	}

	openWithExists, _ := store.keyExists(regHKLM, openWithAppKeyPath)
	progIDExists, _ := store.keyExists(regHKLM, progIDKeyPath)

	return InstallOptions{
		DesktopShortcut:  hasDesktopShortcut,
		RegisterOpenWith: openWithExists,
		SetDefaultApp:    progIDExists || cliSetDefault,
	}
}
