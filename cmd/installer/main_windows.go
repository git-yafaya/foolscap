//go:build windows

// 本文件是稿纸安装程序入口，负责参数解析、内嵌载荷解压、静默安装与无边框图形向导调度。
package main

import (
	"errors"
	"os"
	"time"

	"foolscap/internal/setup"
	"foolscap/internal/setupui"
)

const (
	exitCodeOK      = 0
	exitCodeError   = 1
	waitExitTimeout = 15 * time.Second
)

type installRunner struct {
	defaultDir               func(string) string
	normalizeDir             func(string) string
	isAppRunning             func() bool
	waitForExit              func(int, time.Duration) error
	detectInstallPrefs       func(bool) setup.InstallOptions
	perform                  func(setup.InstallOptions, []byte, []byte, func(float64, string)) error
	launchApp                func(string) error
	hasConflictingUserChoice func() bool
	openDefaultAppsSettings  func() error
	runUI                    func(setupui.Config) int
	appCompressed            []byte
	uninstCompress           []byte
}

func defaultInstallRunner() installRunner {
	return installRunner{
		defaultDir:               setup.DefaultInstallDir,
		normalizeDir:             setup.NormalizeSelectedFolder,
		isAppRunning:             setup.IsAppRunning,
		waitForExit:              setup.WaitForAppExit,
		detectInstallPrefs:       setup.DetectExistingInstallPreferences,
		perform:                  setup.PerformInstall,
		launchApp:                setup.LaunchInstalledApp,
		hasConflictingUserChoice: setup.HasConflictingUserChoice,
		openDefaultAppsSettings:  setup.OpenDefaultAppsSettings,
		runUI:                    setupui.Run,
		appCompressed:            compressedAppPayload,
		uninstCompress:           compressedUninstallPayload,
	}
}

func main() {
	os.Exit(runInstaller(os.Args[1:], defaultInstallRunner()))
}

// runInstaller 执行安装程序主流程并返回进程退出码。
func runInstaller(args []string, r installRunner) int {
	cli := setup.ParseInstallArgs(args)
	initialDir := r.defaultDir(cli.InstallDir)

	if (cli.WaitPID > 0 || cli.Relaunch) && r.waitForExit != nil {
		// 仅在静默模式下按等待失败直接返回退出码；交互模式继续进入向导，由界面向用户展示运行中提示与重试入口。
		if err := r.waitForExit(cli.WaitPID, waitExitTimeout); err != nil && cli.Silent {
			if errors.Is(err, setup.ErrAppRunning) {
				return setup.ExitCodeRunning
			}
			return exitCodeError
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
			if errors.Is(err, setup.ErrAppRunning) {
				return setup.ExitCodeRunning
			}
			return exitCodeError
		}
		if cli.Relaunch && r.launchApp != nil {
			// 更新文件与注册表已成功落盘，自动重启失败不影响安装退出码。
			_ = r.launchApp(initialDir)
		}
		return exitCodeOK
	}

	return r.runUI(setupui.Config{
		Mode:               setupui.ModeInstall,
		Version:            setup.Version,
		InitialDir:         initialDir,
		NormalizePickedDir: r.normalizeDir,
		CheckAppRunning:    r.isAppRunning,
		OnExecute: func(opts setupui.Options, report func(float64, string)) error {
			return execute(setup.InstallOptions{
				InstallDir:       opts.InstallDir,
				DesktopShortcut:  opts.DesktopShortcut,
				RegisterOpenWith: opts.RegisterOpenWith,
				SetDefaultApp:    opts.SetDefaultApp,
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
	})
}
