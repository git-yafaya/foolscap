//go:build windows

// 本文件实现稿纸卸载流程、%TEMP% 临时副本重拉起防目录锁定机制、按需清理用户数据与非递归目录移除。
package setup

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

const (
	tempUninstPrefix                = "foolscap-uninst-"
	uninstRemoveAttempts            = 20
	uninstRemoveInterval            = 100 * time.Millisecond
	delayedDeleteWaitSeconds        = 2
	maxUserDataScanEntries          = 2000
	maxUserDataScanDepth            = 6
	userDataSkippedCrossAccountNote = "已从本机移除稿纸；当前为跨账号管理员授权，未自动清理原账号数据（位于 %AppData%\\Foolscap）。"
)

var delayedDeleteSeq atomic.Uint64

// UninstallOutcome 描述卸载执行后的实际清理结果，供完成页如实反馈给用户。
type UninstallOutcome struct {
	UserDataPurged      bool
	UserDataSkippedNote string
}

type uninstallDeps struct {
	isAppRunning         func() bool
	reg                  regStore
	notifyShell          func()
	shortcutPaths        func() []string
	resolveUser          func() InitiatingUser
	currentExePath       func() (string, error)
	tempDir              func() string
	chdirToTemp          func() error
	scheduleDelayedClean func(filePath, emptyDirPath string) error
	removeUninstFile     func(path string) error
	removeFile           func(path string) error
	removeAll            func(path string) error
}

// MaybeRelaunchUninstallerFromTemp 在交互式卸载且未从临时副本启动时，复制自身到 %TEMP% 并重拉起，以释放原安装目录文件锁。
// 在 /S 静默模式下不重拉起，仅将工作目录切至 %TEMP%，由 PerformUninstall 在末尾安排进程退出后延迟删自身与空目录。
func MaybeRelaunchUninstallerFromTemp() (relaunched bool, exitCode int, err error) {
	cli := ParseUninstallArgs(os.Args[1:])
	if cli.RunFromTemp || cli.Silent {
		_ = os.Chdir(os.TempDir())
		return false, 0, nil
	}

	exePath, err := os.Executable()
	if err != nil {
		return false, 1, fmt.Errorf("无法定位当前卸载程序路径：%w", err)
	}
	exePath = cleanInstallDir(exePath)
	origDir := cleanInstallDir(filepath.Dir(exePath))

	tempDir := cleanInstallDir(os.TempDir())
	tempExe := filepath.Join(tempDir, fmt.Sprintf("%s%d.exe", tempUninstPrefix, os.Getpid()))
	if err := copyFileTo(exePath, tempExe); err != nil {
		return false, 1, fmt.Errorf("无法复制卸载程序到临时目录：%w", err)
	}

	childArgs := make([]string, 0, len(os.Args))
	childArgs = append(childArgs, flagRunFromTemp+origDir)
	childArgs = append(childArgs, os.Args[1:]...)

	cmd := exec.Command(tempExe, childArgs...)
	cmd.Dir = tempDir
	if err := cmd.Start(); err != nil {
		_ = os.Remove(tempExe)
		return false, 1, fmt.Errorf("无法启动临时卸载副本：%w", err)
	}
	return true, 0, nil
}

// ScheduleSelfDeleteIfTemp 在当前进程作为 %TEMP% 临时卸载副本运行时，安排进程退出后静默删除该副本。
func ScheduleSelfDeleteIfTemp() error {
	if !ParseUninstallArgs(os.Args[1:]).RunFromTemp {
		return nil
	}
	exePath, err := os.Executable()
	if err != nil {
		return err
	}
	exePath = cleanInstallDir(exePath)
	tempDir := cleanInstallDir(os.TempDir())
	// 仅允许清理位于 %TEMP% 内且以约定前缀命名的副本，防止误删非临时路径文件。
	if !isInsideOrEqualDir(exePath, tempDir) || !strings.HasPrefix(strings.ToLower(filepath.Base(exePath)), tempUninstPrefix) {
		return nil
	}
	_ = os.Chdir(tempDir)
	return scheduleDelayedDelete(exePath, "")
}

// PerformUninstallDetailed 按序执行卸载并返回详细清理结果；仅删除稿纸自身写入的文件与注册表项，非递归移除安装目录。
func PerformUninstallDetailed(opts UninstallOptions, report func(float64, string)) (UninstallOutcome, error) {
	return performUninstallWith(opts, report, defaultUninstallDeps())
}

// PerformUninstall 按序执行卸载；仅删除稿纸自身写入的文件与注册表项，非递归移除安装目录，并默认保留用户草稿。
func PerformUninstall(opts UninstallOptions, report func(float64, string)) error {
	_, err := PerformUninstallDetailed(opts, report)
	return err
}

func performUninstallWith(opts UninstallOptions, report func(float64, string), deps uninstallDeps) (UninstallOutcome, error) {
	var outcome UninstallOutcome
	emit := func(progress float64, status string) {
		if report != nil {
			report(progress, status)
		}
	}

	installDir := cleanInstallDir(opts.InstallDir)
	if installDir == "" || !filepath.IsAbs(installDir) {
		return outcome, fmt.Errorf("卸载目录无效。")
	}

	emit(0.05, "正在检查运行状态…")
	if deps.isAppRunning() {
		return outcome, fmt.Errorf("%w", ErrAppRunning)
	}

	// 优先移除主程序；若文件仍被占用，则在改动注册表与用户数据前提前中止，保持系统状态一致。
	emit(0.18, "正在移除程序文件…")
	exePath := filepath.Join(installDir, ExeName)
	if err := removeFileIgnoreNotExist(exePath); err != nil {
		return outcome, fmt.Errorf("移除程序文件失败，请确认稿纸未在运行：%w", err)
	}

	emit(0.34, "正在移除快捷方式…")
	for _, lnkPath := range deps.shortcutPaths() {
		if err := os.Remove(lnkPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			// 快捷方式移除失败不阻断后续卸载，避免已缺失权限或单用户场景中断清理。
			_ = err
		}
	}

	emit(0.50, "正在清理“打开方式”与默认关联…")
	if err := unregisterOpenWith(deps.reg); err != nil {
		return outcome, fmt.Errorf("清理“打开方式”注册表失败：%w", err)
	}
	if err := unregisterDefaultApp(deps.reg); err != nil {
		return outcome, fmt.Errorf("清理默认文件关联失败：%w", err)
	}
	deps.notifyShell()

	resolveUserFn := deps.resolveUser
	if resolveUserFn == nil {
		resolveUserFn = ResolveInitiatingUser
	}
	removeAllFn := deps.removeAll
	if removeAllFn == nil {
		removeAllFn = os.RemoveAll
	}
	removeFileFn := deps.removeFile
	if removeFileFn == nil {
		removeFileFn = os.Remove
	}
	tempDirFn := deps.tempDir
	if tempDirFn == nil {
		tempDirFn = os.TempDir
	}
	if opts.PurgeUserData {
		emit(0.65, "正在删除草稿、偏好与缓存数据…")
		user := resolveUserFn()
		appDataDir := cleanInstallDir(user.AppDataDir)
		if user.Resolved && appDataDir != "" {
			if err := purgeUserDataInDir(appDataDir, removeAllFn); err != nil {
				return outcome, err
			}
			// 清理自动更新诊断日志为尽力而为的非致命步骤，仅删 update.log 及空目录，失败不阻断卸载。
			cleanUpdateLog(user, tempDirFn(), removeFileFn)
			outcome.UserDataPurged = true
		} else if !user.SameAccount {
			// 跨账号管理员授权且未能可靠定位发起用户的 %AppData% 时，绝不误删当前管理员数据，由完成页如实说明。
			outcome.UserDataPurged = false
			outcome.UserDataSkippedNote = userDataSkippedCrossAccountNote
		} else {
			return outcome, fmt.Errorf("无法定位当前用户数据目录，已取消清理。")
		}
	}

	removeUninstFn := deps.removeUninstFile
	if removeUninstFn == nil {
		removeUninstFn = removeFileWithRetry
	}
	uninstPath := filepath.Join(installDir, UninstallExeName)
	curExe, _ := deps.currentExePath()
	if samePath(curExe, uninstPath) {
		// 静默卸载直接从安装目录运行时，先在所有同步清理全部成功后移除卸载条目，再安排退出后自删。
		emit(0.82, "正在清理卸载信息…")
		if err := deleteUninstallRegistry(deps.reg); err != nil {
			return outcome, fmt.Errorf("清理卸载注册表信息失败：%w", err)
		}
		emit(0.92, "正在清理卸载程序与安装目录…")
		_ = deps.chdirToTemp()
		if err := deps.scheduleDelayedClean(uninstPath, installDir); err != nil {
			return outcome, fmt.Errorf("安排延迟清理卸载程序失败：%w", err)
		}
	} else {
		emit(0.78, "正在清理卸载程序与安装目录…")
		if err := removeUninstFn(uninstPath); err != nil {
			return outcome, fmt.Errorf("移除卸载程序失败：%w", err)
		}
		// 严禁使用 os.RemoveAll：仅当安装目录为空时非递归移除，保留用户自行放入的其他文件。
		_ = os.Remove(installDir)

		// 在程序文件与用户数据均移除成功后再删卸载条目，避免中途失败后无法从系统设置重试卸载。
		emit(0.92, "正在清理卸载信息…")
		if err := deleteUninstallRegistry(deps.reg); err != nil {
			return outcome, fmt.Errorf("程序文件已移除，但清理系统卸载列表条目失败（%w），可在系统“已安装的应用”中手动移除", err)
		}
	}

	emit(1.0, "卸载完成。")
	return outcome, nil
}

func defaultUninstallDeps() uninstallDeps {
	return uninstallDeps{
		isAppRunning: IsAppRunning,
		reg:          winRegStore{},
		notifyShell:  notifyShellAssocChanged,
		shortcutPaths: func() []string {
			all := append([]string{}, startMenuShortcutCandidates()...)
			for _, p := range desktopShortcutCandidates() {
				all = appendUniquePath(all, p)
			}
			return all
		},
		resolveUser:          ResolveInitiatingUser,
		currentExePath:       os.Executable,
		tempDir:              os.TempDir,
		chdirToTemp:          func() error { return os.Chdir(os.TempDir()) },
		scheduleDelayedClean: scheduleDelayedDelete,
		removeUninstFile:     removeFileWithRetry,
		removeFile:           os.Remove,
		removeAll:            os.RemoveAll,
	}
}

// purgeUserDataInDir 清理发起用户 Roaming %AppData% 下的稿纸数据目录，对所有目标均做空路径、卷根目录与重解析点安全防护。
func purgeUserDataInDir(roamingAppData string, removeAllFn func(string) error) error {
	roamingDir := cleanInstallDir(roamingAppData)
	if roamingDir == "" || !filepath.IsAbs(roamingDir) || isVolumeRoot(roamingDir) {
		return fmt.Errorf("当前用户数据目录无效，已取消清理。")
	}

	targets := []string{
		filepath.Join(roamingDir, AppDataDirName),
		filepath.Join(roamingDir, ExeName),
	}
	for _, target := range targets {
		if err := safeRemoveUserDataTarget(target, removeAllFn); err != nil {
			return err
		}
	}
	return nil
}

// cleanUpdateLog 尽力清理已确认目标用户的 update.log 与空 %LOCALAPPDATA%\Foolscap 目录及归属临时日志，绝不递归删目录，且出错不中断卸载。
func cleanUpdateLog(user InitiatingUser, currentTempDir string, removeFn func(string) error) {
	if !user.Resolved {
		return
	}
	if removeFn == nil {
		removeFn = os.Remove
	}

	// 1. 仅移除 %LOCALAPPDATA%\Foolscap\update.log；仅当目录为普通目录且变为空时才非递归移除该目录。
	localDir := cleanInstallDir(user.LocalAppDataDir)
	if localDir != "" && filepath.IsAbs(localDir) && !isVolumeRoot(localDir) {
		logDir := filepath.Join(localDir, AppDataDirName)
		if dirInfo, err := os.Lstat(logDir); err == nil && dirInfo.IsDir() && (dirInfo.Mode()&os.ModeSymlink) == 0 && !isReparsePoint(logDir) {
			logFile := filepath.Join(logDir, updateLogFileName)
			if isSafeRegularLogFile(logFile) {
				_ = removeFn(logFile)
			}
			// 非递归移除：若目录中仍有其他文件，os.Remove 会自动保留目录并返回错误，此处按约定忽略。
			_ = removeFn(logDir)
		}
	}

	// 2. 清理归属同一用户的临时备用日志 foolscap-update.log；跨账号时绝不触碰当前管理员的 %TEMP%。
	for _, td := range resolveScopedTempDirs(user, currentTempDir) {
		fallbackLog := filepath.Join(td, updateLogFallbackFileName)
		if isSafeRegularLogFile(fallbackLog) {
			_ = removeFn(fallbackLog)
		}
	}
}

// isSafeRegularLogFile 校验目标为真实普通文件而非目录、符号链接或重解析点。
func isSafeRegularLogFile(path string) bool {
	cleanPath := cleanInstallDir(path)
	if cleanPath == "" || !filepath.IsAbs(cleanPath) || isVolumeRoot(cleanPath) {
		return false
	}
	info, err := os.Lstat(cleanPath)
	if err != nil {
		return false
	}
	if info.IsDir() || (info.Mode()&os.ModeSymlink) != 0 || isReparsePoint(cleanPath) {
		return false
	}
	return info.Mode().IsRegular()
}

// resolveScopedTempDirs 返回严格归属发起用户的临时目录候选列表；跨账号场景严禁回退到当前管理员的 currentTempDir。
func resolveScopedTempDirs(user InitiatingUser, currentTempDir string) []string {
	if !user.Resolved {
		return nil
	}
	var dirs []string
	addIfSafe := func(raw string) {
		cleaned := cleanInstallDir(raw)
		if cleaned == "" || !filepath.IsAbs(cleaned) || isVolumeRoot(cleaned) {
			return
		}
		if info, err := os.Lstat(cleaned); err != nil || !info.IsDir() || (info.Mode()&os.ModeSymlink) != 0 || isReparsePoint(cleaned) {
			return
		}
		dirs = appendUniquePath(dirs, cleaned)
	}

	if localDir := cleanInstallDir(user.LocalAppDataDir); localDir != "" && filepath.IsAbs(localDir) && !isVolumeRoot(localDir) {
		addIfSafe(filepath.Join(localDir, "Temp"))
	}
	if user.SameAccount {
		addIfSafe(currentTempDir)
	}
	return dirs
}

// safeRemoveUserDataTarget 拒绝操作卷根目录；若目标为符号链接或目录联接，仅移除链接本身而不递归进入目标外路径。
func safeRemoveUserDataTarget(target string, removeAllFn func(string) error) error {
	cleanTarget := cleanInstallDir(target)
	if cleanTarget == "" || !filepath.IsAbs(cleanTarget) || isVolumeRoot(cleanTarget) {
		return fmt.Errorf("用户数据目录路径无效，已取消清理。")
	}
	if linfo, err := os.Lstat(cleanTarget); err == nil {
		if (linfo.Mode()&os.ModeSymlink) != 0 || isReparsePoint(cleanTarget) {
			if rmErr := os.Remove(cleanTarget); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				return fmt.Errorf("清理用户数据目录“%s”失败：%w", cleanTarget, rmErr)
			}
			return nil
		}
	}
	if err := removeAllFn(cleanTarget); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("清理用户数据目录“%s”失败：%w", cleanTarget, err)
	}
	return nil
}

// EstimateUserDataBytes 有界估算发起用户的稿纸数据与更新日志总大小，跳过符号链接防越界与慢扫。
func EstimateUserDataBytes() (uint64, bool) {
	user := ResolveInitiatingUser()
	if !user.Resolved || cleanInstallDir(user.AppDataDir) == "" {
		return 0, false
	}
	targets := userDataEstimateTargets(user, os.TempDir())
	return estimateUserDataBytesInDirs(targets, maxUserDataScanEntries, maxUserDataScanDepth), true
}

func userDataEstimateTargets(user InitiatingUser, currentTempDir string) []string {
	var targets []string
	roaming := cleanInstallDir(user.AppDataDir)
	if roaming != "" && filepath.IsAbs(roaming) && !isVolumeRoot(roaming) {
		targets = append(targets, filepath.Join(roaming, AppDataDirName), filepath.Join(roaming, ExeName))
	}
	if local := cleanInstallDir(user.LocalAppDataDir); local != "" && filepath.IsAbs(local) && !isVolumeRoot(local) && !samePath(local, roaming) {
		logDir := filepath.Join(local, AppDataDirName)
		if info, err := os.Lstat(logDir); err == nil && info.IsDir() && (info.Mode()&os.ModeSymlink) == 0 && !isReparsePoint(logDir) {
			targets = append(targets, filepath.Join(logDir, updateLogFileName))
		}
	}
	for _, td := range resolveScopedTempDirs(user, currentTempDir) {
		targets = append(targets, filepath.Join(td, updateLogFallbackFileName))
	}
	return targets
}

func estimateUserDataBytesInDirs(roots []string, maxEntries, maxDepth int) uint64 {
	if maxEntries <= 0 {
		maxEntries = maxUserDataScanEntries
	}
	if maxDepth <= 0 {
		maxDepth = maxUserDataScanDepth
	}
	var total uint64
	visited := 0

	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		if visited >= maxEntries || depth > maxDepth {
			return
		}
		cleanDir := cleanInstallDir(dir)
		if cleanDir == "" || !filepath.IsAbs(cleanDir) || isVolumeRoot(cleanDir) {
			return
		}
		linfo, err := os.Lstat(cleanDir)
		if err != nil || (linfo.Mode()&os.ModeSymlink) != 0 || isReparsePoint(cleanDir) {
			return
		}
		if !linfo.IsDir() {
			if linfo.Size() > 0 {
				total += uint64(linfo.Size())
			}
			visited++
			return
		}
		entries, err := os.ReadDir(cleanDir)
		if err != nil {
			return
		}
		for _, entry := range entries {
			if visited >= maxEntries {
				return
			}
			visited++
			fullPath := filepath.Join(cleanDir, entry.Name())
			if (entry.Type()&os.ModeSymlink) != 0 || isReparsePoint(fullPath) {
				continue
			}
			if entry.IsDir() {
				if depth < maxDepth {
					walk(fullPath, depth+1)
				}
				continue
			}
			if info, infoErr := entry.Info(); infoErr == nil && info.Size() > 0 {
				total += uint64(info.Size())
			}
		}
	}

	for _, root := range roots {
		if visited >= maxEntries {
			break
		}
		walk(root, 0)
	}
	return total
}

func removeFileIgnoreNotExist(path string) error {
	err := os.Remove(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// removeFileWithRetry 短暂重试删除原目录中的 uninstall.exe，等待刚启动副本的父进程完全退出释放句柄。
func removeFileWithRetry(path string) error {
	var lastErr error
	for i := 0; i < uninstRemoveAttempts; i++ {
		err := os.Remove(path)
		if err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		}
		lastErr = err
		time.Sleep(uninstRemoveInterval)
	}
	return lastErr
}

func copyFileTo(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o700)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(dst)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(dst)
		return closeErr
	}
	return nil
}

// scheduleDelayedDelete 通过隐藏的 cmd.exe 延迟删除已退出进程的可执行文件及可选空目录（非递归 rmdir）。
func scheduleDelayedDelete(filePath, emptyDirPath string) error {
	cleanFile := cleanInstallDir(filePath)
	cleanDir := cleanInstallDir(emptyDirPath)
	if cleanFile == "" {
		return fmt.Errorf("待删除文件路径不能为空。")
	}
	if hasUnsafeCmdChars(cleanFile) || hasUnsafeCmdChars(cleanDir) {
		return fmt.Errorf("路径包含不安全字符，已取消延迟清理。")
	}

	// 使用 waitfor 而非 ping（VPN/TUN 下环回 ICMP 丢包会拖慢至 ~14s）或 timeout（隐藏无控制台窗口不支持输入重定向）；信号名仅允许字母数字。
	signal := fmt.Sprintf("FoolscapDel%dx%dx%d", os.Getpid(), time.Now().UnixNano(), delayedDeleteSeq.Add(1))
	var cmdLine string
	if cleanDir != "" {
		cmdLine = fmt.Sprintf(`cmd.exe /d /c "waitfor /t %d %s >nul 2>&1 & del /f /q "%s" & rmdir "%s""`, delayedDeleteWaitSeconds, signal, cleanFile, cleanDir)
	} else {
		cmdLine = fmt.Sprintf(`cmd.exe /d /c "waitfor /t %d %s >nul 2>&1 & del /f /q "%s""`, delayedDeleteWaitSeconds, signal, cleanFile)
	}

	cmdPath := filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe")
	if _, err := os.Stat(cmdPath); err != nil {
		cmdPath = "cmd.exe"
	}

	cmd := exec.Command(cmdPath)
	cmd.Dir = os.TempDir()
	// 使用原始 CmdLine 规避 Go 默认参数转义将双引号改为 \" 而导致 cmd.exe 解析失败的问题。
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
		CmdLine:       cmdLine,
	}
	return cmd.Start()
}

func hasUnsafeCmdChars(s string) bool {
	return strings.ContainsAny(s, "\"\r\n")
}
