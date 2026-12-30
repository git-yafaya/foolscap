//go:build windows

// 本文件测试自动更新命令行参数（--wait-pid、--relaunch）、旧进程退出等待与既有安装偏好探测。
package setup

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestParseInstallArgsAutoUpdateFlags(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want InstallCLIArgs
	}{
		{
			name: "静默更新完整参数组合",
			args: []string{"/S", "--wait-pid=4321", "--relaunch"},
			want: InstallCLIArgs{Silent: true, WaitPID: 4321, Relaunch: true},
		},
		{
			name: "忽略大小写解析",
			args: []string{"/s", "--WAIT-PID=9876", "--RELAUNCH"},
			want: InstallCLIArgs{Silent: true, WaitPID: 9876, Relaunch: true},
		},
		{
			name: "非数字 PID 视为 0",
			args: []string{"/S", "--wait-pid=abc", "--relaunch"},
			want: InstallCLIArgs{Silent: true, WaitPID: 0, Relaunch: true},
		},
		{
			name: "零值与负数 PID 视为 0",
			args: []string{"--wait-pid=0"},
			want: InstallCLIArgs{WaitPID: 0},
		},
		{
			name: "负数 PID 视为 0",
			args: []string{"--wait-pid=-42"},
			want: InstallCLIArgs{WaitPID: 0},
		},
		{
			name: "空值 PID 视为 0",
			args: []string{"--wait-pid="},
			want: InstallCLIArgs{WaitPID: 0},
		},
		{
			name: "带空格未加引号目录后紧跟自动更新参数",
			args: []string{`/D=D:\My`, "Apps", "Dir", "--wait-pid=1234", "--relaunch", "/S"},
			want: InstallCLIArgs{
				Silent:     true,
				InstallDir: `D:\My Apps Dir`,
				WaitPID:    1234,
				Relaunch:   true,
			},
		},
		{
			name: "超出 uint32 上限的 PID 视为 0",
			args: []string{"--wait-pid=4294967296"},
			want: InstallCLIArgs{WaitPID: 0},
		},
		{
			name: "无效后续 wait-pid 重置为 0",
			args: []string{"--wait-pid=100", "--wait-pid=invalid"},
			want: InstallCLIArgs{WaitPID: 0},
		},
		{
			name: "精确 --target-dir 单参数含空格与引号",
			args: []string{"/S", "--wait-pid=555", "--relaunch", `--target-dir="E:\My Custom Editor"`},
			want: InstallCLIArgs{Silent: true, WaitPID: 555, Relaunch: true, TargetDir: `E:\My Custom Editor`},
		},
		{
			name: "精确 --target-dir 未加引号含空格后跟其他开关",
			args: []string{"/S", `--target-dir=E:\My`, "Apps", "Editor", "--relaunch"},
			want: InstallCLIArgs{Silent: true, Relaunch: true, TargetDir: `E:\My Apps Editor`},
		},
		{
			name: "空值 --target-dir 返回空串",
			args: []string{"/S", "--target-dir="},
			want: InstallCLIArgs{Silent: true, TargetDir: ""},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseInstallArgs(tc.args)
			if got != tc.want {
				t.Fatalf("ParseInstallArgs(%v) = %+v, want %+v", tc.args, got, tc.want)
			}
		})
	}
}

func TestWaitForAppExitBehavior(t *testing.T) {
	t.Run("进程退出后等待互斥体释放并成功返回", func(t *testing.T) {
		var waitPIDCalled int
		var waitTimeout time.Duration
		polls := 0
		var slept []time.Duration
		cur := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)

		err := waitForAppExitWith(1234, 15*time.Second, waitExitDeps{
			waitPID: func(pid int, timeout time.Duration) error {
				waitPIDCalled = pid
				waitTimeout = timeout
				cur = cur.Add(200 * time.Millisecond)
				return nil
			},
			isAppRunning: func() bool {
				polls++
				return polls < 3
			},
			now: func() time.Time { return cur },
			sleep: func(d time.Duration) {
				slept = append(slept, d)
				cur = cur.Add(d)
			},
			pollInterval:  100 * time.Millisecond,
			minMutexGrace: 3 * time.Second,
		})
		if err != nil {
			t.Fatalf("期望等待成功，实际报错：%v", err)
		}
		if waitPIDCalled != 1234 || waitTimeout != 15*time.Second {
			t.Fatalf("waitPID 调用参数异常：pid=%d timeout=%v", waitPIDCalled, waitTimeout)
		}
		if polls != 3 || len(slept) != 2 {
			t.Fatalf("互斥体轮询次数异常：polls=%d slept=%v", polls, slept)
		}
	})

	t.Run("进程接近总超时才退出时互斥体仍至少保留3秒宽限", func(t *testing.T) {
		cur := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
		var totalSlept time.Duration

		err := waitForAppExitWith(4321, 5*time.Second, waitExitDeps{
			waitPID: func(int, time.Duration) error {
				// 进程耗时 4.5s 才退出，剩余仅 0.5s，应自动补足到 3s。
				cur = cur.Add(4500 * time.Millisecond)
				return nil
			},
			isAppRunning: func() bool {
				return totalSlept < 2500*time.Millisecond
			},
			now: func() time.Time { return cur },
			sleep: func(d time.Duration) {
				totalSlept += d
				cur = cur.Add(d)
			},
			pollInterval:  100 * time.Millisecond,
			minMutexGrace: 3 * time.Second,
		})
		if err != nil {
			t.Fatalf("互斥体在 3 秒宽限内释放应成功，实际报错：%v", err)
		}
		if totalSlept != 2500*time.Millisecond {
			t.Fatalf("预期等待 2.5s，实际 %v", totalSlept)
		}
	})

	t.Run("互斥体超时未释放返回 ErrAppRunning", func(t *testing.T) {
		cur := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
		var totalSlept time.Duration

		err := waitForAppExitWith(0, 1*time.Second, waitExitDeps{
			waitPID: func(int, time.Duration) error {
				t.Fatal("pid 为 0 时不应调用 waitPID")
				return nil
			},
			isAppRunning: func() bool { return true },
			now:          func() time.Time { return cur },
			sleep: func(d time.Duration) {
				totalSlept += d
				cur = cur.Add(d)
			},
			pollInterval:  100 * time.Millisecond,
			minMutexGrace: 3 * time.Second,
		})
		if !errors.Is(err, ErrAppRunning) {
			t.Fatalf("互斥体超时未释放应返回 ErrAppRunning，实际：%v", err)
		}
		if totalSlept != 3*time.Second {
			t.Fatalf("预期至少轮询满 3s，实际 %v", totalSlept)
		}
	})

	t.Run("真实短生命周期子进程退出与已退出 PID", func(t *testing.T) {
		cmd := exec.Command("cmd.exe", "/d", "/c", "exit 0")
		if err := cmd.Start(); err != nil {
			t.Fatalf("启动测试子进程失败：%v", err)
		}
		childPID := cmd.Process.Pid

		doneCh := make(chan error, 1)
		go func() {
			doneCh <- cmd.Wait()
		}()

		// 使用独立隔离的互斥体名，避免受宿主机是否打开稿纸影响。
		testMutexName := fmt.Sprintf("foolscap-waitpid-test-%d-%d", os.Getpid(), time.Now().UnixNano())
		if err := waitForAppExitWith(childPID, 5*time.Second, waitExitDeps{
			waitPID:       waitForProcessExit,
			isAppRunning:  func() bool { return isMutexHeld(testMutexName) },
			pollInterval:  20 * time.Millisecond,
			minMutexGrace: 200 * time.Millisecond,
		}); err != nil {
			t.Fatalf("等待真实短子进程退出失败：%v", err)
		}
		<-doneCh

		// 对已退出的 PID 再次调用也应直接通过。
		if err := waitForAppExitWith(childPID, 2*time.Second, waitExitDeps{
			waitPID:       waitForProcessExit,
			isAppRunning:  func() bool { return isMutexHeld(testMutexName) },
			pollInterval:  20 * time.Millisecond,
			minMutexGrace: 200 * time.Millisecond,
		}); err != nil {
			t.Fatalf("对已退出 PID 调用应返回 nil，实际：%v", err)
		}
	})

	t.Run("真实未退出进程触发等待超时", func(t *testing.T) {
		// 等待当前测试进程自身必然在短超时内触发 WAIT_TIMEOUT。
		err := waitForProcessExit(os.Getpid(), 60*time.Millisecond)
		if !errors.Is(err, ErrAppRunning) {
			t.Fatalf("等待未退出进程应返回 ErrAppRunning，实际：%v", err)
		}
	})

	t.Run("真实 Windows 命名互斥体异步释放后立即通过", func(t *testing.T) {
		testMutexName := fmt.Sprintf("foolscap-waitpid-mutex-%d-%d", os.Getpid(), time.Now().UnixNano())
		namePtr, err := windows.UTF16PtrFromString(testMutexName)
		if err != nil {
			t.Fatal(err)
		}
		handle, err := windows.CreateMutex(nil, false, namePtr)
		if err != nil {
			t.Fatalf("CreateMutex 失败：%v", err)
		}
		released := make(chan struct{})
		go func() {
			time.Sleep(120 * time.Millisecond)
			_ = windows.CloseHandle(handle)
			close(released)
		}()

		err = waitForAppExitWith(0, 3*time.Second, waitExitDeps{
			isAppRunning:  func() bool { return isMutexHeld(testMutexName) },
			pollInterval:  30 * time.Millisecond,
			minMutexGrace: 1 * time.Second,
		})
		<-released
		if err != nil {
			t.Fatalf("互斥体异步释放后应返回 nil，实际：%v", err)
		}
	})
}

func TestDetectExistingInstallPreferences(t *testing.T) {
	t.Run("首次安装默认开启快捷方式与打开方式", func(t *testing.T) {
		store := newMemRegStore()
		got := detectExistingInstallPreferencesWith(false, store, func() []string { return nil })
		if !got.DesktopShortcut || !got.RegisterOpenWith || got.SetDefaultApp {
			t.Fatalf("首次安装默认偏好不符合预期：%+v", got)
		}

		gotWithDefault := detectExistingInstallPreferencesWith(true, store, func() []string { return nil })
		if !gotWithDefault.DesktopShortcut || !gotWithDefault.RegisterOpenWith || !gotWithDefault.SetDefaultApp {
			t.Fatalf("首次安装带 /DEFAULT 偏好不符合预期：%+v", gotWithDefault)
		}
	})

	t.Run("已有安装保留全部关闭的偏好状态", func(t *testing.T) {
		tmp := t.TempDir()
		store := newMemRegStore()
		_ = store.setString(regHKLM, UninstallRegKey, "DisplayName", AppName)

		missingLnk := filepath.Join(tmp, AppName+".lnk")
		got := detectExistingInstallPreferencesWith(false, store, func() []string { return []string{missingLnk} })
		if got.DesktopShortcut || got.RegisterOpenWith || got.SetDefaultApp {
			t.Fatalf("已有安装应保留全部未勾选状态：%+v", got)
		}
	})

	t.Run("已有安装保留既有快捷方式打开方式与默认程序", func(t *testing.T) {
		tmp := t.TempDir()
		store := newMemRegStore()
		_ = store.setString(regHKLM, UninstallRegKey, "DisplayName", AppName)
		_ = store.setString(regHKLM, openWithAppKeyPath, "FriendlyAppName", AppName)
		_ = store.setString(regHKLM, progIDKeyPath, "", progIDDescription)

		missingPublic := filepath.Join(tmp, "public", AppName+".lnk")
		existingUser := filepath.Join(tmp, "user", AppName+".lnk")
		if err := os.MkdirAll(filepath.Dir(existingUser), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(existingUser, []byte("lnk"), 0o644); err != nil {
			t.Fatal(err)
		}

		got := detectExistingInstallPreferencesWith(false, store, func() []string {
			return []string{missingPublic, existingUser}
		})
		if !got.DesktopShortcut || !got.RegisterOpenWith || !got.SetDefaultApp {
			t.Fatalf("已有安装应保留全部已启用状态：%+v", got)
		}
	})

	t.Run("已有安装未设默认程序时传入 /DEFAULT 仍启用默认程序", func(t *testing.T) {
		store := newMemRegStore()
		_ = store.setString(regHKLM, UninstallRegKey, "DisplayName", AppName)
		_ = store.setString(regHKLM, openWithAppKeyPath, "FriendlyAppName", AppName)

		got := detectExistingInstallPreferencesWith(true, store, func() []string { return nil })
		if got.DesktopShortcut || !got.RegisterOpenWith || !got.SetDefaultApp {
			t.Fatalf("传入 /DEFAULT 时 SetDefaultApp 应为 true：%+v", got)
		}
	})
}

func TestValidateInstallDirAndDetectInstalledDirFromPID(t *testing.T) {
	for _, valid := range []string{
		`D:\Foolscap`,
		`E:\My Custom Editor`,
		`C:\Program Files\Foolscap`,
	} {
		if err := ValidateInstallDir(valid); err != nil {
			t.Errorf("ValidateInstallDir(%q) failed: %v", valid, err)
		}
	}
	for _, invalid := range []string{
		"",
		"   ",
		"relative\\Foolscap",
		`D:\`,
		`C:`,
		`\\server\share\Foolscap`,
		`\\.\D:\Foolscap`,
		`\\?\D:\Foolscap`,
		"D:\\bad\x00dir",
	} {
		if err := ValidateInstallDir(invalid); err == nil {
			t.Errorf("ValidateInstallDir(%q) expected error, got nil", invalid)
		}
	}

	// 真实查询当前进程映像路径应返回有效可执行文件路径。
	selfPath, err := QueryProcessImagePath(os.Getpid())
	if err != nil || selfPath == "" || !filepath.IsAbs(selfPath) {
		t.Fatalf("QueryProcessImagePath(self) = (%q, %v)", selfPath, err)
	}
	if _, err := QueryProcessImagePath(0); err == nil {
		t.Fatal("QueryProcessImagePath(0) expected error")
	}

	// 模拟已安装自定义目录（含 uninstall.exe）：返回精确原目录（不追加 \Foolscap）。
	installedDir := filepath.Join(t.TempDir(), "MyMovedEditor")
	if err := os.MkdirAll(installedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installedDir, UninstallExeName), []byte("uninst"), 0o644); err != nil {
		t.Fatal(err)
	}
	gotInstalled := detectInstalledDirFromPIDWith(
		4321,
		func(pid int) (string, error) {
			if pid != 4321 {
				t.Fatalf("unexpected pid %d", pid)
			}
			return filepath.Join(installedDir, ExeName), nil
		},
		isRegularFile,
	)
	if !samePath(gotInstalled, installedDir) {
		t.Fatalf("detectInstalledDirFromPIDWith(installed) = %q, want %q", gotInstalled, installedDir)
	}

	// 模拟散落便携版（无 uninstall.exe）：返回空串以回退 DefaultInstallDir。
	portableDir := filepath.Join(t.TempDir(), "Downloads")
	if err := os.MkdirAll(portableDir, 0o755); err != nil {
		t.Fatal(err)
	}
	gotPortable := detectInstalledDirFromPIDWith(
		4321,
		func(int) (string, error) { return filepath.Join(portableDir, ExeName), nil },
		isRegularFile,
	)
	if gotPortable != "" {
		t.Fatalf("detectInstalledDirFromPIDWith(portable) = %q, want empty", gotPortable)
	}

	// 模拟 uninstall.exe 为目录而非普通文件：必须拒绝。
	fakeDir := filepath.Join(t.TempDir(), "FakeDir")
	if err := os.MkdirAll(filepath.Join(fakeDir, UninstallExeName), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := detectInstalledDirFromPIDWith(
		4321,
		func(int) (string, error) { return filepath.Join(fakeDir, ExeName), nil },
		isRegularFile,
	); got != "" {
		t.Fatalf("dir named uninstall.exe must not be treated as installed dir, got %q", got)
	}
}
