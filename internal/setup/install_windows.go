//go:build windows

// 本文件实现稿纸安装流程：运行实例检测、WebView2 检查、原子写入程序文件、快捷方式、注册表与启动应用。
package setup

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

type installDeps struct {
	isAppRunning      func() bool
	ensureWebView2    func(report func(string)) error
	reg               regStore
	notifyShell       func()
	createShortcut    func(lnkPath, targetPath, workingDir, description, iconPath string) error
	startMenuPaths    func() []string
	desktopPaths      func() []string
	materializeACLs   func(dir string) error
	hardenPermissions func(dir string, binaryPaths ...string) error
}

// PerformInstall 按序执行稿纸安装，并通过 report 回调汇报进度（0.0~1.0）与状态说明。
func PerformInstall(opts InstallOptions, appPayload []byte, uninstPayload []byte, report func(float64, string)) error {
	return performInstallWith(opts, appPayload, uninstPayload, report, defaultInstallDeps())
}

func performInstallWith(
	opts InstallOptions,
	appPayload []byte,
	uninstPayload []byte,
	report func(float64, string),
	deps installDeps,
) error {
	emit := func(progress float64, status string) {
		if report != nil {
			report(progress, status)
		}
	}

	installDir := cleanInstallDir(opts.InstallDir)
	if installDir == "" || !filepath.IsAbs(installDir) {
		return fmt.Errorf("安装位置无效，请选择完整的本地目录路径。")
	}
	if isVolumeRoot(installDir) {
		return fmt.Errorf("不能直接安装到磁盘或网络共享根目录“%s”，请选择子目录（例如 %s）。", installDir, NormalizeSelectedFolder(installDir))
	}
	if len(appPayload) == 0 || len(uninstPayload) == 0 {
		return fmt.Errorf("安装包内嵌程序数据不完整，无法继续安装。")
	}

	// 写入任何文件或注册表前先读取旧安装位置与版本，待新版本完整安装成功后再写入升级来源并清理旧目录。
	oldInstallDir := readExistingInstallLocation(deps.reg)
	existingDisplayVer, existingPrevVer := readExistingUninstallVersions(deps.reg)

	emit(0.05, "正在检查运行状态…")
	if deps.isAppRunning() {
		return fmt.Errorf("%w", ErrAppRunning)
	}

	emit(0.10, "正在检查 WebView2 运行时…")
	if err := deps.ensureWebView2(func(msg string) {
		emit(0.18, msg)
	}); err != nil {
		return err
	}

	emit(0.32, "正在创建安装目录…")
	dirExisted := false
	if info, err := os.Stat(installDir); err == nil && info.IsDir() {
		dirExisted = true
	}
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		return fmt.Errorf("无法创建安装目录“%s”：%w", installDir, err)
	}

	exePath := filepath.Join(installDir, ExeName)
	uninstPath := filepath.Join(installDir, UninstallExeName)

	emit(0.45, "正在写入程序文件…")
	if err := writeFileAtomic(exePath, appPayload); err != nil {
		return fmt.Errorf("写入程序文件失败，请确认稿纸未在运行且具有管理员权限：%w", err)
	}

	emit(0.60, "正在写入卸载程序…")
	if err := writeFileAtomic(uninstPath, uninstPayload); err != nil {
		return fmt.Errorf("写入卸载程序失败：%w", err)
	}

	if dirExisted && deps.materializeACLs != nil {
		if err := deps.materializeACLs(installDir); err != nil {
			return fmt.Errorf("保留安装目录既有文件权限失败：%w", err)
		}
	}
	if deps.hardenPermissions != nil {
		emit(0.68, "正在设置安装目录权限…")
		if err := deps.hardenPermissions(installDir, exePath, uninstPath); err != nil {
			return fmt.Errorf("设置安装目录保护权限失败：%w", err)
		}
	}

	emit(0.74, "正在创建快捷方式…")
	if err := createShortcutWithFallback(deps.startMenuPaths(), exePath, installDir, deps.createShortcut); err != nil {
		return fmt.Errorf("创建开始菜单快捷方式失败：%w", err)
	}
	if opts.DesktopShortcut {
		if err := createShortcutWithFallback(deps.desktopPaths(), exePath, installDir, deps.createShortcut); err != nil {
			return fmt.Errorf("创建桌面快捷方式失败：%w", err)
		}
	}

	needNotify := false
	if opts.RegisterOpenWith {
		emit(0.82, "正在注册“打开方式”菜单…")
		if err := registerOpenWith(deps.reg, installDir); err != nil {
			return err
		}
		needNotify = true
	} else {
		updated, err := updateExistingOpenWithTarget(deps.reg, installDir)
		if err != nil {
			return err
		}
		if updated {
			needNotify = true
		}
	}

	if opts.SetDefaultApp {
		emit(0.88, "正在注册默认文件关联…")
		if err := registerDefaultApp(deps.reg, installDir); err != nil {
			return err
		}
		needNotify = true
	} else {
		updated, err := updateExistingDefaultAppTarget(deps.reg, installDir)
		if err != nil {
			return err
		}
		if updated {
			needNotify = true
		}
	}

	if needNotify {
		deps.notifyShell()
	}

	emit(0.93, "正在写入卸载信息…")
	totalBytes := uint64(len(appPayload)) + uint64(len(uninstPayload))
	estimatedKB := uint32((totalBytes + 1023) / 1024)
	prevVersion := resolvePreviousVersion(existingDisplayVer, existingPrevVer, Version)
	if err := writeUninstallRegistryWithPrev(deps.reg, installDir, estimatedKB, Version, prevVersion); err != nil {
		return err
	}

	// 新版本全部写入并注册成功后再清理旧目录中的程序文件，避免中途失败导致旧版不可用。
	if oldInstallDir != "" && !samePath(oldInstallDir, installDir) {
		emit(0.96, "正在清理旧安装位置的程序文件…")
		cleanupOldInstallDir(oldInstallDir)
	}

	emit(1.0, "安装完成。")
	return nil
}

// LaunchInstalledApp 通过资源管理器启动已安装的稿纸主程序，避免继承安装程序的管理员权限令牌。
func LaunchInstalledApp(installDir string) error {
	dir := cleanInstallDir(installDir)
	if dir == "" {
		return fmt.Errorf("安装目录为空，无法启动稿纸。")
	}
	exePath := filepath.Join(dir, ExeName)
	if _, err := os.Stat(exePath); err != nil {
		return fmt.Errorf("找不到已安装的程序文件“%s”：%w", exePath, err)
	}

	// 通过 explorer.exe 间接拉起，使稿纸运行在普通用户权限下，保证拖放与用户配置目录一致。
	if err := exec.Command("explorer.exe", exePath).Start(); err == nil {
		return nil
	}

	verbPtr, _ := windows.UTF16PtrFromString("open")
	filePtr, err := windows.UTF16PtrFromString(exePath)
	if err != nil {
		return err
	}
	dirPtr, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verbPtr, filePtr, nil, dirPtr, windows.SW_SHOWNORMAL)
}

const defaultAppsSettingsURI = "ms-settings:defaultapps?registeredAppMachine=" + RegisteredAppKey

// OpenDefaultAppsSettings 打开 Windows 系统设置中稿纸的默认应用页，优先通过 explorer.exe 拉起以避免管理员权限冲突。
func OpenDefaultAppsSettings() error {
	if err := exec.Command("explorer.exe", defaultAppsSettingsURI).Start(); err == nil {
		return nil
	}

	verbPtr, _ := windows.UTF16PtrFromString("open")
	uriPtr, err := windows.UTF16PtrFromString(defaultAppsSettingsURI)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verbPtr, uriPtr, nil, nil, windows.SW_SHOWNORMAL)
}

func defaultInstallDeps() installDeps {
	return installDeps{
		isAppRunning:      IsAppRunning,
		ensureWebView2:    EnsureWebView2,
		reg:               winRegStore{},
		notifyShell:       notifyShellAssocChanged,
		createShortcut:    CreateShortcut,
		startMenuPaths:    startMenuShortcutCandidates,
		desktopPaths:      desktopShortcutCandidates,
		materializeACLs:   MaterializeExistingNonAppACLs,
		hardenPermissions: HardenInstallPermissions,
	}
}

func createShortcutWithFallback(
	candidates []string,
	exePath string,
	installDir string,
	createFn func(lnkPath, targetPath, workingDir, description, iconPath string) error,
) error {
	if len(candidates) == 0 {
		return fmt.Errorf("未找到可用的快捷方式目录。")
	}
	var lastErr error
	for _, lnkPath := range candidates {
		if err := createFn(lnkPath, exePath, installDir, AppDescription, exePath); err == nil {
			return nil
		} else {
			lastErr = err
		}
	}
	return lastErr
}

// writeFileAtomic 先写入同目录临时文件并刷盘，再通过 MoveFileEx 原子替换目标文件。
func writeFileAtomic(targetPath string, data []byte) error {
	dir := filepath.Dir(targetPath)
	tmpFile, err := os.CreateTemp(dir, ".foolscap-setup-*")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	committed := false
	defer func() {
		if !committed {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmpFile.Write(data); err != nil {
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}

	srcPtr, err := windows.UTF16PtrFromString(tmpPath)
	if err != nil {
		return err
	}
	dstPtr, err := windows.UTF16PtrFromString(targetPath)
	if err != nil {
		return err
	}
	if err := windows.MoveFileEx(
		srcPtr,
		dstPtr,
		windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH,
	); err != nil {
		return err
	}
	committed = true
	return nil
}

// cleanupOldInstallDir 仅移除旧安装目录中的两个程序文件，并在旧目录为空时非递归删除目录。
func cleanupOldInstallDir(oldDir string) {
	dir := cleanInstallDir(oldDir)
	if dir == "" || !filepath.IsAbs(dir) {
		return
	}
	_ = removeOldBinary(filepath.Join(dir, ExeName))
	_ = removeOldBinary(filepath.Join(dir, UninstallExeName))
	// 严禁使用 os.RemoveAll：仅当旧目录为空时移除，保留用户自行放入的其他文件。
	_ = os.Remove(dir)
}

func removeOldBinary(path string) error {
	err := os.Remove(path)
	if err == nil || errors.Is(err, os.ErrNotExist) {
		return nil
	}
	// 清除只读属性后再重试，避免旧文件被标记只读导致残留。
	if ptr, pErr := windows.UTF16PtrFromString(path); pErr == nil {
		if attrs, aErr := windows.GetFileAttributes(ptr); aErr == nil && (attrs&windows.FILE_ATTRIBUTE_READONLY) != 0 {
			_ = windows.SetFileAttributes(ptr, attrs&^windows.FILE_ATTRIBUTE_READONLY)
			err = os.Remove(path)
			if err == nil || errors.Is(err, os.ErrNotExist) {
				return nil
			}
		}
	}
	return err
}

func unsafePointerUTF16(p *uint16) unsafe.Pointer {
	return unsafe.Pointer(p)
}
