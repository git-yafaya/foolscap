//go:build windows

// 本文件是稿纸安装程序入口，负责参数解析、内嵌载荷解压、静默安装与无边框图形向导调度。
package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"foolscap/internal/setup"
	"foolscap/internal/setupui"
	"golang.org/x/sys/windows"
)

const (
	exitCodeOK                   = 0
	exitCodeError                = 1
	waitExitTimeout              = 15 * time.Second
	defaultEstimatedInstallBytes = 15 * 1024 * 1024
	manualDownloadURL            = "https://github.com/git-yafaya/foolscap/releases/latest"

	mbOK            = 0x00000000
	mbIconError     = 0x00000010
	mbSetForeground = 0x00010000
	mbTopmost       = 0x00040000
)

var (
	modUser32       = windows.NewLazySystemDLL("user32.dll")
	procMessageBoxW = modUser32.NewProc("MessageBoxW")
)

type installRunner struct {
	defaultDir               func(string) string
	normalizeDir             func(string) string
	detectDirFromPID         func(int) string
	readInstalledVersion     func() string
	queryDirSpace            func(string) setup.DriveSpaceInfo
	isAppRunning             func() bool
	waitForExit              func(int, time.Duration) error
	detectInstallPrefs       func(bool) setup.InstallOptions
	perform                  func(setup.InstallOptions, []byte, []byte, func(float64, string)) error
	launchApp                func(string) error
	showError                func(title, msg string)
	fileExists               func(path string) bool
	hasConflictingUserChoice func() bool
	openDefaultAppsSettings  func() error
	runUI                    func(setupui.Config) int
	logf                     func(format string, args ...any)
	appCompressed            []byte
	uninstCompress           []byte
}

func defaultInstallRunner() installRunner {
	return installRunner{
		defaultDir:               setup.DefaultInstallDir,
		normalizeDir:             setup.NormalizeSelectedFolder,
		detectDirFromPID:         setup.DetectInstalledDirFromPID,
		readInstalledVersion:     setup.ReadInstalledVersion,
		queryDirSpace:            setup.QueryInstallDirSpace,
		isAppRunning:             setup.IsAppRunning,
		waitForExit:              setup.WaitForAppExit,
		detectInstallPrefs:       setup.DetectExistingInstallPreferences,
		perform:                  setup.PerformInstall,
		launchApp:                setup.LaunchInstalledApp,
		showError:                showNativeErrorDialog,
		fileExists:               isRegularFileExisting,
		hasConflictingUserChoice: setup.HasConflictingUserChoice,
		openDefaultAppsSettings:  setup.OpenDefaultAppsSettings,
		runUI:                    setupui.Run,
		logf:                     setup.AppendUpdateLog,
		appCompressed:            compressedAppPayload,
		uninstCompress:           compressedUninstallPayload,
	}
}

// estimateInstallRequiredBytes 根据压缩载荷大小估算解压后的磁盘占用，下限取 15 MB。
func estimateInstallRequiredBytes(appCompressed, uninstCompressed []byte) uint64 {
	const mib uint64 = 1024 * 1024
	est := uint64(len(appCompressed)+len(uninstCompressed)) * 3
	if est < defaultEstimatedInstallBytes {
		return defaultEstimatedInstallBytes
	}
	return ((est + mib - 1) / mib) * mib
}

func showNativeErrorDialog(title, msg string) {
	titlePtr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return
	}
	msgPtr, err := windows.UTF16PtrFromString(msg)
	if err != nil {
		return
	}
	_, _, _ = procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(msgPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		mbOK|mbIconError|mbSetForeground|mbTopmost,
	)
}

func isRegularFileExisting(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func main() {
	os.Exit(runInstaller(os.Args[1:], defaultInstallRunner()))
}

// runInstaller 执行安装程序主流程并返回进程退出码。
func runInstaller(args []string, r installRunner) int {
	logf := r.logf
	if logf == nil {
		logf = func(string, ...any) {}
	}

	cli := setup.ParseInstallArgs(args)
	logf("installer start: args=%q", args)

	// 在等待旧进程退出前先解析精确安装目录：优先使用 --target-dir，其次在旧版客户端仅传 --wait-pid 时原地探测旧进程所在安装目录。
	initialDir := ""
	dirSource := "default"
	switch {
	case cli.TargetDir != "" && setup.ValidateInstallDir(cli.TargetDir) == nil:
		initialDir = filepath.Clean(cli.TargetDir)
		dirSource = "target-dir"
	case cli.WaitPID > 0 && cli.TargetDir == "" && cli.InstallDir == "" && r.detectDirFromPID != nil:
		if pidDir := r.detectDirFromPID(cli.WaitPID); pidDir != "" && setup.ValidateInstallDir(pidDir) == nil {
			initialDir = filepath.Clean(pidDir)
			dirSource = "wait-pid"
		}
	}
	if initialDir == "" {
		initialDir = r.defaultDir(cli.InstallDir)
		if cli.InstallDir != "" {
			dirSource = "cli-dir"
		}
	}
	logf("resolved initialDir=%q (source=%s, waitPID=%d, silent=%v, relaunch=%v)", initialDir, dirSource, cli.WaitPID, cli.Silent, cli.Relaunch)

	checkFileExists := r.fileExists
	if checkFileExists == nil {
		checkFileExists = isRegularFileExisting
	}

	// 应用内更新（带 --relaunch）失败时弹出错误说明；若原主程序已退出且可执行文件仍在，则重新打开原稿纸以免窗口凭空消失。
	handleRelaunchFailure := func(err error, allowReopen bool) {
		if !cli.Relaunch {
			return
		}
		exePath := filepath.Join(initialDir, setup.ExeName)
		canReopen := allowReopen && initialDir != "" && r.launchApp != nil && checkFileExists(exePath)
		logf("auto-update failure: err=%v allowReopen=%v canReopen=%v dir=%q", err, allowReopen, canReopen, initialDir)

		if r.showError != nil {
			var msg string
			switch {
			case !allowReopen:
				msg = fmt.Sprintf(
					"自动更新未能继续：%v\n\n请先关闭全部稿纸窗口后重试，或前往以下页面手动下载最新安装包：\n%s",
					err,
					manualDownloadURL,
				)
			case canReopen:
				msg = fmt.Sprintf(
					"自动更新安装失败：%v\n\n点击“确定”后将为您重新打开原版本稿纸，您也可以手动下载最新安装包覆盖安装：\n%s",
					err,
					manualDownloadURL,
				)
			default:
				msg = fmt.Sprintf(
					"自动更新安装失败：%v\n\n请前往以下页面手动下载最新安装包覆盖安装：\n%s",
					err,
					manualDownloadURL,
				)
			}
			r.showError(setup.AppName+"自动更新失败", msg)
		}

		if canReopen {
			if reopenErr := r.launchApp(initialDir); reopenErr != nil {
				logf("reopen previous version failed: %v", reopenErr)
			}
		}
	}

	if (cli.WaitPID > 0 || cli.Relaunch) && r.waitForExit != nil {
		// 仅在静默模式下按等待失败直接返回退出码；交互模式继续进入向导，由界面向用户展示运行中提示与重试入口。
		if err := r.waitForExit(cli.WaitPID, waitExitTimeout); err != nil {
			logf("WaitForAppExit(pid=%d) failed: %v", cli.WaitPID, err)
			if cli.Silent {
				// 等待旧进程退出超时说明旧稿纸仍在运行，此时只弹窗提示而不重复拉起。
				handleRelaunchFailure(err, false)
				if errors.Is(err, setup.ErrAppRunning) {
					return setup.ExitCodeRunning
				}
				return exitCodeError
			}
		} else {
			logf("WaitForAppExit(pid=%d) succeeded", cli.WaitPID)
		}
	}

	execute := func(opts setup.InstallOptions, report func(float64, string)) error {
		// 先检查主程序运行状态，避免浪费时间解压载荷。
		if r.isAppRunning() {
			return setup.ErrAppRunning
		}
		if report != nil {
			report(0.02, "正在解压程序文件…")
		}
		appBytes, err := decompressPayload(r.appCompressed, setup.ExeName)
		if err != nil {
			return err
		}
		uninstBytes, err := decompressPayload(r.uninstCompress, setup.UninstallExeName)
		if err != nil {
			return err
		}
		return r.perform(opts, appBytes, uninstBytes, report)
	}

	if cli.Silent {
		if r.isAppRunning() {
			logf("silent install aborted: app still running")
			handleRelaunchFailure(setup.ErrAppRunning, false)
			return setup.ExitCodeRunning
		}
		opts := setup.InstallOptions{
			DesktopShortcut:  true,
			RegisterOpenWith: true,
			SetDefaultApp:    cli.SetDefault,
		}
		if r.detectInstallPrefs != nil {
			opts = r.detectInstallPrefs(cli.SetDefault)
		}
		opts.InstallDir = initialDir
		err := execute(opts, nil)
		if err != nil {
			logf("silent install failed: dir=%q err=%v", initialDir, err)
			if errors.Is(err, setup.ErrAppRunning) {
				handleRelaunchFailure(err, false)
				return setup.ExitCodeRunning
			}
			handleRelaunchFailure(err, true)
			return exitCodeError
		}
		logf("silent install succeeded: dir=%q", initialDir)
		if cli.Relaunch && r.launchApp != nil {
			// 更新文件与注册表已成功落盘，记录重启结果但不改变成功退出码。
			if launchErr := r.launchApp(initialDir); launchErr != nil {
				logf("post-install relaunch failed: dir=%q err=%v", initialDir, launchErr)
			} else {
				logf("post-install relaunch succeeded: dir=%q", initialDir)
			}
		}
		return exitCodeOK
	}

	var existingVer string
	if r.readInstalledVersion != nil {
		existingVer = r.readInstalledVersion()
	}

	uiCfg := setupui.Config{
		Mode:               setupui.ModeInstall,
		Version:            setup.Version,
		ExistingVersion:    existingVer,
		InitialDir:         initialDir,
		NormalizePickedDir: r.normalizeDir,
		CheckAppRunning:    r.isAppRunning,
		OnExecute: func(opts setupui.Options, report func(float64, string)) error {
			return execute(setup.InstallOptions{
				InstallDir:       opts.InstallDir,
				DesktopShortcut:  opts.DesktopShortcut,
				RegisterOpenWith: opts.RegisterOpenWith,
				SetDefaultApp:    opts.SetDefaultApp,
				RemoveUnselected: true,
			}, report)
		},
		OnLaunchApp: func(installDir string) {
			_ = r.launchApp(installDir)
		},
		NeedsSystemDefaultPrompt: r.hasConflictingUserChoice,
		OnOpenDefaultSettings: func() {
			if r.openDefaultAppsSettings != nil {
				_ = r.openDefaultAppsSettings()
			}
		},
	}
	if r.detectInstallPrefs != nil {
		prefs := r.detectInstallPrefs(cli.SetDefault)
		uiCfg.HasInitialPrefs = true
		uiCfg.InitialDesktop = prefs.DesktopShortcut
		uiCfg.InitialOpenWith = prefs.RegisterOpenWith
		uiCfg.InitialDefaultApp = prefs.SetDefaultApp
	}
	if r.queryDirSpace != nil {
		requiredBytes := estimateInstallRequiredBytes(r.appCompressed, r.uninstCompress)
		uiCfg.QueryDirSpace = func(dir string) setupui.SpaceInfo {
			info := r.queryDirSpace(dir)
			return setupui.SpaceInfo{
				RequiredBytes: requiredBytes,
				FreeBytes:     info.FreeBytes,
				HasFreeInfo:   info.HasFreeInfo,
				Warning:       info.Warning,
			}
		}
	}

	return r.runUI(uiCfg)
}
