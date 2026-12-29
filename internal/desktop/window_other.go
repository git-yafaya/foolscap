//go:build !windows

// 本文件为非 Windows 平台提供窗口半屏贴靠、升级来源版本读取与提权更新安装程序的占位实现。
package desktop

import "errors"

// RememberWindowSide 在非 Windows 平台上不执行任何操作。
func (a *App) RememberWindowSide() {}

// SnapNearestHalf 在非 Windows 平台上返回默认左侧占位结果。
func (a *App) SnapNearestHalf() string {
	return "left"
}

// launchInstallerElevated 在非 Windows 平台上返回不支持提示。
func launchInstallerElevated(_ string, _ string, _ string) (bool, error) {
	return false, errors.New("当前系统暂不支持自动安装更新。")
}

// readInstalledPreviousVersion 在非 Windows 平台上返回空字符串。
func readInstalledPreviousVersion() string {
	return ""
}

// revealFileInExplorerOS 在非 Windows 平台上返回不支持提示。
func revealFileInExplorerOS(_ string) error {
	return errors.New("当前系统暂不支持在资源管理器中显示文件。")
}

// AllowAnySetForeground 在非 Windows 平台上不执行任何操作。
func AllowAnySetForeground() {}

// AcquireRunningInstanceMutex 在非 Windows 平台上返回占位结果。
func AcquireRunningInstanceMutex() (alreadyRunning bool, release func()) {
	return false, func() {}
}

// AcquirePrimaryWindowMutex 在非 Windows 平台上返回占位结果。
func AcquirePrimaryWindowMutex() (gotPrimary bool, release func()) {
	return true, func() {}
}

// withCrossProcessStoreMutexOS 在非 Windows 平台上直接执行回调。
func withCrossProcessStoreMutexOS(_ string, fn func() error) error {
	return fn()
}

func hasOtherAppInstancesOS() bool {
	return false
}

func bringMainWindowToFrontOS(_ bool) {}

func positionMainWindowOS(_, _ int) {}
