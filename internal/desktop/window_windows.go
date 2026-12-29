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
	swpNoZOrder              = 0x0004
	swpNoActivate            = 0x0010
	swpFrameChanged          = 0x0020
	dwmwaExtendedFrameBounds = 9

	maxWindowClassBuf   = 256
	maxDWMInsetPixels   = 32
	shellExecSuccessMin = 32
	seErrAccessDenied   = 5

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
	procShowWindow                 = modUser32.NewProc("ShowWindow")
	procSetWindowPos               = modUser32.NewProc("SetWindowPos")
	procMonitorFromWindow          = modUser32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW            = modUser32.NewProc("GetMonitorInfoW")
	procGetCursorPos               = modUser32.NewProc("GetCursorPos")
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
	enumWindowState    struct {
		targetPID  uint32
		exactMatch uintptr
		fallback   uintptr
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
	enumWindowOnce.Do(func() {
		enumWindowCallback = syscall.NewCallback(enumWindowsProc)
	})

	enumWindowMu.Lock()
	defer enumWindowMu.Unlock()

	enumWindowState.targetPID = targetPID
	enumWindowState.exactMatch = 0
	enumWindowState.fallback = 0

	procEnumWindows.Call(enumWindowCallback, 0)
	if enumWindowState.exactMatch != 0 {
		return enumWindowState.exactMatch
	}
	return enumWindowState.fallback
}

func enumWindowsProc(hwnd uintptr, _ uintptr) uintptr {
	visible, _, _ := procIsWindowVisible.Call(hwnd)
	if visible == 0 {
		return 1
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

	if enumWindowState.fallback == 0 {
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

// launchInstallerElevated 通过 ShellExecuteW runas 提权运行更新安装程序；用户取消 UAC 时返回 (false, nil)。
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

	ret, _, callErr := procShellExecuteW.Call(
		0,
		uintptr(unsafe.Pointer(verbPtr)),
		uintptr(unsafe.Pointer(filePtr)),
		uintptr(unsafe.Pointer(paramsPtr)),
		uintptr(unsafe.Pointer(dirPtr)),
		swShowNormal,
	)
	return interpretShellExecuteResult(ret, callErr)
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
