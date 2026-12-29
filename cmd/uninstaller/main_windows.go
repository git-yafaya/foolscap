//go:build windows

// 本文件是稿纸卸载程序入口，负责参数解析、临时副本重拉起、静默卸载与图形界面调度。
package main

import (
	"errors"
	"os"

	"foolscap/internal/setup"
	"foolscap/internal/setupui"
)

const (
	exitCodeOK    = 0
	exitCodeError = 1
)

type uninstallRunner struct {
	maybeRelaunch  func() (bool, int, error)
	scheduleDelete func() error
	resolveDir     func(setup.UninstallCLIArgs) string
	isAppRunning   func() bool
	perform        func(setup.UninstallOptions, func(float64, string)) error
	runUI          func(setupui.Config) int
}

func defaultUninstallRunner() uninstallRunner {
	return uninstallRunner{
		maybeRelaunch:  setup.MaybeRelaunchUninstallerFromTemp,
		scheduleDelete: setup.ScheduleSelfDeleteIfTemp,
		resolveDir:     setup.ResolveUninstallDir,
		isAppRunning:   setup.IsAppRunning,
		perform:        setup.PerformUninstall,
		runUI:          setupui.Run,
	}
}

func main() {
	os.Exit(runUninstaller(os.Args[1:], defaultUninstallRunner()))
}

// runUninstaller 执行卸载程序主流程并返回退出码，确保 defer 清理在进程退出前完成。
func runUninstaller(args []string, r uninstallRunner) int {
	relaunched, exitCode, err := r.maybeRelaunch()
	if err != nil {
		if exitCode != 0 {
			return exitCode
		}
		return exitCodeError
	}
	if relaunched {
		return exitCode
	}

	// 处于 %TEMP% 副本时在退出前安排延迟删除，避免残留临时可执行文件。
	defer func() {
		_ = r.scheduleDelete()
	}()

	cli := setup.ParseUninstallArgs(args)
	installDir := r.resolveDir(cli)

	if cli.Silent {
		if r.isAppRunning() {
			return setup.ExitCodeRunning
		}
		err := r.perform(setup.UninstallOptions{
			InstallDir:    installDir,
			PurgeUserData: cli.PurgeUserData,
		}, nil)
		if err != nil {
			if errors.Is(err, setup.ErrAppRunning) {
				return setup.ExitCodeRunning
			}
			return exitCodeError
		}
		return exitCodeOK
	}

	return r.runUI(setupui.Config{
		Mode:            setupui.ModeUninstall,
		Version:         setup.Version,
		InitialDir:      installDir,
		CheckAppRunning: r.isAppRunning,
		OnExecute: func(opts setupui.Options, report func(float64, string)) error {
			return r.perform(setup.UninstallOptions{
				InstallDir:    opts.InstallDir,
				PurgeUserData: opts.PurgeUserData,
			}, report)
		},
	})
}
