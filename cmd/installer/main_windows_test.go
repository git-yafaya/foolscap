//go:build windows

// 本文件测试安装程序载荷解压、静默模式退出码及图形界面回调绑定。
package main

import (
	"bytes"
	"compress/zlib"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"foolscap/internal/setup"
	"foolscap/internal/setupui"
)

func compressForTest(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w, err := zlib.NewWriterLevel(&buf, zlib.BestCompression)
	if err != nil {
		t.Fatalf("创建 zlib 压缩器失败：%v", err)
	}
	if _, err := w.Write(raw); err != nil {
		t.Fatalf("写入测试载荷失败：%v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("关闭 zlib 压缩器失败：%v", err)
	}
	return buf.Bytes()
}

func TestDecompressPayload(t *testing.T) {
	want := []byte("foolscap-binary-payload-sample")
	got, err := decompressPayload(compressForTest(t, want), setup.ExeName)
	if err != nil {
		t.Fatalf("解压有效载荷失败：%v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("解压结果不一致：got=%q want=%q", got, want)
	}

	if _, err := decompressPayload(nil, setup.ExeName); err == nil {
		t.Fatal("空载荷应返回错误")
	}
	if _, err := decompressPayload([]byte("not-zlib"), setup.ExeName); err == nil {
		t.Fatal("损坏载荷应返回错误")
	}
}

func TestRunInstallerSilentFlow(t *testing.T) {
	appRaw := []byte("APP_BYTES")
	uninstRaw := []byte("UNINST_BYTES")
	appZ := compressForTest(t, appRaw)
	uninstZ := compressForTest(t, uninstRaw)

	t.Run("主程序运行中返回退出码2", func(t *testing.T) {
		performCalled := false
		code := runInstaller([]string{"/S"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return true },
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				performCalled = true
				return nil
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != setup.ExitCodeRunning {
			t.Fatalf("期望退出码 %d，实际 %d", setup.ExitCodeRunning, code)
		}
		if performCalled {
			t.Fatal("主程序运行中不应执行安装")
		}
	})

	t.Run("静默安装默认开启快捷方式与打开方式", func(t *testing.T) {
		var gotOpts setup.InstallOptions
		var gotApp, gotUninst []byte
		code := runInstaller([]string{"/s", `/D=D:\My Tools\Foolscap`}, installRunner{
			defaultDir:   func(cli string) string { return cli },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform: func(opts setup.InstallOptions, appBytes, uninstBytes []byte, _ func(float64, string)) error {
				gotOpts = opts
				gotApp = appBytes
				gotUninst = uninstBytes
				return nil
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != exitCodeOK {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if gotOpts.InstallDir != `D:\My Tools\Foolscap` || !gotOpts.DesktopShortcut || !gotOpts.RegisterOpenWith || gotOpts.SetDefaultApp {
			t.Fatalf("静默安装参数不符合预期：%+v", gotOpts)
		}
		if !bytes.Equal(gotApp, appRaw) || !bytes.Equal(gotUninst, uninstRaw) {
			t.Fatal("解压后的安装载荷与原始字节不一致")
		}
	})

	t.Run("静默安装支持 /DEFAULT 开启默认程序关联", func(t *testing.T) {
		var gotOpts setup.InstallOptions
		code := runInstaller([]string{"/S", "/default", `/D=D:\Foolscap`}, installRunner{
			defaultDir:   func(cli string) string { return cli },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform: func(opts setup.InstallOptions, _, _ []byte, _ func(float64, string)) error {
				gotOpts = opts
				return nil
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != exitCodeOK {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if gotOpts.InstallDir != `D:\Foolscap` || !gotOpts.DesktopShortcut || !gotOpts.RegisterOpenWith || !gotOpts.SetDefaultApp {
			t.Fatalf("静默安装 /DEFAULT 参数不符合预期：%+v", gotOpts)
		}
	})

	t.Run("载荷缺失或安装报错返回非零退出码", func(t *testing.T) {
		code := runInstaller([]string{"/S"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform:      func(setup.InstallOptions, []byte, []byte, func(float64, string)) error { return nil },
			launchApp:    func(string) error { return nil },
			runUI:        func(setupui.Config) int { return 0 },
		})
		if code != exitCodeError {
			t.Fatalf("空载荷时应返回 %d，实际 %d", exitCodeError, code)
		}

		code = runInstaller([]string{"/S"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				return errors.New("write failed")
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != exitCodeError {
			t.Fatalf("安装失败应返回 %d，实际 %d", exitCodeError, code)
		}
	})
}

func TestRunInstallerInteractiveWiring(t *testing.T) {
	appZ := compressForTest(t, []byte("APP"))
	uninstZ := compressForTest(t, []byte("UNINST"))

	var launchedDir string
	var gotOpts setup.InstallOptions
	var conflictChecked bool
	var openedDefaultSettings bool
	code := runInstaller(nil, installRunner{
		defaultDir:   func(string) string { return `D:\Foolscap` },
		normalizeDir: setup.NormalizeSelectedFolder,
		isAppRunning: func() bool { return false },
		perform: func(opts setup.InstallOptions, _, _ []byte, _ func(float64, string)) error {
			gotOpts = opts
			return nil
		},
		launchApp: func(dir string) error {
			launchedDir = dir
			return nil
		},
		hasConflictingUserChoice: func() bool {
			conflictChecked = true
			return true
		},
		openDefaultAppsSettings: func() error {
			openedDefaultSettings = true
			return nil
		},
		runUI: func(cfg setupui.Config) int {
			if cfg.Mode != setupui.ModeInstall || cfg.InitialDir != `D:\Foolscap` {
				t.Fatalf("UI 初始配置异常：mode=%v dir=%q", cfg.Mode, cfg.InitialDir)
			}
			if got := cfg.NormalizePickedDir(`E:\Apps`); got != `E:\Apps\Foolscap` {
				t.Fatalf("NormalizePickedDir 异常：%q", got)
			}
			if err := cfg.OnExecute(setupui.Options{
				InstallDir:       `E:\Apps\Foolscap`,
				DesktopShortcut:  false,
				RegisterOpenWith: true,
				SetDefaultApp:    true,
			}, nil); err != nil {
				t.Fatalf("OnExecute 返回错误：%v", err)
			}
			if cfg.NeedsSystemDefaultPrompt == nil || !cfg.NeedsSystemDefaultPrompt() {
				t.Fatal("NeedsSystemDefaultPrompt 未正确接入")
			}
			if cfg.OnOpenDefaultSettings == nil {
				t.Fatal("OnOpenDefaultSettings 未正确接入")
			}
			cfg.OnOpenDefaultSettings()
			cfg.OnLaunchApp(`E:\Apps\Foolscap`)
			return 0
		},
		appCompressed:  appZ,
		uninstCompress: uninstZ,
	})
	if code != 0 {
		t.Fatalf("期望退出码 0，实际 %d", code)
	}
	if gotOpts.InstallDir != `E:\Apps\Foolscap` || gotOpts.DesktopShortcut || !gotOpts.RegisterOpenWith || !gotOpts.SetDefaultApp || !gotOpts.RemoveUnselected {
		t.Fatalf("OnExecute 传递选项异常：%+v", gotOpts)
	}
	if !conflictChecked {
		t.Fatal("NeedsSystemDefaultPrompt 回调未触发")
	}
	if !openedDefaultSettings {
		t.Fatal("OnOpenDefaultSettings 回调未触发")
	}
	if launchedDir != `E:\Apps\Foolscap` {
		t.Fatalf("OnLaunchApp 路径异常：%q", launchedDir)
	}
}

func TestDefaultInstallRunnerWiring(t *testing.T) {
	r := defaultInstallRunner()
	if r.hasConflictingUserChoice == nil || r.openDefaultAppsSettings == nil {
		t.Fatal("defaultInstallRunner 未接入默认应用冲突检测或设置页打开函数")
	}
	if r.waitForExit == nil || r.detectInstallPrefs == nil {
		t.Fatal("defaultInstallRunner 未接入自动更新退出等待或既有安装偏好探测函数")
	}
	if r.showError == nil || r.fileExists == nil {
		t.Fatal("defaultInstallRunner 未接入失败错误弹窗或可执行文件存在性检查函数")
	}
	if r.detectDirFromPID == nil || r.logf == nil {
		t.Fatal("defaultInstallRunner 未接入旧进程目录探测或自动更新日志函数")
	}
	if r.readInstalledVersion == nil || r.queryDirSpace == nil {
		t.Fatal("defaultInstallRunner 未接入已安装版本读取或目标磁盘空间预检函数")
	}
	if (mbSetForeground | mbTopmost) == mbSetForeground {
		t.Fatal("错误弹窗标志必须包含 MB_TOPMOST")
	}
}

func TestRunInstallerInteractiveUpgradeAndSpaceWiring(t *testing.T) {
	appZ := compressForTest(t, []byte("APP"))
	uninstZ := compressForTest(t, []byte("UNINST"))

	var gotCfg setupui.Config
	var queriedDir string
	code := runInstaller(nil, installRunner{
		defaultDir:           func(string) string { return `D:\Foolscap` },
		normalizeDir:         setup.NormalizeSelectedFolder,
		readInstalledVersion: func() string { return "0.8.2" },
		queryDirSpace: func(dir string) setup.DriveSpaceInfo {
			queriedDir = dir
			return setup.DriveSpaceInfo{
				FreeBytes:   50 * 1024 * 1024 * 1024,
				HasFreeInfo: true,
			}
		},
		detectInstallPrefs: func(cliSetDefault bool) setup.InstallOptions {
			if cliSetDefault {
				t.Fatal("未传 /DEFAULT 时 cliSetDefault 应为 false")
			}
			return setup.InstallOptions{
				DesktopShortcut:  false,
				RegisterOpenWith: true,
				SetDefaultApp:    true,
			}
		},
		isAppRunning: func() bool { return false },
		perform:      func(setup.InstallOptions, []byte, []byte, func(float64, string)) error { return nil },
		launchApp:    func(string) error { return nil },
		runUI: func(cfg setupui.Config) int {
			gotCfg = cfg
			if cfg.QueryDirSpace == nil {
				t.Fatal("交互安装配置未接入 QueryDirSpace")
			}
			sp := cfg.QueryDirSpace(cfg.InitialDir)
			if sp.RequiredBytes < defaultEstimatedInstallBytes || !sp.HasFreeInfo || sp.FreeBytes != 50*1024*1024*1024 {
				t.Fatalf("QueryDirSpace 返回信息异常：%+v", sp)
			}
			return 0
		},
		appCompressed:  appZ,
		uninstCompress: uninstZ,
	})
	if code != 0 {
		t.Fatalf("期望退出码 0，实际 %d", code)
	}
	if gotCfg.ExistingVersion != "0.8.2" {
		t.Fatalf("ExistingVersion = %q, want 0.8.2", gotCfg.ExistingVersion)
	}
	if !gotCfg.HasInitialPrefs || gotCfg.InitialDesktop || !gotCfg.InitialOpenWith || !gotCfg.InitialDefaultApp {
		t.Fatalf("既有安装偏好未正确透传到界面配置：Has=%v D=%v O=%v Def=%v",
			gotCfg.HasInitialPrefs, gotCfg.InitialDesktop, gotCfg.InitialOpenWith, gotCfg.InitialDefaultApp)
	}
	if queriedDir != `D:\Foolscap` {
		t.Fatalf("QueryDirSpace 应查询初始安装目录，实际 %q", queriedDir)
	}

	// 验证磁盘预计占用估算下限与按压缩包大小放大的行为。
	if got := estimateInstallRequiredBytes(make([]byte, 100), make([]byte, 100)); got != defaultEstimatedInstallBytes {
		t.Fatalf("小载荷应取下限 %d，实际 %d", defaultEstimatedInstallBytes, got)
	}
	if got := estimateInstallRequiredBytes(make([]byte, 7*1024*1024), make([]byte, 2*1024*1024)); got != 27*1024*1024 {
		t.Fatalf("大载荷应按 3 倍压缩大小向上取整 MiB：got=%d want=%d", got, 27*1024*1024)
	}
}

func TestRunInstallerAutoUpdateFlags(t *testing.T) {
	appZ := compressForTest(t, []byte("APP"))
	uninstZ := compressForTest(t, []byte("UNINST"))

	t.Run("/S --wait-pid=1234 --relaunch 按顺序等待退出、保留偏好安装并重启主程序", func(t *testing.T) {
		var order []string
		var waitedPID int
		var waitedTimeout time.Duration
		var detectArg bool
		var gotOpts setup.InstallOptions
		var launchedDir string

		code := runInstaller([]string{"/S", "--wait-pid=1234", "--relaunch"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			waitForExit: func(pid int, timeout time.Duration) error {
				order = append(order, "wait")
				waitedPID = pid
				waitedTimeout = timeout
				return nil
			},
			isAppRunning: func() bool {
				order = append(order, "running")
				return false
			},
			detectInstallPrefs: func(cliSetDefault bool) setup.InstallOptions {
				order = append(order, "detect")
				detectArg = cliSetDefault
				return setup.InstallOptions{
					DesktopShortcut:  false,
					RegisterOpenWith: true,
					SetDefaultApp:    true,
				}
			},
			perform: func(opts setup.InstallOptions, _, _ []byte, _ func(float64, string)) error {
				order = append(order, "perform")
				gotOpts = opts
				return nil
			},
			launchApp: func(dir string) error {
				order = append(order, "launch")
				launchedDir = dir
				return nil
			},
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeOK {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if waitedPID != 1234 || waitedTimeout != 15*time.Second {
			t.Fatalf("waitForExit 参数异常：pid=%d timeout=%v", waitedPID, waitedTimeout)
		}
		if detectArg {
			t.Fatal("未传 /DEFAULT 时 detectInstallPrefs 应收到 false")
		}
		wantOpts := setup.InstallOptions{
			InstallDir:       `D:\Foolscap`,
			DesktopShortcut:  false,
			RegisterOpenWith: true,
			SetDefaultApp:    true,
		}
		if gotOpts != wantOpts {
			t.Fatalf("静默升级安装选项 = %+v, want %+v", gotOpts, wantOpts)
		}
		if launchedDir != `D:\Foolscap` {
			t.Fatalf("期望重启路径 D:\\Foolscap，实际 %q", launchedDir)
		}
		wantOrder := []string{"wait", "running", "detect", "running", "perform", "launch"}
		if !reflect.DeepEqual(order, wantOrder) {
			t.Fatalf("调用顺序 = %v, want %v", order, wantOrder)
		}
	})

	t.Run("/S --relaunch 无 --wait-pid 时仍等待单实例锁释放并重启", func(t *testing.T) {
		waitCalled := false
		waitedPID := -1
		launchedDir := ""

		code := runInstaller([]string{"/s", "--RELAUNCH"}, installRunner{
			defaultDir:   func(string) string { return `E:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			waitForExit: func(pid int, timeout time.Duration) error {
				waitCalled = true
				waitedPID = pid
				if timeout != 15*time.Second {
					t.Fatalf("timeout = %v, want 15s", timeout)
				}
				return nil
			},
			isAppRunning: func() bool { return false },
			detectInstallPrefs: func(cliSetDefault bool) setup.InstallOptions {
				return setup.InstallOptions{DesktopShortcut: true, RegisterOpenWith: true, SetDefaultApp: cliSetDefault}
			},
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				return nil
			},
			launchApp: func(dir string) error {
				launchedDir = dir
				return nil
			},
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeOK {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if !waitCalled || waitedPID != 0 {
			t.Fatalf("waitCalled=%v waitedPID=%d, want true / 0", waitCalled, waitedPID)
		}
		if launchedDir != `E:\Foolscap` {
			t.Fatalf("launchedDir = %q, want E:\\Foolscap", launchedDir)
		}
	})

	t.Run("等待旧进程退出超时返回 ExitCodeRunning 且弹窗提示不安装不重启", func(t *testing.T) {
		performCalled := false
		launchCalled := false
		var shownTitle, shownMsg string
		code := runInstaller([]string{"/S", "--wait-pid=1234", "--relaunch"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			waitForExit: func(int, time.Duration) error {
				return setup.ErrAppRunning
			},
			isAppRunning: func() bool { return true },
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				performCalled = true
				return nil
			},
			launchApp: func(string) error {
				launchCalled = true
				return nil
			},
			showError: func(title, msg string) {
				shownTitle = title
				shownMsg = msg
			},
			fileExists:     func(string) bool { return true },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != setup.ExitCodeRunning {
			t.Fatalf("期望退出码 %d，实际 %d", setup.ExitCodeRunning, code)
		}
		if performCalled || launchCalled {
			t.Fatalf("超时后不应执行安装或重启：perform=%v launch=%v", performCalled, launchCalled)
		}
		if shownTitle == "" || !strings.Contains(shownMsg, manualDownloadURL) {
			t.Fatalf("等待超时时应向用户展示错误提示与手动下载地址：title=%q msg=%q", shownTitle, shownMsg)
		}
	})

	t.Run("带 --relaunch 更新安装失败时弹窗提示并重新打开原稿纸", func(t *testing.T) {
		var order []string
		var shownTitle, shownMsg string
		var checkedExePath, launchedDir string

		code := runInstaller([]string{"/S", "--wait-pid=1234", "--relaunch"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			waitForExit:  func(int, time.Duration) error { return nil },
			isAppRunning: func() bool { return false },
			detectInstallPrefs: func(cliSetDefault bool) setup.InstallOptions {
				return setup.InstallOptions{DesktopShortcut: true, RegisterOpenWith: true, SetDefaultApp: cliSetDefault}
			},
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				return errors.New("disk full")
			},
			fileExists: func(p string) bool {
				checkedExePath = p
				return true
			},
			showError: func(title, msg string) {
				order = append(order, "dialog")
				shownTitle = title
				shownMsg = msg
			},
			launchApp: func(dir string) error {
				order = append(order, "relaunch")
				launchedDir = dir
				return nil
			},
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeError {
			t.Fatalf("期望退出码 %d，实际 %d", exitCodeError, code)
		}
		wantExe := filepath.Join(`D:\Foolscap`, setup.ExeName)
		if checkedExePath != wantExe {
			t.Fatalf("检查可执行文件路径 = %q, want %q", checkedExePath, wantExe)
		}
		if shownTitle == "" || !strings.Contains(shownMsg, "disk full") || !strings.Contains(shownMsg, manualDownloadURL) {
			t.Fatalf("失败提示内容缺少原因或手动下载地址：title=%q msg=%q", shownTitle, shownMsg)
		}
		if launchedDir != `D:\Foolscap` {
			t.Fatalf("期望重新打开原稿纸 D:\\Foolscap，实际 %q", launchedDir)
		}
		if !reflect.DeepEqual(order, []string{"dialog", "relaunch"}) {
			t.Fatalf("失败恢复调用顺序 = %v, want [dialog relaunch]", order)
		}
	})

	t.Run("带 --relaunch 更新安装失败但原可执行文件不存在时仅弹窗不重启", func(t *testing.T) {
		shown := false
		launchCalled := false

		code := runInstaller([]string{"/S", "--wait-pid=1234", "--relaunch"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			waitForExit:  func(int, time.Duration) error { return nil },
			isAppRunning: func() bool { return false },
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				return errors.New("write denied")
			},
			fileExists: func(string) bool { return false },
			showError:  func(string, string) { shown = true },
			launchApp: func(string) error {
				launchCalled = true
				return nil
			},
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeError {
			t.Fatalf("期望退出码 %d，实际 %d", exitCodeError, code)
		}
		if !shown || launchCalled {
			t.Fatalf("预期仅弹窗不重启：shown=%v launchCalled=%v", shown, launchCalled)
		}
	})

	t.Run("普通 /S（无 --relaunch）安装失败时不弹窗也不重启并保持原退出码", func(t *testing.T) {
		shown := false
		launchCalled := false

		code := runInstaller([]string{"/S"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				return errors.New("disk full")
			},
			fileExists: func(string) bool { return true },
			showError:  func(string, string) { shown = true },
			launchApp: func(string) error {
				launchCalled = true
				return nil
			},
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeError {
			t.Fatalf("期望退出码 %d，实际 %d", exitCodeError, code)
		}
		if shown || launchCalled {
			t.Fatalf("普通 /S 失败不应弹窗或重启：shown=%v launchCalled=%v", shown, launchCalled)
		}
	})

	t.Run("普通静默安装不等待旧进程也不重启主程序", func(t *testing.T) {
		waitCalled := false
		launchCalled := false
		detectCalled := false
		code := runInstaller([]string{"/S"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			waitForExit: func(int, time.Duration) error {
				waitCalled = true
				return nil
			},
			isAppRunning: func() bool { return false },
			detectInstallPrefs: func(cliSetDefault bool) setup.InstallOptions {
				detectCalled = true
				return setup.InstallOptions{DesktopShortcut: false, RegisterOpenWith: false, SetDefaultApp: cliSetDefault}
			},
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				return nil
			},
			launchApp: func(string) error {
				launchCalled = true
				return nil
			},
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeOK {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if waitCalled || launchCalled || !detectCalled {
			t.Fatalf("waitCalled=%v launchCalled=%v detectCalled=%v", waitCalled, launchCalled, detectCalled)
		}
	})

	t.Run("交互模式等待旧进程超时后仍继续打开向导界面", func(t *testing.T) {
		waitCalled := false
		uiCalled := false
		code := runInstaller([]string{"--wait-pid=1234"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			waitForExit: func(pid int, timeout time.Duration) error {
				waitCalled = true
				if pid != 1234 || timeout != 15*time.Second {
					t.Fatalf("waitForExit 参数异常：pid=%d timeout=%v", pid, timeout)
				}
				return setup.ErrAppRunning
			},
			isAppRunning: func() bool { return true },
			perform:      func(setup.InstallOptions, []byte, []byte, func(float64, string)) error { return nil },
			launchApp:    func(string) error { return nil },
			runUI: func(setupui.Config) int {
				uiCalled = true
				return exitCodeOK
			},
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeOK || !waitCalled || !uiCalled {
			t.Fatalf("code=%d waitCalled=%v uiCalled=%v", code, waitCalled, uiCalled)
		}
	})

	t.Run("--target-dir 原样使用精确目录不追加 Foolscap 且优先于默认目录", func(t *testing.T) {
		defaultDirCalled := false
		var gotOpts setup.InstallOptions
		var launchedDir string

		code := runInstaller([]string{"/S", "--wait-pid=1234", "--relaunch", `--target-dir=E:\My Custom Editor`}, installRunner{
			defaultDir: func(string) string {
				defaultDirCalled = true
				return `D:\Foolscap`
			},
			normalizeDir: setup.NormalizeSelectedFolder,
			detectDirFromPID: func(int) string {
				t.Fatal("提供合法 --target-dir 时不应再查询 wait-pid 进程目录")
				return ""
			},
			waitForExit:  func(int, time.Duration) error { return nil },
			isAppRunning: func() bool { return false },
			detectInstallPrefs: func(cliSetDefault bool) setup.InstallOptions {
				return setup.InstallOptions{DesktopShortcut: true, RegisterOpenWith: true, SetDefaultApp: cliSetDefault}
			},
			perform: func(opts setup.InstallOptions, _, _ []byte, _ func(float64, string)) error {
				gotOpts = opts
				return nil
			},
			launchApp: func(dir string) error {
				launchedDir = dir
				return nil
			},
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeOK {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if defaultDirCalled {
			t.Fatal("提供合法 --target-dir 时不应调用 defaultDir")
		}
		if gotOpts.InstallDir != `E:\My Custom Editor` || launchedDir != `E:\My Custom Editor` {
			t.Fatalf("期望保留精确目录 E:\\My Custom Editor，实际 perform=%q launch=%q", gotOpts.InstallDir, launchedDir)
		}
	})

	t.Run("非法 --target-dir（盘符根目录）回退到默认安装目录", func(t *testing.T) {
		var gotDir string
		code := runInstaller([]string{"/S", `--target-dir=D:\`}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform: func(opts setup.InstallOptions, _, _ []byte, _ func(float64, string)) error {
				gotDir = opts.InstallDir
				return nil
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != exitCodeOK || gotDir != `D:\Foolscap` {
			t.Fatalf("非法 --target-dir 应回退 D:\\Foolscap，实际 code=%d dir=%q", code, gotDir)
		}
	})

	t.Run("旧版客户端仅传 --wait-pid 时在等待退出前原地探测安装目录", func(t *testing.T) {
		var order []string
		var gotDir, launchedDir string

		code := runInstaller([]string{"/S", "--wait-pid=4321", "--relaunch"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			detectDirFromPID: func(pid int) string {
				order = append(order, "detect-pid-dir")
				if pid != 4321 {
					t.Fatalf("unexpected pid %d", pid)
				}
				return `E:\MovedEditor`
			},
			waitForExit: func(int, time.Duration) error {
				order = append(order, "wait-exit")
				return nil
			},
			isAppRunning: func() bool { return false },
			perform: func(opts setup.InstallOptions, _, _ []byte, _ func(float64, string)) error {
				order = append(order, "perform")
				gotDir = opts.InstallDir
				return nil
			},
			launchApp: func(dir string) error {
				order = append(order, "launch")
				launchedDir = dir
				return nil
			},
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})

		if code != exitCodeOK {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if gotDir != `E:\MovedEditor` || launchedDir != `E:\MovedEditor` {
			t.Fatalf("期望原地更新 E:\\MovedEditor，实际 perform=%q launch=%q", gotDir, launchedDir)
		}
		wantOrder := []string{"detect-pid-dir", "wait-exit", "perform", "launch"}
		if !reflect.DeepEqual(order, wantOrder) {
			t.Fatalf("detectDirFromPID 必须在 waitForExit 之前调用：got=%v want=%v", order, wantOrder)
		}
	})

	t.Run("传 /D= 时覆盖 --wait-pid 自动探测且便携版无目录探测回退默认目录", func(t *testing.T) {
		var gotDir string
		code := runInstaller([]string{"/S", "--wait-pid=4321", `/D=F:\Override\Foolscap`}, installRunner{
			defaultDir:   func(cli string) string { return cli },
			normalizeDir: setup.NormalizeSelectedFolder,
			detectDirFromPID: func(int) string {
				t.Fatal("已显式传 /D= 时不应调用 detectDirFromPID")
				return `E:\Ignored`
			},
			waitForExit:  func(int, time.Duration) error { return nil },
			isAppRunning: func() bool { return false },
			perform: func(opts setup.InstallOptions, _, _ []byte, _ func(float64, string)) error {
				gotDir = opts.InstallDir
				return nil
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != exitCodeOK || gotDir != `F:\Override\Foolscap` {
			t.Fatalf("传 /D= 应覆盖探测结果：code=%d dir=%q", code, gotDir)
		}
	})
}
