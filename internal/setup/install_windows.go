//go:build windows

// 本文件实现稿纸安装流程：运行实例检测、WebView2 检查、带瞬态锁重试的原子写入与权限加固、快捷方式、注册表及降权重启应用。
package setup

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	transientMoveMaxWait      = 5 * time.Second
	transientACLMaxWait       = 3 * time.Second
	explorerLaunchVerifyWait  = 2 * time.Second
	explorerLaunchPollStep    = 150 * time.Millisecond
	createUnicodeEnvironment  = 0x00000400
	tokenLaunchDesiredAccess  = windows.TOKEN_QUERY | windows.TOKEN_DUPLICATE | windows.TOKEN_ASSIGN_PRIMARY | windows.TOKEN_ADJUST_DEFAULT | windows.TOKEN_ADJUST_SESSIONID
	defaultAppsSettingsURI    = "ms-settings:defaultapps?registeredAppMachine=" + RegisteredAppKey
)

var (
	transientLockBackoffSteps = []time.Duration{
		50 * time.Millisecond,
		100 * time.Millisecond,
		200 * time.Millisecond,
		300 * time.Millisecond,
		500 * time.Millisecond,
	}

	modAdvapi32Launch           = windows.NewLazySystemDLL("advapi32.dll")
	procCreateProcessWithTokenW = modAdvapi32Launch.NewProc("CreateProcessWithTokenW")

	modUserenvLaunch            = windows.NewLazySystemDLL("userenv.dll")
	procCreateEnvironmentBlock  = modUserenvLaunch.NewProc("CreateEnvironmentBlock")
	procDestroyEnvironmentBlock = modUserenvLaunch.NewProc("DestroyEnvironmentBlock")
)

type retryClock struct {
	now   func() time.Time
	sleep func(time.Duration)
}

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
	moveFile          func(src, dst string) error
	clock             retryClock
	logf              func(format string, args ...any)
}

type launchDeps struct {
	isElevated           func() bool
	launchViaShellToken  func(exePath, workDir string) (uint32, error)
	snapshotAppPIDs      func() map[uint32]struct{}
	isAppRunning         func() bool
	startExplorer        func(exePath string) error
	launchDirect         func(exePath, workDir string) error
	clock                retryClock
	explorerVerifyWindow time.Duration
	explorerPollInterval time.Duration
	logf                 func(format string, args ...any)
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
	logf := deps.logf
	if logf == nil {
		logf = func(string, ...any) {}
	}

	if err := ValidateInstallDir(opts.InstallDir); err != nil {
		return err
	}
	installDir := cleanInstallDir(opts.InstallDir)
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
	moveFn := deps.moveFile
	if moveFn == nil {
		moveFn = moveFileExReplace
	}

	emit(0.45, "正在写入程序文件…")
	if err := writeFileAtomicWith(exePath, appPayload, moveFn, deps.clock, logf); err != nil {
		return fmt.Errorf("写入程序文件失败，请确认稿纸未在运行且具有管理员权限：%w", err)
	}

	emit(0.60, "正在写入卸载程序…")
	if err := writeFileAtomicWith(uninstPath, uninstPayload, moveFn, deps.clock, logf); err != nil {
		return fmt.Errorf("写入卸载程序失败：%w", err)
	}

	if dirExisted && deps.materializeACLs != nil {
		if err := deps.materializeACLs(installDir); err != nil {
			return fmt.Errorf("保留安装目录既有文件权限失败：%w", err)
		}
	}
	if deps.hardenPermissions != nil {
		emit(0.68, "正在设置安装目录权限…")
		err := retryOnTransientLock(
			transientACLMaxWait,
			deps.clock,
			func(attempt int, retryErr error, wait time.Duration) {
				logf("HardenInstallPermissions(%s) transient lock retry #%d after %v: %v", installDir, attempt, wait, retryErr)
			},
			func() error {
				return deps.hardenPermissions(installDir, exePath, uninstPath)
			},
		)
		if err != nil {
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
	} else if opts.RemoveUnselected {
		for _, lnkPath := range deps.desktopPaths() {
			// 与卸载一致：快捷方式删不掉不影响程序使用，只记录日志。
			if err := removeFileIgnoreNotExist(lnkPath); err != nil {
				logf("remove unselected desktop shortcut failed: %v", err)
			}
		}
	}

	needNotify := false
	if opts.RegisterOpenWith {
		emit(0.82, "正在注册“打开方式”菜单…")
		if err := registerOpenWith(deps.reg, installDir); err != nil {
			return err
		}
		needNotify = true
	} else if opts.RemoveUnselected {
		existed, err := hasExistingOpenWith(deps.reg)
		if err != nil {
			return fmt.Errorf("取消“打开方式”注册失败：%w", err)
		}
		if existed {
			if err := unregisterOpenWith(deps.reg); err != nil {
				return fmt.Errorf("取消“打开方式”注册失败：%w", err)
			}
			needNotify = true
		}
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
	} else if opts.RemoveUnselected {
		existed, err := hasExistingDefaultApp(deps.reg)
		if err != nil {
			return fmt.Errorf("取消默认文件关联失败：%w", err)
		}
		if existed {
			if err := unregisterDefaultApp(deps.reg); err != nil {
				return fmt.Errorf("取消默认文件关联失败：%w", err)
			}
			needNotify = true
		}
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

// LaunchInstalledApp 在提权状态下优先通过桌面 Shell 令牌降权启动已安装的稿纸主程序，失败时依次回退 explorer.exe 校验与直接启动。
func LaunchInstalledApp(installDir string) error {
	return launchInstalledAppWith(installDir, defaultLaunchDeps())
}

func defaultLaunchDeps() launchDeps {
	return launchDeps{
		isElevated:           func() bool { return windows.GetCurrentProcessToken().IsElevated() },
		launchViaShellToken:  launchProcessViaDesktopShellToken,
		snapshotAppPIDs:      func() map[uint32]struct{} { return snapshotProcessPIDsByName(ExeName) },
		isAppRunning:         IsAppRunning,
		startExplorer:        func(exePath string) error { return exec.Command("explorer.exe", exePath).Start() },
		launchDirect:         launchProcessDirect,
		clock:                retryClock{now: time.Now, sleep: time.Sleep},
		explorerVerifyWindow: explorerLaunchVerifyWait,
		explorerPollInterval: explorerLaunchPollStep,
		logf:                 AppendUpdateLog,
	}
}

func launchInstalledAppWith(installDir string, deps launchDeps) error {
	dir := cleanInstallDir(installDir)
	if dir == "" {
		return fmt.Errorf("安装目录为空，无法启动稿纸。")
	}
	exePath := filepath.Join(dir, ExeName)
	if _, err := os.Stat(exePath); err != nil {
		return fmt.Errorf("找不到已安装的程序文件“%s”：%w", exePath, err)
	}

	logf := deps.logf
	if logf == nil {
		logf = func(string, ...any) {}
	}

	elevated := deps.isElevated != nil && deps.isElevated()
	if elevated {
		// 1. 优先通过当前桌面 Explorer 令牌创建普通权限主进程，既同步确认启动成功，又保留资源管理器拖放能力。
		if deps.launchViaShellToken != nil {
			if pid, err := deps.launchViaShellToken(exePath, dir); err == nil {
				logf("relaunch: CreateProcessWithTokenW succeeded (pid=%d, exe=%s)", pid, exePath)
				return nil
			} else {
				logf("relaunch: CreateProcessWithTokenW failed (%v), falling back to explorer.exe", err)
			}
		}

		// 2. 回退 explorer.exe <exePath> 后短时轮询确认新进程确已拉起，避免 explorer 静默丢弃。
		if deps.startExplorer != nil {
			var beforePIDs map[uint32]struct{}
			if deps.snapshotAppPIDs != nil {
				beforePIDs = deps.snapshotAppPIDs()
			}
			if err := deps.startExplorer(exePath); err == nil {
				if waitForNewAppInstance(beforePIDs, deps) {
					logf("relaunch: explorer.exe confirmed new %s instance", ExeName)
					return nil
				}
				logf("relaunch: explorer.exe returned nil but did not spawn %s within %v, falling back to direct launch", ExeName, deps.explorerVerifyWindow)
			} else {
				logf("relaunch: explorer.exe failed (%v), falling back to direct launch", err)
			}
		}
	}

	// 3. 非提权进程或前两级均失败时的直接启动兜底，确保不会静默失联。
	if deps.launchDirect != nil {
		if err := deps.launchDirect(exePath, dir); err != nil {
			logf("relaunch: direct launch failed (%v)", err)
			return err
		}
		logf("relaunch: direct launch succeeded (exe=%s, elevated=%v)", exePath, elevated)
		return nil
	}
	return fmt.Errorf("无法启动稿纸主程序“%s”。", exePath)
}

func waitForNewAppInstance(beforePIDs map[uint32]struct{}, deps launchDeps) bool {
	hasNewInstance := func() bool {
		if deps.snapshotAppPIDs != nil {
			after := deps.snapshotAppPIDs()
			for pid := range after {
				if _, existed := beforePIDs[pid]; !existed {
					return true
				}
			}
		}
		if len(beforePIDs) == 0 && deps.isAppRunning != nil && deps.isAppRunning() {
			return true
		}
		return false
	}

	if hasNewInstance() {
		return true
	}

	nowFn := deps.clock.now
	if nowFn == nil {
		nowFn = time.Now
	}
	sleepFn := deps.clock.sleep
	if sleepFn == nil {
		sleepFn = time.Sleep
	}
	window := deps.explorerVerifyWindow
	if window <= 0 {
		window = explorerLaunchVerifyWait
	}
	step := deps.explorerPollInterval
	if step <= 0 {
		step = explorerLaunchPollStep
	}

	deadline := nowFn().Add(window)
	for {
		now := nowFn()
		if !now.Before(deadline) {
			break
		}
		wait := step
		if left := deadline.Sub(now); left < wait {
			wait = left
		}
		sleepFn(wait)
		if hasNewInstance() {
			return true
		}
	}
	return false
}

// launchProcessViaDesktopShellToken 复制当前交互桌面 Explorer 的主令牌并在普通完整性下通过 CreateProcessWithTokenW 拉起程序。
func launchProcessViaDesktopShellToken(exePath, workDir string) (uint32, error) {
	hwnd, _, _ := procGetShellWindow.Call()
	if hwnd == 0 {
		return 0, errors.New("未找到桌面 Shell 窗口")
	}
	var shellPID uint32
	_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&shellPID)))
	if shellPID == 0 {
		return 0, errors.New("无法解析桌面 Shell 进程号")
	}

	shellProc, err := windows.OpenProcess(windows.PROCESS_QUERY_INFORMATION, false, shellPID)
	if err != nil {
		shellProc, err = windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, shellPID)
		if err != nil {
			return 0, fmt.Errorf("打开桌面 Shell 进程失败：%w", err)
		}
	}
	defer windows.CloseHandle(shellProc)

	var shellToken windows.Token
	if err := windows.OpenProcessToken(shellProc, windows.TOKEN_DUPLICATE, &shellToken); err != nil {
		return 0, fmt.Errorf("打开桌面 Shell 令牌失败：%w", err)
	}
	defer shellToken.Close()

	var primaryToken windows.Token
	if err := windows.DuplicateTokenEx(
		shellToken,
		tokenLaunchDesiredAccess,
		nil,
		windows.SecurityImpersonation,
		windows.TokenPrimary,
		&primaryToken,
	); err != nil {
		return 0, fmt.Errorf("复制主令牌失败：%w", err)
	}
	defer primaryToken.Close()

	appPtr, err := windows.UTF16PtrFromString(exePath)
	if err != nil {
		return 0, err
	}
	cmdLineSlice, err := windows.UTF16FromString(`"` + exePath + `"`)
	if err != nil {
		return 0, err
	}
	dirPtr, err := windows.UTF16PtrFromString(workDir)
	if err != nil {
		return 0, err
	}

	var envBlock uintptr
	var creationFlags uintptr
	if r1, _, _ := procCreateEnvironmentBlock.Call(
		uintptr(unsafe.Pointer(&envBlock)),
		uintptr(primaryToken),
		0,
	); r1 != 0 && envBlock != 0 {
		defer procDestroyEnvironmentBlock.Call(envBlock)
		creationFlags = createUnicodeEnvironment
	}

	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = windows.STARTF_USESHOWWINDOW
	si.ShowWindow = windows.SW_SHOWNORMAL
	var pi windows.ProcessInformation

	r1, _, callErr := procCreateProcessWithTokenW.Call(
		uintptr(primaryToken),
		0,
		uintptr(unsafe.Pointer(appPtr)),
		uintptr(unsafe.Pointer(&cmdLineSlice[0])),
		creationFlags,
		envBlock,
		uintptr(unsafe.Pointer(dirPtr)),
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if r1 == 0 {
		if callErr != nil && callErr != windows.ERROR_SUCCESS {
			return 0, fmt.Errorf("CreateProcessWithTokenW 失败：%w", callErr)
		}
		return 0, errors.New("CreateProcessWithTokenW 调用失败")
	}
	_ = windows.CloseHandle(pi.Thread)
	_ = windows.CloseHandle(pi.Process)
	return pi.ProcessId, nil
}

func launchProcessDirect(exePath, workDir string) error {
	cmd := exec.Command(exePath)
	cmd.Dir = workDir
	if err := cmd.Start(); err == nil {
		return nil
	}

	verbPtr, _ := windows.UTF16PtrFromString("open")
	filePtr, err := windows.UTF16PtrFromString(exePath)
	if err != nil {
		return err
	}
	dirPtr, err := windows.UTF16PtrFromString(workDir)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verbPtr, filePtr, nil, dirPtr, windows.SW_SHOWNORMAL)
}

func snapshotProcessPIDsByName(targetExe string) map[uint32]struct{} {
	pids := make(map[uint32]struct{})
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return pids
	}
	defer windows.CloseHandle(snap)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return pids
	}
	for {
		if strings.EqualFold(windows.UTF16ToString(entry.ExeFile[:]), targetExe) {
			pids[entry.ProcessID] = struct{}{}
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return pids
}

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
		moveFile:          moveFileExReplace,
		clock:             retryClock{now: time.Now, sleep: time.Sleep},
		logf:              AppendUpdateLog,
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

// isTransientFileLockError 判断错误是否属于进程刚退出或安全软件短时扫描导致的瞬态文件占用锁。
func isTransientFileLockError(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION)
}

// retryOnTransientLock 对瞬态文件锁错误按阶梯退避重试，直至成功、遇到非锁错误或超出 maxWait 上限。
func retryOnTransientLock(
	maxWait time.Duration,
	clock retryClock,
	onRetry func(attempt int, err error, wait time.Duration),
	fn func() error,
) error {
	nowFn := clock.now
	if nowFn == nil {
		nowFn = time.Now
	}
	sleepFn := clock.sleep
	if sleepFn == nil {
		sleepFn = time.Sleep
	}

	deadline := nowFn().Add(maxWait)
	for attempt := 1; ; attempt++ {
		err := fn()
		if err == nil || !isTransientFileLockError(err) {
			return err
		}
		now := nowFn()
		if !now.Before(deadline) {
			return err
		}
		idx := attempt - 1
		if idx >= len(transientLockBackoffSteps) {
			idx = len(transientLockBackoffSteps) - 1
		}
		wait := transientLockBackoffSteps[idx]
		if left := deadline.Sub(now); left < wait {
			wait = left
		}
		if wait <= 0 {
			return err
		}
		if onRetry != nil {
			onRetry(attempt, err, wait)
		}
		sleepFn(wait)
	}
}

func moveFileExReplace(src, dst string) error {
	srcPtr, err := windows.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	dstPtr, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(
		srcPtr,
		dstPtr,
		windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH,
	)
}

// writeFileAtomic 先写入同目录临时文件并刷盘，再通过带瞬态锁重试的 MoveFileEx 原子替换目标文件。
func writeFileAtomic(targetPath string, data []byte) error {
	return writeFileAtomicWith(targetPath, data, moveFileExReplace, retryClock{now: time.Now, sleep: time.Sleep}, AppendUpdateLog)
}

func writeFileAtomicWith(
	targetPath string,
	data []byte,
	moveFn func(src, dst string) error,
	clock retryClock,
	logf func(format string, args ...any),
) error {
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

	if moveFn == nil {
		moveFn = moveFileExReplace
	}
	err = retryOnTransientLock(
		transientMoveMaxWait,
		clock,
		func(attempt int, retryErr error, wait time.Duration) {
			if logf != nil {
				logf("MoveFileEx(%s) transient lock retry #%d after %v: %v", filepath.Base(targetPath), attempt, wait, retryErr)
			}
		},
		func() error {
			return moveFn(tmpPath, targetPath)
		},
	)
	if err != nil {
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
