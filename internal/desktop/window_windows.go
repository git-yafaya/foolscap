//go:build windows

// 本文件封装 Windows 窗口半屏贴靠（含 DWM 隐形边框补偿）、资源管理器文件定位、升级来源版本读取与提权启动安装程序。
package desktop

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"foolscap/internal/setup"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	wailsWindowClassName = "wailsWindow"

	monitorDefaultToNearest  = 2
	gwOwner                  = 4
	swShowNormal             = 1
	swRestore                = 9
	swpNoSize                = 0x0001
	swpNoMove                = 0x0002
	swpNoZOrder              = 0x0004
	swpNoActivate            = 0x0010
	swpFrameChanged          = 0x0020
	swpShowWindow            = 0x0040
	dwmwaExtendedFrameBounds = 9

	hwndTopmost   = ^uintptr(0)
	hwndNoTopmost = ^uintptr(1)
	gwlExStyle    = ^uintptr(19)
	wsExTopmost   = uintptr(0x00000008)
	asfwAny       = uintptr(0xFFFFFFFF)

	maxWindowClassBuf   = 256
	maxDWMInsetPixels   = 32
	shellExecSuccessMin = 32
	seErrAccessDenied   = 5
	storeLockTimeoutMs  = 10000

	coInitApartmentThreaded = 0x2
	coInitDisableOle1DDE    = 0x4
	hresultSOk              = 0x00000000
	hresultSFalse           = 0x00000001
	rpcEChangedMode         = 0x80010106

	sideLeft  = "left"
	sideRight = "right"
)

var (
	modUser32  = windows.NewLazySystemDLL("user32.dll")
	modDwmapi  = windows.NewLazySystemDLL("dwmapi.dll")
	modShell32 = windows.NewLazySystemDLL("shell32.dll")
	modOle32   = windows.NewLazySystemDLL("ole32.dll")

	procEnumWindows                = modUser32.NewProc("EnumWindows")
	procGetWindowThreadProcessId   = modUser32.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible            = modUser32.NewProc("IsWindowVisible")
	procGetClassNameW              = modUser32.NewProc("GetClassNameW")
	procGetWindow                  = modUser32.NewProc("GetWindow")
	procGetWindowRect              = modUser32.NewProc("GetWindowRect")
	procIsZoomed                   = modUser32.NewProc("IsZoomed")
	procIsIconic                   = modUser32.NewProc("IsIconic")
	procShowWindow                 = modUser32.NewProc("ShowWindow")
	procSetWindowPos               = modUser32.NewProc("SetWindowPos")
	procGetWindowLongPtrW          = modUser32.NewProc("GetWindowLongPtrW")
	procGetWindowLongW             = modUser32.NewProc("GetWindowLongW")
	procGetForegroundWindow        = modUser32.NewProc("GetForegroundWindow")
	procAttachThreadInput          = modUser32.NewProc("AttachThreadInput")
	procBringWindowToTop           = modUser32.NewProc("BringWindowToTop")
	procSetForegroundWindow        = modUser32.NewProc("SetForegroundWindow")
	procSetActiveWindow            = modUser32.NewProc("SetActiveWindow")
	procAllowSetForegroundWindow   = modUser32.NewProc("AllowSetForegroundWindow")
	procMonitorFromWindow          = modUser32.NewProc("MonitorFromWindow")
	procMonitorFromPoint           = modUser32.NewProc("MonitorFromPoint")
	procGetMonitorInfoW            = modUser32.NewProc("GetMonitorInfoW")
	procGetCursorPos               = modUser32.NewProc("GetCursorPos")
	procGetDpiForWindow            = modUser32.NewProc("GetDpiForWindow")
	procGetDpiForSystem            = modUser32.NewProc("GetDpiForSystem")
	procDwmGetWindowAttribute      = modDwmapi.NewProc("DwmGetWindowAttribute")
	procShellExecuteW              = modShell32.NewProc("ShellExecuteW")
	procILCreateFromPathW          = modShell32.NewProc("ILCreateFromPathW")
	procSHOpenFolderAndSelectItems = modShell32.NewProc("SHOpenFolderAndSelectItems")
	procILFree                     = modShell32.NewProc("ILFree")
	procCoInitializeEx             = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize             = modOle32.NewProc("CoUninitialize")
)

type winRect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

type winPoint struct {
	X int32
	Y int32
}

type monitorInfo struct {
	CbSize    uint32
	RcMonitor winRect
	RcWork    winRect
	DwFlags   uint32
}

type dwmInsets struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

var (
	enumWindowMu       sync.Mutex
	enumWindowOnce     sync.Once
	enumWindowCallback uintptr
	enumWindowState struct {
		targetPID   uint32
		allowHidden bool
		exactMatch  uintptr
		fallback    uintptr
	}
)

// RememberWindowSide 在标题栏首次按下时记录窗口（或最大化时的鼠标）更靠近屏幕左侧还是右侧，供三击半屏贴靠使用。
func (a *App) RememberWindowSide() {
	hwnd := findMainWindowHandle(uint32(os.Getpid()))
	if hwnd == 0 {
		return
	}
	workRc, ok := getMonitorWorkRect(hwnd)
	if !ok {
		return
	}
	nearRight, ok := detectCurrentNearRight(hwnd, workRc)
	if !ok {
		return
	}

	a.mu.Lock()
	a.lastNearRight = nearRight
	a.hasRememberedSide = true
	a.mu.Unlock()
}

// SnapNearestHalf 将窗口恢复为常规状态并按 DWM 可见边框补偿严丝合缝地贴靠到当前显示器较近的左半屏或右半屏。
func (a *App) SnapNearestHalf() string {
	a.mu.Lock()
	nearRight := a.lastNearRight
	hasRemembered := a.hasRememberedSide
	a.hasRememberedSide = false
	a.mu.Unlock()

	hwnd := findMainWindowHandle(uint32(os.Getpid()))
	if hwnd == 0 {
		return sideName(nearRight)
	}

	// 先在恢复窗口前读取所在显示器工作区，避免还原后跳屏或错算屏幕边界。
	workRc, ok := getMonitorWorkRect(hwnd)
	if !ok {
		return sideName(nearRight)
	}

	if !hasRemembered {
		if detected, ok := detectCurrentNearRight(hwnd, workRc); ok {
			nearRight = detected
		}
	}

	// 标题栏三击前第二击通常会触发最大化，需先清除 WS_MAXIMIZE 再调整尺寸。
	if isWindowZoomed(hwnd) {
		procShowWindow.Call(hwnd, swRestore)
	}

	insets := queryDWMFrameInsets(hwnd)
	x, y, w, h := calcHalfSnapRect(workRc, nearRight, insets)
	if w > 0 && h > 0 {
		procSetWindowPos.Call(
			hwnd,
			0,
			uintptr(x),
			uintptr(y),
			uintptr(w),
			uintptr(h),
			swpNoZOrder|swpNoActivate|swpFrameChanged,
		)
	}
	return sideName(nearRight)
}

func sideName(nearRight bool) string {
	if nearRight {
		return sideRight
	}
	return sideLeft
}

// findMainWindowHandle 枚举当前进程的顶层可见窗口，优先匹配 Wails 主窗口类名。
func findMainWindowHandle(targetPID uint32) uintptr {
	return findProcessWindowHandle(targetPID, false)
}

// findOwnWailsWindowHandle 查找当前进程的 Wails 主窗口句柄，若窗口尚在启动未显示则回退匹配隐藏中的 wailsWindow。
func findOwnWailsWindowHandle(targetPID uint32) uintptr {
	if hwnd := findProcessWindowHandle(targetPID, false); hwnd != 0 {
		return hwnd
	}
	return findProcessWindowHandle(targetPID, true)
}

func findProcessWindowHandle(targetPID uint32, allowHidden bool) uintptr {
	enumWindowOnce.Do(func() {
		enumWindowCallback = syscall.NewCallback(enumWindowsProc)
	})

	enumWindowMu.Lock()
	defer enumWindowMu.Unlock()

	enumWindowState.targetPID = targetPID
	enumWindowState.allowHidden = allowHidden
	enumWindowState.exactMatch = 0
	enumWindowState.fallback = 0

	procEnumWindows.Call(enumWindowCallback, 0)
	if enumWindowState.exactMatch != 0 {
		return enumWindowState.exactMatch
	}
	if allowHidden {
		return 0
	}
	return enumWindowState.fallback
}

func enumWindowsProc(hwnd uintptr, _ uintptr) uintptr {
	if !enumWindowState.allowHidden {
		visible, _, _ := procIsWindowVisible.Call(hwnd)
		if visible == 0 {
			return 1
		}
	}

	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid != enumWindowState.targetPID {
		return 1
	}

	var classBuf [maxWindowClassBuf]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&classBuf[0])), uintptr(len(classBuf)))
	if n > 0 {
		className := syscall.UTF16ToString(classBuf[:n])
		if strings.EqualFold(className, wailsWindowClassName) {
			enumWindowState.exactMatch = hwnd
			return 0
		}
	}

	if !enumWindowState.allowHidden && enumWindowState.fallback == 0 {
		owner, _, _ := procGetWindow.Call(hwnd, gwOwner)
		if owner == 0 {
			var rc winRect
			if ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc))); ok != 0 {
				if rc.Right > rc.Left && rc.Bottom > rc.Top {
					enumWindowState.fallback = hwnd
				}
			}
		}
	}
	return 1
}

func getMonitorWorkRect(hwnd uintptr) (winRect, bool) {
	monitor, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	if monitor == 0 {
		return winRect{}, false
	}
	var info monitorInfo
	info.CbSize = uint32(unsafe.Sizeof(info))
	ok, _, _ := procGetMonitorInfoW.Call(monitor, uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return winRect{}, false
	}
	return info.RcWork, true
}

func isWindowZoomed(hwnd uintptr) bool {
	res, _, _ := procIsZoomed.Call(hwnd)
	return res != 0
}

func detectCurrentNearRight(hwnd uintptr, workRc winRect) (bool, bool) {
	if isWindowZoomed(hwnd) {
		var pt winPoint
		ok, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
		if ok == 0 {
			return false, false
		}
		return isCursorNearRight(pt.X, workRc), true
	}

	var rc winRect
	ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
	if ok == 0 {
		return false, false
	}
	return isWindowNearRight(rc, workRc), true
}

// queryDWMFrameInsets 计算 Windows 10/11 DWM 透明调整边框相对 GetWindowRect 的内缩像素。
func queryDWMFrameInsets(hwnd uintptr) dwmInsets {
	var winRc winRect
	if ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&winRc))); ok == 0 {
		return dwmInsets{}
	}
	var frameRc winRect
	hr, _, _ := procDwmGetWindowAttribute.Call(
		hwnd,
		dwmwaExtendedFrameBounds,
		uintptr(unsafe.Pointer(&frameRc)),
		unsafe.Sizeof(frameRc),
	)
	if hr != 0 {
		return dwmInsets{}
	}
	return calcDWMInsets(winRc, frameRc)
}

// isWindowNearRight 比较窗口距离工作区左、右边缘的距离，返回是否更靠近右侧。
func isWindowNearRight(rc, workRc winRect) bool {
	distLeft := int64(rc.Left) - int64(workRc.Left)
	distRight := int64(workRc.Right) - int64(rc.Right)
	return distRight < distLeft
}

// isCursorNearRight 判断光标横坐标是否位于当前显示器工作区中线右侧。
func isCursorNearRight(cursorX int32, workRc winRect) bool {
	midX := (int64(workRc.Left) + int64(workRc.Right)) / 2
	return int64(cursorX) > midX
}

// calcDWMInsets 根据窗口外框与 DWM 可见边框计算四边隐形边框厚度，并拦截异常值。
func calcDWMInsets(winRc, frameRc winRect) dwmInsets {
	clamp := func(v int32) int32 {
		if v < 0 || v > maxDWMInsetPixels {
			return 0
		}
		return v
	}
	return dwmInsets{
		Left:   clamp(frameRc.Left - winRc.Left),
		Top:    clamp(frameRc.Top - winRc.Top),
		Right:  clamp(winRc.Right - frameRc.Right),
		Bottom: clamp(winRc.Bottom - frameRc.Bottom),
	}
}

// calcHalfSnapRect 计算补偿 DWM 隐形边框后的左半屏或右半屏目标窗口坐标与尺寸。
func calcHalfSnapRect(workRc winRect, nearRight bool, insets dwmInsets) (x, y, w, h int32) {
	workW := workRc.Right - workRc.Left
	workH := workRc.Bottom - workRc.Top
	if workW <= 0 || workH <= 0 {
		return 0, 0, 0, 0
	}

	halfW := workW / 2
	visX := workRc.Left
	visW := halfW
	if nearRight {
		visX = workRc.Left + halfW
		visW = workW - halfW
	}
	visY := workRc.Top
	visH := workH

	x = visX - insets.Left
	y = visY - insets.Top
	w = visW + insets.Left + insets.Right
	h = visH + insets.Top + insets.Bottom
	return x, y, w, h
}

// launchInstallerElevated 绑定主窗口句柄并通过 ShellExecuteW runas 提权运行更新安装程序；若窗口置顶则先临时解除置顶防遮挡 UAC。
func launchInstallerElevated(installerPath, args, workDir string) (bool, error) {
	verbPtr, err := windows.UTF16PtrFromString("runas")
	if err != nil {
		return false, errors.New("无法准备更新安装启动参数。")
	}
	filePtr, err := windows.UTF16PtrFromString(installerPath)
	if err != nil {
		return false, errors.New("更新安装程序路径无效。")
	}
	paramsPtr, err := windows.UTF16PtrFromString(args)
	if err != nil {
		return false, errors.New("更新安装参数无效。")
	}
	dirPtr, err := windows.UTF16PtrFromString(workDir)
	if err != nil {
		return false, errors.New("更新工作目录无效。")
	}

	ownerHwnd := findMainWindowHandle(uint32(os.Getpid()))
	return launchWithTopmostGuard(
		ownerHwnd,
		isWindowTopmost,
		setWindowTopmost,
		func(hwnd uintptr) (uintptr, error) {
			ret, _, callErr := procShellExecuteW.Call(
				hwnd,
				uintptr(unsafe.Pointer(verbPtr)),
				uintptr(unsafe.Pointer(filePtr)),
				uintptr(unsafe.Pointer(paramsPtr)),
				uintptr(unsafe.Pointer(dirPtr)),
				swShowNormal,
			)
			return ret, callErr
		},
	)
}

func isWindowTopmost(hwnd uintptr) bool {
	if hwnd == 0 {
		return false
	}
	proc := procGetWindowLongPtrW
	if proc.Find() != nil {
		proc = procGetWindowLongW
	}
	exStyle, _, _ := proc.Call(hwnd, gwlExStyle)
	return (exStyle & wsExTopmost) != 0
}

func setWindowTopmost(hwnd uintptr, topmost bool) {
	if hwnd == 0 {
		return
	}
	insertAfter := hwndNoTopmost
	if topmost {
		insertAfter = hwndTopmost
	}
	procSetWindowPos.Call(hwnd, insertAfter, 0, 0, 0, 0, uintptr(swpNoMove|swpNoSize|swpNoActivate))
}

// launchWithTopmostGuard 在拉起 UAC 前临时取消主窗口置顶，避免无边框置顶窗口盖住系统授权框；取消或失败时恢复原置顶状态。
func launchWithTopmostGuard(
	ownerHwnd uintptr,
	checkTopmost func(uintptr) bool,
	applyTopmost func(uintptr, bool),
	execShell func(uintptr) (uintptr, error),
) (bool, error) {
	wasTopmost := ownerHwnd != 0 && checkTopmost != nil && checkTopmost(ownerHwnd)
	if wasTopmost && applyTopmost != nil {
		applyTopmost(ownerHwnd, false)
	}
	ret, callErr := execShell(ownerHwnd)
	started, err := interpretShellExecuteResult(ret, callErr)
	if !started && wasTopmost && applyTopmost != nil {
		applyTopmost(ownerHwnd, true)
	}
	return started, err
}

// interpretShellExecuteResult 将 ShellExecuteW 返回值与系统错误码映射为启动结果，区分 UAC 取消与真实错误。
func interpretShellExecuteResult(ret uintptr, lastErr error) (bool, error) {
	if ret > shellExecSuccessMin {
		return true, nil
	}
	if ret == seErrAccessDenied || errors.Is(lastErr, windows.ERROR_CANCELLED) {
		return false, nil
	}
	return false, fmt.Errorf("无法启动更新安装程序（错误码 %d）。", ret)
}

// readInstalledPreviousVersion 从 64 位 HKLM 卸载注册表读取安装程序升级前记录的上一版本号。
func readInstalledPreviousVersion() string {
	return readPreviousVersionFromKey(registry.LOCAL_MACHINE, setup.UninstallRegKey)
}

func readPreviousVersionFromKey(root registry.Key, keyPath string) string {
	k, err := registry.OpenKey(root, keyPath, registry.QUERY_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return ""
	}
	defer k.Close()

	val, _, err := k.GetStringValue(setup.PreviousVersionValueName)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(val)
}

// revealFileInExplorerOS 在独立 STA COM 线程上调用 SHOpenFolderAndSelectItems 选中目标文件，无命令行拼接注入风险。
func revealFileInExplorerOS(cleanPath string) error {
	errCh := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		errCh <- revealFileInExplorerOnLockedThread(cleanPath)
	}()
	return <-errCh
}

func revealFileInExplorerOnLockedThread(cleanPath string) error {
	hr, _, _ := procCoInitializeEx.Call(0, coInitApartmentThreaded|coInitDisableOle1DDE)
	hr32 := uint32(hr)
	if hr32 == hresultSOk || hr32 == hresultSFalse {
		defer procCoUninitialize.Call()
	} else if hr32 != rpcEChangedMode {
		return openParentFolderFallback(cleanPath)
	}

	pathPtr, err := windows.UTF16PtrFromString(cleanPath)
	if err != nil {
		return errors.New("文件路径无效。")
	}

	pidl, _, _ := procILCreateFromPathW.Call(uintptr(unsafe.Pointer(pathPtr)))
	if pidl != 0 {
		defer procILFree.Call(pidl)
		selHR, _, _ := procSHOpenFolderAndSelectItems.Call(pidl, 0, 0, 0)
		if int32(selHR) >= 0 {
			return nil
		}
	}
	return openParentFolderFallback(cleanPath)
}

// openParentFolderFallback 在 SHOpenFolderAndSelectItems 不可用时安全打开文件所在目录（不拼接命令行参数）。
func openParentFolderFallback(cleanPath string) error {
	parentDir := filepath.Dir(cleanPath)
	verbPtr, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return errors.New("无法在资源管理器中显示该文件。")
	}
	dirPtr, err := windows.UTF16PtrFromString(parentDir)
	if err != nil {
		return errors.New("无法在资源管理器中显示该文件。")
	}
	ret, _, _ := procShellExecuteW.Call(
		0,
		uintptr(unsafe.Pointer(verbPtr)),
		uintptr(unsafe.Pointer(dirPtr)),
		0,
		uintptr(unsafe.Pointer(dirPtr)),
		swShowNormal,
	)
	if ret <= shellExecSuccessMin {
		return errors.New("无法在资源管理器中显示该文件。")
	}
	return nil
}

// AllowAnySetForeground 允许任意目标进程将窗口激活至前台，供第二实例唤醒主窗口或父窗口拉起子窗口前调用。
func AllowAnySetForeground() {
	_, _, _ = procAllowSetForegroundWindow.Call(asfwAny)
}

// allowProcessSetForeground 允许指定 PID 的目标进程接管前台焦点，供跨窗口停靠标签后置前目标窗口。
func allowProcessSetForeground(pid uint32) {
	if pid == 0 {
		AllowAnySetForeground()
		return
	}
	_, _, _ = procAllowSetForegroundWindow.Call(uintptr(pid))
}

// AcquireRunningInstanceMutex 为当前稿纸进程创建共享运行态互斥体，返回启动前是否已有其他稿纸实例在运行及释放函数。
func AcquireRunningInstanceMutex() (alreadyRunning bool, release func()) {
	wasRunning := setup.IsAppRunning()
	namePtr, err := windows.UTF16PtrFromString(setup.RunningInstanceMutex)
	if err != nil {
		return wasRunning, func() {}
	}
	handle, createErr := windows.CreateMutex(nil, false, namePtr)
	if handle == 0 {
		return wasRunning || errors.Is(createErr, windows.ERROR_ACCESS_DENIED), func() {}
	}
	alreadyRunning = wasRunning || errors.Is(createErr, windows.ERROR_ALREADY_EXISTS)
	return alreadyRunning, func() {
		_ = windows.CloseHandle(handle)
	}
}

// AcquirePrimaryWindowMutex 尝试抢占唯一主窗口互斥体；若互斥体已存在则立即关闭副本句柄并返回 false，确保退出后可重新选举主窗口。
func AcquirePrimaryWindowMutex() (gotPrimary bool, release func()) {
	return acquireNamedPrimaryMutex(setup.PrimaryWindowMutex)
}

func acquireNamedPrimaryMutex(name string) (gotPrimary bool, release func()) {
	if name == "" {
		return false, func() {}
	}
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return false, func() {}
	}
	handle, createErr := windows.CreateMutex(nil, false, namePtr)
	if handle == 0 {
		return false, func() {}
	}
	if errors.Is(createErr, windows.ERROR_ALREADY_EXISTS) {
		// 非主窗口绝不能保留副本句柄，否则主窗口退出后互斥体仍存活，导致后续窗口无法恢复主窗口角色。
		_ = windows.CloseHandle(handle)
		return false, func() {}
	}
	return true, func() {
		_ = windows.CloseHandle(handle)
	}
}

// withCrossProcessStoreMutexOS 在锁定的 OS 线程上获取 Windows 跨进程命名互斥体，执行 fn 后可靠释放。
func withCrossProcessStoreMutexOS(mutexName string, fn func() error) error {
	if mutexName == "" {
		mutexName = setup.StoreLockMutex
	}
	namePtr, err := windows.UTF16PtrFromString(mutexName)
	if err != nil {
		return errors.New("无法初始化跨进程数据锁。")
	}

	// Win32 互斥体归属获取它的 OS 线程，必须锁定线程直至 ReleaseMutex 完成，避免 goroutine 切线程后释放失败。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	handle, createErr := windows.CreateMutex(nil, false, namePtr)
	if handle == 0 {
		return fmt.Errorf("无法创建跨进程数据锁：%w", createErr)
	}
	defer windows.CloseHandle(handle)

	waitStatus, waitErr := windows.WaitForSingleObject(handle, storeLockTimeoutMs)
	if waitStatus != uint32(windows.WAIT_OBJECT_0) && waitStatus != uint32(windows.WAIT_ABANDONED) {
		if waitErr != nil {
			return fmt.Errorf("等待跨进程数据锁失败：%w", waitErr)
		}
		return errors.New("等待跨进程数据锁超时，请稍后重试。")
	}
	defer windows.ReleaseMutex(handle)

	return fn()
}

// hasOtherAppInstancesOS 检测本机是否存在除当前进程外的其他稿纸主程序进程。
func hasOtherAppInstancesOS() bool {
	exePath, err := os.Executable()
	if err != nil {
		return false
	}
	// 仅在真实稿纸主程序进程内扫描，避免 go test 进程被宿主机已打开的稿纸窗口误伤。
	if !strings.EqualFold(filepath.Base(exePath), setup.ExeName) {
		return false
	}
	return countOtherProcessesByName(setup.ExeName, uint32(os.Getpid())) > 0
}

// countOtherProcessesByName 通过进程快照统计除 selfPID 以外同名可执行文件的运行数量。
func countOtherProcessesByName(targetExe string, selfPID uint32) int {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(snap)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return 0
	}

	count := 0
	for {
		if entry.ProcessID != selfPID && strings.EqualFold(windows.UTF16ToString(entry.ExeFile[:]), targetExe) {
			count++
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return count
}

// bringMainWindowToFrontOS 将稿纸主窗口从后台或最小化状态弹出至前台并激活输入焦点，同时维持用户原有置顶设置。
func bringMainWindowToFrontOS(keepAlwaysOnTop bool) {
	hwnd := findMainWindowHandle(uint32(os.Getpid()))
	if hwnd == 0 {
		return
	}
	bringWindowHandleToFrontWithTopmost(hwnd, keepAlwaysOnTop)
}

// bringWindowHandleToFrontOS 将指定窗口（含跨进程同程序目标窗口）弹出至前台并保留其既有置顶状态。
func bringWindowHandleToFrontOS(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	bringWindowHandleToFrontWithTopmost(hwnd, isWindowTopmost(hwnd))
}

func bringWindowHandleToFrontWithTopmost(hwnd uintptr, keepAlwaysOnTop bool) {
	// AttachThreadInput 绑定当前 OS 线程，需锁定线程直至函数结束前成对解绑。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	}

	curTID := windows.GetCurrentThreadId()
	fgHwnd, _, _ := procGetForegroundWindow.Call()
	if fgHwnd != 0 && fgHwnd != hwnd {
		fgTID, _, _ := procGetWindowThreadProcessId.Call(fgHwnd, 0)
		if fgTID != 0 && uint32(fgTID) != curTID {
			if ok, _, _ := procAttachThreadInput.Call(uintptr(curTID), fgTID, 1); ok != 0 {
				defer procAttachThreadInput.Call(uintptr(curTID), fgTID, 0)
			}
		}
	}
	winTID, _, _ := procGetWindowThreadProcessId.Call(hwnd, 0)
	if winTID != 0 && uint32(winTID) != curTID {
		if ok, _, _ := procAttachThreadInput.Call(uintptr(curTID), winTID, 1); ok != 0 {
			defer procAttachThreadInput.Call(uintptr(curTID), winTID, 0)
		}
	}

	flags := uintptr(swpNoMove | swpNoSize | swpShowWindow)
	procSetWindowPos.Call(hwnd, hwndTopmost, 0, 0, 0, 0, flags)
	if !keepAlwaysOnTop {
		procSetWindowPos.Call(hwnd, hwndNoTopmost, 0, 0, 0, 0, flags)
	}
	procBringWindowToTop.Call(hwnd)
	procSetForegroundWindow.Call(hwnd)
	procSetActiveWindow.Call(hwnd)
}

// getWindowDPI 读取指定窗口的物理 DPI，不可用时回退系统 DPI 与 96。
func getWindowDPI(hwnd uintptr) uint32 {
	if hwnd != 0 && procGetDpiForWindow.Find() == nil {
		if dpi, _, _ := procGetDpiForWindow.Call(hwnd); dpi > 0 {
			return uint32(dpi)
		}
	}
	if procGetDpiForSystem.Find() == nil {
		if dpi, _, _ := procGetDpiForSystem.Call(); dpi > 0 {
			return uint32(dpi)
		}
	}
	return 96
}

// getWindowVisibleFrame 优先读取 DWM 可见边框，失败时回退 GetWindowRect。
func getWindowVisibleFrame(hwnd uintptr) (winRect, bool) {
	var frame winRect
	hr, _, _ := procDwmGetWindowAttribute.Call(
		hwnd,
		dwmwaExtendedFrameBounds,
		uintptr(unsafe.Pointer(&frame)),
		unsafe.Sizeof(frame),
	)
	if hr == 0 && frame.Right > frame.Left && frame.Bottom > frame.Top {
		return frame, true
	}
	if ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&frame))); ok != 0 && frame.Right > frame.Left && frame.Bottom > frame.Top {
		return frame, true
	}
	return winRect{}, false
}

// clampWindowPosToMonitorWorkArea 将窗口按指定物理坐标夹紧至锚点所在显示器的工作区内。
func clampWindowPosToMonitorWorkArea(x, y, winW, winH, anchorX, anchorY int32) (int32, int32) {
	workRc, ok := getMonitorWorkRectAtPoint(anchorX, anchorY)
	if !ok {
		workRc, ok = getMonitorWorkRectAtPoint(x, y)
		if !ok {
			return x, y
		}
	}
	return clampWindowOrigin(x, y, winW, winH, workRc)
}

// clampPointToMonitorWorkArea 将目标起始点夹紧至光标所在显示器工作区，防止负偏移把新窗口误判到相邻显示器。
func clampPointToMonitorWorkArea(x, y, anchorX, anchorY int32) (int32, int32) {
	workRc, ok := getMonitorWorkRectAtPoint(anchorX, anchorY)
	if !ok {
		return x, y
	}
	if x < workRc.Left {
		x = workRc.Left
	} else if workRc.Right > workRc.Left && x >= workRc.Right {
		x = workRc.Right - 1
	}
	if y < workRc.Top {
		y = workRc.Top
	} else if workRc.Bottom > workRc.Top && y >= workRc.Bottom {
		y = workRc.Bottom - 1
	}
	return x, y
}

// positionMainWindowOS 将新拉起的拖出窗口按物理像素目标坐标夹紧至对应显示器工作区内，并在跨 DPI 缩放后二次校验边界。
func positionMainWindowOS(targetX, targetY int) {
	hwnd := findMainWindowHandle(uint32(os.Getpid()))
	if hwnd == 0 {
		return
	}
	workRc, ok := getMonitorWorkRectAtPoint(int32(targetX), int32(targetY))
	if !ok {
		workRc, ok = getMonitorWorkRect(hwnd)
		if !ok {
			return
		}
	}

	var rc winRect
	if ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc))); ok == 0 {
		return
	}
	winW := rc.Right - rc.Left
	winH := rc.Bottom - rc.Top
	clampedX, clampedY := clampWindowOrigin(int32(targetX), int32(targetY), winW, winH, workRc)
	procSetWindowPos.Call(
		hwnd,
		0,
		uintptr(clampedX),
		uintptr(clampedY),
		0,
		0,
		swpNoSize|swpNoZOrder|swpNoActivate,
	)

	// 跨不同 DPI 屏幕移动可能触发 WM_DPICHANGED 导致窗口尺寸变化，按最新尺寸再夹紧一次防止溢出屏幕。
	var rcAfter winRect
	if ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rcAfter))); ok != 0 {
		winW2 := rcAfter.Right - rcAfter.Left
		winH2 := rcAfter.Bottom - rcAfter.Top
		if winW2 != winW || winH2 != winH {
			if workAfter, okWork := getMonitorWorkRect(hwnd); okWork {
				clampedX2, clampedY2 := clampWindowOrigin(int32(targetX), int32(targetY), winW2, winH2, workAfter)
				if clampedX2 != rcAfter.Left || clampedY2 != rcAfter.Top {
					procSetWindowPos.Call(
						hwnd,
						0,
						uintptr(clampedX2),
						uintptr(clampedY2),
						0,
						0,
						swpNoSize|swpNoZOrder|swpNoActivate,
					)
				}
			}
		}
	}
}

func getMonitorWorkRectAtPoint(x, y int32) (winRect, bool) {
	// Windows x64 ABI 中 8 字节 POINT 结构按值打包进单个寄存器（低 32 位 X，高 32 位 Y）。
	ptPacked := uintptr(uint64(uint32(x)) | (uint64(uint32(y)) << 32))
	monitor, _, _ := procMonitorFromPoint.Call(ptPacked, monitorDefaultToNearest)
	if monitor == 0 {
		return winRect{}, false
	}
	var info monitorInfo
	info.CbSize = uint32(unsafe.Sizeof(info))
	ok, _, _ := procGetMonitorInfoW.Call(monitor, uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return winRect{}, false
	}
	return info.RcWork, true
}

// clampWindowOrigin 将窗口左上角坐标夹紧到显示器工作区范围，保证完整显示在目标屏幕上。
func clampWindowOrigin(x, y, winW, winH int32, workRc winRect) (int32, int32) {
	maxX := workRc.Right - winW
	if maxX < workRc.Left {
		maxX = workRc.Left
	}
	maxY := workRc.Bottom - winH
	if maxY < workRc.Top {
		maxY = workRc.Top
	}
	if x < workRc.Left {
		x = workRc.Left
	} else if x > maxX {
		x = maxX
	}
	if y < workRc.Top {
		y = workRc.Top
	} else if y > maxY {
		y = maxY
	}
	return x, y
}
