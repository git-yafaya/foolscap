//go:build windows

// 本文件是稿纸卸载程序入口，负责参数解析、临时副本重拉起、静默卸载与图形界面调度。
package main

import (
	"errors"
	"fmt"
	"os"
	"sync"
	"unsafe"

	"foolscap/internal/setup"
	"foolscap/internal/setupui"
	"golang.org/x/sys/windows"
)

const (
	exitCodeOK      = 0
	exitCodeError   = 1
	mbOK            = 0x00000000
	mbIconError     = 0x00000010
	mbSetForeground = 0x00010000
	mbTopmost       = 0x00040000
)

var (
	modUser32       = windows.NewLazySystemDLL("user32.dll")
	procMessageBoxW = modUser32.NewProc("MessageBoxW")
)

type uninstallRunner struct {
	maybeRelaunch    func() (bool, int, error)
	scheduleDelete   func() error
	resolveDir       func(setup.UninstallCLIArgs) string
	isAppRunning     func() bool
	estimateUserData func() (uint64, bool)
	perform          func(setup.UninstallOptions, func(float64, string)) (setup.UninstallOutcome, error)
	showStartupError func(title, msg string)
	runUI            func(setupui.Config) int
}

func defaultUninstallRunner() uninstallRunner {
	return uninstallRunner{
		maybeRelaunch:    setup.MaybeRelaunchUninstallerFromTemp,
		scheduleDelete:   setup.ScheduleSelfDeleteIfTemp,
		resolveDir:       setup.ResolveUninstallDir,
		isAppRunning:     setup.IsAppRunning,
		estimateUserData: setup.EstimateUserDataBytes,
		perform:          setup.PerformUninstallDetailed,
		showStartupError: showNativeErrorDialog,
		runUI:            setupui.Run,
	}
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

// formatPurgeSubLabel 根据估算的用户数据体积构造卸载界面复选框副文案。
func formatPurgeSubLabel(bytes uint64, ok bool) string {
	if !ok {
		return `个人偏好、草稿、下载字体与红笔标注（%AppData%\Foolscap）`
	}
	const minShownBytes uint64 = 100 * 1024
	if bytes == 0 {
		return `个人偏好、草稿、下载字体与红笔标注（当前无数据）`
	}
	if bytes < minShownBytes {
		return `个人偏好、草稿、下载字体与红笔标注（不足 0.1 MB）`
	}
	return fmt.Sprintf("个人偏好、草稿、下载字体与红笔标注（约 %s）", setup.FormatByteSize(bytes))
}

func main() {
	os.Exit(runUninstaller(os.Args[1:], defaultUninstallRunner()))
}

// runUninstaller 执行卸载程序主流程并返回退出码，确保 defer 清理在进程退出前完成。
func runUninstaller(args []string, r uninstallRunner) int {
	cli := setup.ParseUninstallArgs(args)

	relaunched, exitCode, err := r.maybeRelaunch()
	if err != nil {
		if !cli.Silent && r.showStartupError != nil {
			r.showStartupError(
				setup.AppName+"卸载程序",
				fmt.Sprintf("无法启动卸载程序：未能准备临时运行文件（%v）。\n\n请检查系统临时目录（%%TEMP%%）读写权限或安全软件拦截设置后重试。", err),
			)
		}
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

	installDir := r.resolveDir(cli)

	if cli.Silent {
		if r.isAppRunning() {
			return setup.ExitCodeRunning
		}
		_, err := r.perform(setup.UninstallOptions{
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

	var (
		outcomeMu sync.Mutex
		outcome   setup.UninstallOutcome
	)

	purgeSubLabel := ""
	if r.estimateUserData != nil {
		bytes, ok := r.estimateUserData()
		purgeSubLabel = formatPurgeSubLabel(bytes, ok)
	}

	return r.runUI(setupui.Config{
		Mode:            setupui.ModeUninstall,
		Version:         setup.Version,
		InitialDir:      installDir,
		PurgeSubLabel:   purgeSubLabel,
		CheckAppRunning: r.isAppRunning,
		OnExecute: func(opts setupui.Options, report func(float64, string)) error {
			res, err := r.perform(setup.UninstallOptions{
				InstallDir:    opts.InstallDir,
				PurgeUserData: opts.PurgeUserData,
			}, report)
			outcomeMu.Lock()
			outcome = res
			outcomeMu.Unlock()
			return err
		},
		DoneDetailText: func(_ setupui.Options) string {
			outcomeMu.Lock()
			res := outcome
			outcomeMu.Unlock()
			if res.UserDataSkippedNote != "" {
				return res.UserDataSkippedNote
			}
			if res.UserDataPurged {
				return "已从本机移除稿纸及个人数据。"
			}
			return "已从本机移除稿纸。"
		},
	})
}
