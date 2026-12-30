//go:build windows

// 本文件测试 MoveFileEx 与 ACL 加固的瞬态文件锁重试、降权重启三级回退以及 64 KB 有界诊断日志。
package setup

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func newFakeRetryClock() (retryClock, *time.Duration, *[]time.Duration) {
	cur := time.Date(2026, 12, 30, 13, 0, 0, 0, time.UTC)
	var total time.Duration
	var sleeps []time.Duration
	clock := retryClock{
		now: func() time.Time { return cur },
		sleep: func(d time.Duration) {
			total += d
			sleeps = append(sleeps, d)
			cur = cur.Add(d)
		},
	}
	return clock, &total, &sleeps
}

func TestWriteFileAtomicTransientLockRetry(t *testing.T) {
	t.Run("前3次遇到瞬态锁错误后第4次成功落盘并记录重试日志", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, ExeName)
		if err := os.WriteFile(target, []byte("old-0.7.0"), 0o644); err != nil {
			t.Fatal(err)
		}

		clock, _, sleeps := newFakeRetryClock()
		transientErrs := []error{
			windows.ERROR_ACCESS_DENIED,
			windows.ERROR_SHARING_VIOLATION,
			windows.ERROR_LOCK_VIOLATION,
		}
		attempts := 0
		var logs []string

		err := writeFileAtomicWith(
			target,
			[]byte("new-0.8.2"),
			func(src, dst string) error {
				attempts++
				if attempts <= len(transientErrs) {
					return transientErrs[attempts-1]
				}
				return moveFileExReplace(src, dst)
			},
			clock,
			func(format string, args ...any) {
				logs = append(logs, fmt.Sprintf(format, args...))
			},
		)
		if err != nil {
			t.Fatalf("writeFileAtomicWith 预期重试后成功，实际报错：%v", err)
		}
		if attempts != 4 || len(*sleeps) != 3 || len(logs) != 3 {
			t.Fatalf("attempts=%d sleeps=%v logs=%d", attempts, *sleeps, len(logs))
		}
		got, err := os.ReadFile(target)
		if err != nil || string(got) != "new-0.8.2" {
			t.Fatalf("替换后文件内容异常：got=%q err=%v", got, err)
		}
		entries, _ := os.ReadDir(dir)
		if len(entries) != 1 || entries[0].Name() != ExeName {
			t.Fatalf("存在残留临时文件：%+v", entries)
		}
	})

	t.Run("持续占用超出5秒上限后报错并清理临时文件", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, ExeName)
		clock, totalSlept, _ := newFakeRetryClock()
		attempts := 0

		err := writeFileAtomicWith(
			target,
			[]byte("payload"),
			func(string, string) error {
				attempts++
				return windows.ERROR_SHARING_VIOLATION
			},
			clock,
			nil,
		)
		if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			t.Fatalf("期望返回 ERROR_SHARING_VIOLATION，实际：%v", err)
		}
		if *totalSlept != transientMoveMaxWait || attempts < 5 {
			t.Fatalf("totalSlept=%v attempts=%d, want %v", *totalSlept, attempts, transientMoveMaxWait)
		}
		entries, _ := os.ReadDir(dir)
		if len(entries) != 0 {
			t.Fatalf("失败后应清理所有临时文件，残留：%+v", entries)
		}
	})

	t.Run("非瞬态锁错误立即失败零重试", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, ExeName)
		clock, totalSlept, _ := newFakeRetryClock()
		attempts := 0

		err := writeFileAtomicWith(
			target,
			[]byte("payload"),
			func(string, string) error {
				attempts++
				return windows.ERROR_DISK_FULL
			},
			clock,
			nil,
		)
		if !errors.Is(err, windows.ERROR_DISK_FULL) {
			t.Fatalf("期望返回 ERROR_DISK_FULL，实际：%v", err)
		}
		if attempts != 1 || *totalSlept != 0 {
			t.Fatalf("非锁错误不应重试：attempts=%d slept=%v", attempts, *totalSlept)
		}
	})
}

func TestPerformInstallRetriesMoveAndHardenPermissionsOnTransientLock(t *testing.T) {
	tmp := t.TempDir()
	installDir := filepath.Join(tmp, CompanyName)
	startMenuLnk := filepath.Join(tmp, "startmenu", AppName+".lnk")
	clock, _, _ := newFakeRetryClock()

	moveCalls := 0
	aclCalls := 0
	var logs []string

	err := performInstallWith(
		InstallOptions{InstallDir: installDir, DesktopShortcut: false, RegisterOpenWith: false},
		[]byte("app-new"),
		[]byte("uninst-new"),
		nil,
		installDeps{
			isAppRunning:   func() bool { return false },
			ensureWebView2: func(func(string)) error { return nil },
			reg:            newMemRegStore(),
			notifyShell:    func() {},
			createShortcut: CreateShortcut,
			startMenuPaths: func() []string { return []string{startMenuLnk} },
			desktopPaths:   func() []string { return nil },
			moveFile: func(src, dst string) error {
				moveCalls++
				if moveCalls <= 2 {
					return windows.ERROR_ACCESS_DENIED
				}
				return moveFileExReplace(src, dst)
			},
			hardenPermissions: func(string, ...string) error {
				aclCalls++
				if aclCalls < 3 {
					return fmt.Errorf("设置权限失败：%w", windows.ERROR_SHARING_VIOLATION)
				}
				return nil
			},
			clock: clock,
			logf: func(format string, args ...any) {
				logs = append(logs, fmt.Sprintf(format, args...))
			},
		},
	)
	if err != nil {
		t.Fatalf("performInstallWith 预期瞬态锁重试后成功，实际报错：%v", err)
	}
	if moveCalls != 4 || aclCalls != 3 {
		t.Fatalf("预期 moveCalls=4 (2次锁重试+2个文件) 且 aclCalls=3，实际 moveCalls=%d aclCalls=%d", moveCalls, aclCalls)
	}
	if len(logs) != 4 {
		t.Fatalf("预期记录 4 条瞬态锁重试日志，实际 %d: %v", len(logs), logs)
	}
}

func TestLaunchInstalledAppDeElevatedFallbackChain(t *testing.T) {
	dir := filepath.Join(t.TempDir(), CompanyName)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	exePath := filepath.Join(dir, ExeName)
	if err := os.WriteFile(exePath, []byte("MZ"), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Run("提权状态下优先使用桌面 Shell 令牌启动成功", func(t *testing.T) {
		explorerCalled := false
		directCalled := false
		var gotExe, gotDir string

		err := launchInstalledAppWith(dir, launchDeps{
			isElevated: func() bool { return true },
			launchViaShellToken: func(exe, workDir string) (uint32, error) {
				gotExe, gotDir = exe, workDir
				return 9999, nil
			},
			startExplorer: func(string) error { explorerCalled = true; return nil },
			launchDirect:  func(string, string) error { directCalled = true; return nil },
		})
		if err != nil {
			t.Fatalf("期望成功，实际报错：%v", err)
		}
		if gotExe != exePath || gotDir != dir || explorerCalled || directCalled {
			t.Fatalf("异常调用状态：exe=%q dir=%q explorer=%v direct=%v", gotExe, gotDir, explorerCalled, directCalled)
		}
	})

	t.Run("Shell 令牌失败后回退 explorer.exe 且检测到新进程即成功", func(t *testing.T) {
		clock, _, _ := newFakeRetryClock()
		polls := 0
		directCalled := false

		err := launchInstalledAppWith(dir, launchDeps{
			isElevated:          func() bool { return true },
			launchViaShellToken: func(string, string) (uint32, error) { return 0, errors.New("seclogon disabled") },
			snapshotAppPIDs: func() map[uint32]struct{} {
				polls++
				if polls >= 3 {
					return map[uint32]struct{}{4321: {}}
				}
				return map[uint32]struct{}{}
			},
			isAppRunning:         func() bool { return false },
			startExplorer:        func(string) error { return nil },
			launchDirect:         func(string, string) error { directCalled = true; return nil },
			clock:                clock,
			explorerVerifyWindow: 2 * time.Second,
			explorerPollInterval: 150 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("期望 explorer 校验通过，实际报错：%v", err)
		}
		if directCalled || polls < 3 {
			t.Fatalf("directCalled=%v polls=%d", directCalled, polls)
		}
	})

	t.Run("explorer.exe 返回 nil 但未拉起新进程时自动回退直接启动", func(t *testing.T) {
		clock, totalSlept, _ := newFakeRetryClock()
		directCalled := false

		err := launchInstalledAppWith(dir, launchDeps{
			isElevated:           func() bool { return true },
			launchViaShellToken:  func(string, string) (uint32, error) { return 0, errors.New("no shell") },
			snapshotAppPIDs:      func() map[uint32]struct{} { return map[uint32]struct{}{} },
			isAppRunning:         func() bool { return false },
			startExplorer:        func(string) error { return nil },
			launchDirect:         func(string, string) error { directCalled = true; return nil },
			clock:                clock,
			explorerVerifyWindow: 1 * time.Second,
			explorerPollInterval: 200 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("期望回退 direct launch 成功，实际报错：%v", err)
		}
		if !directCalled || *totalSlept != 1*time.Second {
			t.Fatalf("directCalled=%v totalSlept=%v", directCalled, *totalSlept)
		}
	})

	t.Run("非提权状态下直接启动并跳过降权步骤", func(t *testing.T) {
		shellCalled := false
		explorerCalled := false
		directCalled := false

		err := launchInstalledAppWith(dir, launchDeps{
			isElevated:          func() bool { return false },
			launchViaShellToken: func(string, string) (uint32, error) { shellCalled = true; return 0, nil },
			startExplorer:       func(string) error { explorerCalled = true; return nil },
			launchDirect:        func(string, string) error { directCalled = true; return nil },
		})
		if err != nil || shellCalled || explorerCalled || !directCalled {
			t.Fatalf("err=%v shell=%v explorer=%v direct=%v", err, shellCalled, explorerCalled, directCalled)
		}
	})

	t.Run("三级启动全部失败或可执行文件缺失时返回错误", func(t *testing.T) {
		clock, _, _ := newFakeRetryClock()
		err := launchInstalledAppWith(dir, launchDeps{
			isElevated:          func() bool { return true },
			launchViaShellToken: func(string, string) (uint32, error) { return 0, errors.New("shell err") },
			startExplorer:       func(string) error { return errors.New("explorer err") },
			launchDirect:        func(string, string) error { return errors.New("direct err") },
			clock:               clock,
		})
		if err == nil || !strings.Contains(err.Error(), "direct err") {
			t.Fatalf("期望返回 direct err，实际：%v", err)
		}

		if err := launchInstalledAppWith(filepath.Join(t.TempDir(), "missing"), launchDeps{}); err == nil {
			t.Fatal("缺少主程序文件时应报错")
		}
	})
}

func TestBoundedUpdateLogTruncation(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "Foolscap", "update.log")
	lineBody := strings.Repeat("x", 1000)

	// 写入约 90 KB，超过 64 KB 上限触发自动截断。
	for i := 0; i < 90; i++ {
		writeUpdateLogLine(logPath, maxUpdateLogBytes, fmt.Sprintf("[line-%03d] %s\n", i, lineBody))
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("读取日志失败：%v", err)
	}
	if len(raw) > maxUpdateLogBytes {
		t.Fatalf("日志大小 %d 超过上限 %d", len(raw), maxUpdateLogBytes)
	}
	if !bytes.Contains(raw, []byte("[line-089]")) {
		t.Fatalf("截断后必须保留最新日志行 [line-089]")
	}
	if bytes.Contains(raw, []byte("[line-000]")) {
		t.Fatalf("最旧日志行 [line-000] 应已被截断淘汰")
	}
	if !bytes.HasPrefix(raw, []byte("[line-")) {
		t.Fatalf("截断后首行应对齐到完整行开头，实际前缀：%q", raw[:min(24, len(raw))])
	}
}
