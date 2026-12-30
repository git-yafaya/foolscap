// 本文件实现无边框圆角 Win32 窗口、DWM 阴影与圆角、Per-Monitor DPI v2 适配、键鼠交互与后台任务线程安全调度。
package setupui

import (
	"fmt"
	"math"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	modUser32   = windows.NewLazySystemDLL("user32.dll")
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")
	modDwmapi   = windows.NewLazySystemDLL("dwmapi.dll")

	procGetModuleHandleW            = modKernel32.NewProc("GetModuleHandleW")
	procRtlMoveMemory               = modKernel32.NewProc("RtlMoveMemory")
	procLstrlenW                    = modKernel32.NewProc("lstrlenW")
	procGlobalAlloc                 = modKernel32.NewProc("GlobalAlloc")
	procGlobalLock                  = modKernel32.NewProc("GlobalLock")
	procGlobalUnlock                = modKernel32.NewProc("GlobalUnlock")
	procGlobalFree                  = modKernel32.NewProc("GlobalFree")
	procRegisterClassExW            = modUser32.NewProc("RegisterClassExW")
	procCreateWindowExW             = modUser32.NewProc("CreateWindowExW")
	procDestroyWindow               = modUser32.NewProc("DestroyWindow")
	procShowWindow                  = modUser32.NewProc("ShowWindow")
	procUpdateWindow                = modUser32.NewProc("UpdateWindow")
	procGetMessageW                 = modUser32.NewProc("GetMessageW")
	procTranslateMessage            = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW            = modUser32.NewProc("DispatchMessageW")
	procPostQuitMessage             = modUser32.NewProc("PostQuitMessage")
	procPostMessageW                = modUser32.NewProc("PostMessageW")
	procDefWindowProcW              = modUser32.NewProc("DefWindowProcW")
	procBeginPaint                  = modUser32.NewProc("BeginPaint")
	procEndPaint                    = modUser32.NewProc("EndPaint")
	procInvalidateRect              = modUser32.NewProc("InvalidateRect")
	procGetClientRect               = modUser32.NewProc("GetClientRect")
	procScreenToClient              = modUser32.NewProc("ScreenToClient")
	procSetWindowPos                = modUser32.NewProc("SetWindowPos")
	procSetCapture                  = modUser32.NewProc("SetCapture")
	procReleaseCapture              = modUser32.NewProc("ReleaseCapture")
	procTrackMouseEvent             = modUser32.NewProc("TrackMouseEvent")
	procLoadCursorW                 = modUser32.NewProc("LoadCursorW")
	procLoadIconW                   = modUser32.NewProc("LoadIconW")
	procSetCursor                   = modUser32.NewProc("SetCursor")
	procGetKeyState                 = modUser32.NewProc("GetKeyState")
	procSetTimer                    = modUser32.NewProc("SetTimer")
	procKillTimer                   = modUser32.NewProc("KillTimer")
	procSystemParametersInfoW       = modUser32.NewProc("SystemParametersInfoW")
	procGetCursorPos                = modUser32.NewProc("GetCursorPos")
	procMonitorFromRect             = modUser32.NewProc("MonitorFromRect")
	procGetMonitorInfoW             = modUser32.NewProc("GetMonitorInfoW")
	procOpenClipboard               = modUser32.NewProc("OpenClipboard")
	procCloseClipboard              = modUser32.NewProc("CloseClipboard")
	procEmptyClipboard              = modUser32.NewProc("EmptyClipboard")
	procSetClipboardData            = modUser32.NewProc("SetClipboardData")
	procGetDC                       = modUser32.NewProc("GetDC")
	procReleaseDC                   = modUser32.NewProc("ReleaseDC")
	procGetDpiForWindow             = modUser32.NewProc("GetDpiForWindow")
	procGetDpiForSystem             = modUser32.NewProc("GetDpiForSystem")
	procSetProcessDpiAwarenessCtx   = modUser32.NewProc("SetProcessDpiAwarenessContext")
	procDwmSetWindowAttribute       = modDwmapi.NewProc("DwmSetWindowAttribute")
	procDwmExtendFrameIntoClientAre = modDwmapi.NewProc("DwmExtendFrameIntoClientArea")
)

const (
	windowClassName = "FoolscapSetupCardWindow"

	wsPopup       = 0x80000000
	wsMinimizeBox = 0x00020000
	wsSysMenu     = 0x00080000
	wsVisible     = 0x10000000
	wsExAppWindow = 0x00040000

	swShow     = 5
	swMinimize = 6

	wmDestroy        = 0x0002
	wmSize           = 0x0005
	wmActivate       = 0x0006
	wmPaint          = 0x000F
	wmClose          = 0x0010
	wmEraseBkgnd     = 0x0014
	wmSettingChange  = 0x001A
	wmActivateApp    = 0x001C
	wmSetCursor      = 0x0020
	wmNCHitTest      = 0x0084
	wmKeyDown        = 0x0100
	wmTimer          = 0x0113
	wmMouseMove      = 0x0200
	wmLButtonDown    = 0x0201
	wmLButtonUp      = 0x0202
	wmCaptureChanged = 0x0215
	wmMouseLeave     = 0x02A3
	wmDPIChanged     = 0x02E0
	wmApp            = 0x8000
	wmAppProgress    = wmApp + 1
	wmAppDone        = wmApp + 2

	htClient  = 1
	htCaption = 2

	idcArrow = 32512
	idcHand  = 32649

	vkTab     = 0x09
	vkReturn  = 0x0D
	vkShift   = 0x10
	vkControl = 0x11
	vkEscape  = 0x1B
	vkSpace   = 0x20
	vkC       = 0x43

	tmeLeave                  = 0x00000002
	swpNoMove                 = 0x0002
	swpNoZOrder               = 0x0004
	swpNoActivate             = 0x0010
	spiGetWorkArea            = 0x0030
	spiGetClientAreaAnimation = 0x1042
	monitorDefaultToNearest   = 0x00000002
	gmemMoveable              = 0x0002
	cfUnicodeText             = 13

	dwmwaUseImmersiveDarkModeLegacy = 19
	dwmwaUseImmersiveDarkMode       = 20
	dwmwaWindowCornerPreference     = 33
	dwmwaBorderColor                = 34
	dwmwcpRound                     = 2

	timerAnimID      = 1
	timerAnimMs      = 16
	timerAppPollID   = 2
	timerAppPollMs   = 800
	timerCopiedID    = 3
	timerCopiedMs    = 1500

	// Per-Monitor DPI v2 上下文句柄值 (DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4)。
	dpiAwarenessContextPerMonitorV2 = ^uintptr(3)
)

type wndClassExW struct {
	Size       uint32
	Style      uint32
	WndProc    uintptr
	ClsExtra   int32
	WndExtra   int32
	Instance   uintptr
	Icon       uintptr
	Cursor     uintptr
	Background uintptr
	MenuName   *uint16
	ClassName  *uint16
	IconSm     uintptr
}

type winRect struct {
	Left, Top, Right, Bottom int32
}

type winPoint struct {
	X, Y int32
}

type winMsg struct {
	Hwnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      winPoint
}

type paintStruct struct {
	HDC         uintptr
	Erase       int32
	Paint       winRect
	Restore     int32
	IncUpdate   int32
	RGBReserved [32]byte
}

type trackMouseEventStruct struct {
	Size      uint32
	Flags     uint32
	HwndTrack uintptr
	HoverTime uint32
}

type dwmMargins struct {
	Left, Right, Top, Bottom int32
}

type monitorInfo struct {
	Size    uint32
	Monitor winRect
	Work    winRect
	Flags   uint32
}

var (
	wndClassOnce sync.Once
	wndClassErr  error
	wndProcCB    uintptr

	activeWindowsMu sync.RWMutex
	activeWindows   = make(map[uintptr]*setupWindow)
)

// setupWindow 持有单个向导窗口的 Win32 句柄、离屏画布、界面状态与跨线程同步数据。
type setupWindow struct {
	hwnd            uintptr
	dpi             int
	st              *uiState
	canvas          *offscreenCanvas
	trackingMouse   bool
	reduceMotion    bool
	animTimerOn     bool
	appPollTimerOn  bool
	copiedTimerOn   bool
	cursorArrow     uintptr
	cursorHand      uintptr
	launchOnClose   bool
	exitCode        int
	isCtrlPressedFn func() bool
	copyClipboardFn func(hwnd uintptr, text string) error
	warnCacheText   string
	warnCacheMaxW   float32
	warnCacheDPI    int
	warnCacheH      float32

	// 后台安装/卸载协程与主消息循环线程之间通过互斥锁交换最新进度和完成错误。
	execMu      sync.Mutex
	pendingProg float64
	pendingMsg  string
	execErr     error
	execDone    bool
}

// Run 启动并运行稿纸原生安装或卸载卡片窗口，返回进程退出码。
func Run(cfg Config) int {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	enablePerMonitorDPIv2()

	if err := acquireGdiplus(); err != nil {
		return 1
	}
	defer releaseGdiplus()

	comCleanup, comErr := initCOMSTA()
	if comErr == nil {
		defer comCleanup()
	}

	hInst, _, _ := procGetModuleHandleW.Call(0)
	if err := registerSetupWindowClass(hInst); err != nil {
		return 1
	}

	w := &setupWindow{
		dpi:          querySystemDPI(),
		st:           newUIState(cfg),
		reduceMotion: isReducedMotionEnabled(),
	}
	w.st.warningMeasureFn = w.measureWarningText
	w.cursorArrow, _, _ = procLoadCursorW.Call(0, idcArrow)
	w.cursorHand, _, _ = procLoadCursorW.Call(0, idcHand)

	initLayout := computeLayout(w.st)
	physW := int32(scaleSize(logicalWidth, w.dpi))
	physH := int32(scaleSize(int(math.Ceil(float64(initLayout.windowHeight))), w.dpi))
	posX, posY := centerOnWorkArea(physW, physH)

	title := "稿纸安装程序"
	if cfg.Mode == ModeUninstall {
		title = "卸载稿纸"
	}
	classPtr := windows.StringToUTF16Ptr(windowClassName)
	titlePtr := windows.StringToUTF16Ptr(title)

	hwnd, _, _ := procCreateWindowExW.Call(
		wsExAppWindow,
		uintptr(unsafe.Pointer(classPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		wsPopup|wsMinimizeBox|wsSysMenu|wsVisible,
		uintptr(posX),
		uintptr(posY),
		uintptr(physW),
		uintptr(physH),
		0,
		0,
		hInst,
		0,
	)
	if hwnd == 0 {
		return 1
	}
	w.hwnd = hwnd

	activeWindowsMu.Lock()
	activeWindows[hwnd] = w
	activeWindowsMu.Unlock()
	defer func() {
		activeWindowsMu.Lock()
		delete(activeWindows, hwnd)
		activeWindowsMu.Unlock()
	}()

	// 按窗口所在显示器的真实 DPI 调整尺寸并应用 Win11 圆角与阴影。
	if winDPI := queryWindowDPI(hwnd); winDPI > 0 && winDPI != w.dpi {
		w.dpi = winDPI
		l := computeLayout(w.st)
		newW := int32(scaleSize(logicalWidth, w.dpi))
		newH := int32(scaleSize(int(math.Ceil(float64(l.windowHeight))), w.dpi))
		nx, ny := centerOnWorkArea(newW, newH)
		procSetWindowPos.Call(hwnd, 0, uintptr(nx), uintptr(ny), uintptr(newW), uintptr(newH), swpNoZOrder|swpNoActivate)
	}
	w.applyDWMFrame()
	if w.st.isRunningWarning {
		w.startAppPollTimer()
	}

	procShowWindow.Call(hwnd, swShow)
	procUpdateWindow.Call(hwnd)

	var msg winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}

	if w.launchOnClose && cfg.OnLaunchApp != nil {
		cfg.OnLaunchApp(w.st.opts.InstallDir)
	}
	if !w.st.completed && w.st.hadExecError {
		return 1
	}
	return w.exitCode
}

// registerSetupWindowClass 进程级注册一次窗口类并绑定全局回调函数，避免泄漏 syscall 回调槽位。
func registerSetupWindowClass(hInst uintptr) error {
	wndClassOnce.Do(func() {
		wndProcCB = syscall.NewCallback(setupWndProc)
		arrowCursor, _, _ := procLoadCursorW.Call(0, idcArrow)
		// 尝试加载 EXE 内嵌的资源 ID 1 图标供任务栏显示。
		appIcon, _, _ := procLoadIconW.Call(hInst, 1)

		wc := wndClassExW{
			Size:      uint32(unsafe.Sizeof(wndClassExW{})),
			WndProc:   wndProcCB,
			Instance:  hInst,
			Icon:      appIcon,
			IconSm:    appIcon,
			Cursor:    arrowCursor,
			ClassName: windows.StringToUTF16Ptr(windowClassName),
		}
		atom, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			wndClassErr = err
		}
	})
	return wndClassErr
}

// lookupWindow 按 HWND 查找关联的 setupWindow 控制器。
func lookupWindow(hwnd uintptr) *setupWindow {
	activeWindowsMu.RLock()
	w := activeWindows[hwnd]
	activeWindowsMu.RUnlock()
	return w
}

// setupWndProc 是窗口类的 Win32 消息入口，将消息分发给对应的 setupWindow 实例。
func setupWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	w := lookupWindow(hwnd)
	if w == nil {
		r, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
		return r
	}
	return w.handleMessage(msg, wParam, lParam)
}

// handleMessage 处理单个窗口的所有绘制、DPI、键鼠与异步进度消息。
func (w *setupWindow) handleMessage(msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case wmEraseBkgnd:
		// 整帧离屏 BitBlt 覆盖，禁止系统默认擦背景以彻底消除闪烁。
		return 1

	case wmPaint:
		w.onPaint()
		return 0

	case wmSize:
		w.invalidate()
		return 0

	case wmDPIChanged:
		newDPI := int(wParam & 0xFFFF)
		if newDPI > 0 && lParam != 0 {
			w.dpi = newDPI
			l := computeLayout(w.st)
			newW := int32(scaleSize(logicalWidth, w.dpi))
			newH := int32(scaleSize(int(math.Ceil(float64(l.windowHeight))), w.dpi))
			var suggested winRect
			procRtlMoveMemory.Call(
				uintptr(unsafe.Pointer(&suggested)),
				lParam,
				unsafe.Sizeof(suggested),
			)
			procSetWindowPos.Call(
				w.hwnd,
				0,
				uintptr(suggested.Left),
				uintptr(suggested.Top),
				uintptr(newW),
				uintptr(newH),
				swpNoZOrder|swpNoActivate,
			)
			w.invalidate()
		}
		return 0

	case wmActivate:
		if (wParam & 0xFFFF) != 0 {
			w.refreshRunningWarning()
		}

	case wmActivateApp:
		if wParam != 0 {
			w.refreshRunningWarning()
		}

	case wmSettingChange:
		w.onSettingChange(lParam)

	case wmNCHitTest:
		sx := int32(int16(lParam & 0xFFFF))
		sy := int32(int16((lParam >> 16) & 0xFFFF))
		pt := winPoint{X: sx, Y: sy}
		procScreenToClient.Call(w.hwnd, uintptr(unsafe.Pointer(&pt)))
		lx, ly := w.toLogical(pt.X, pt.Y)
		l := computeLayout(w.st)
		if isDragRegion(l, lx, ly) {
			return htCaption
		}
		return htClient

	case wmSetCursor:
		if uint16(lParam&0xFFFF) == htClient {
			if w.st.hoverID != ctrlNone {
				procSetCursor.Call(w.cursorHand)
			} else {
				procSetCursor.Call(w.cursorArrow)
			}
			return 1
		}

	case wmMouseMove:
		if !w.trackingMouse {
			tme := trackMouseEventStruct{
				Size:      uint32(unsafe.Sizeof(trackMouseEventStruct{})),
				Flags:     tmeLeave,
				HwndTrack: w.hwnd,
			}
			procTrackMouseEvent.Call(uintptr(unsafe.Pointer(&tme)))
			w.trackingMouse = true
		}
		lx, ly := w.lParamToLogical(lParam)
		hit := hitTestControl(w.st, computeLayout(w.st), lx, ly)
		if hit != w.st.hoverID {
			w.st.hoverID = hit
			w.invalidate()
		}
		return 0

	case wmMouseLeave:
		w.trackingMouse = false
		if w.st.hoverID != ctrlNone {
			w.st.hoverID = ctrlNone
			w.invalidate()
		}
		return 0

	case wmLButtonDown:
		lx, ly := w.lParamToLogical(lParam)
		l := computeLayout(w.st)
		hit := hitTestControl(w.st, l, lx, ly)
		w.st.showFocusRing = false
		prevPathFocused := w.st.pathBoxFocused
		w.st.pathBoxFocused = (w.st.phase == phaseReady) && l.dirBox.contains(lx, ly)
		if w.st.pathBoxFocused {
			w.st.focusID = ctrlNone
		} else if prevPathFocused {
			w.st.pathCopied = false
			w.stopCopiedTimer()
		}
		if hit != ctrlNone {
			w.st.pressID = hit
			procSetCapture.Call(w.hwnd)
		}
		w.invalidate()
		return 0

	case wmLButtonUp:
		pressed := w.st.pressID
		if pressed != ctrlNone {
			w.st.pressID = ctrlNone
			procReleaseCapture.Call()
			lx, ly := w.lParamToLogical(lParam)
			hit := hitTestControl(w.st, computeLayout(w.st), lx, ly)
			w.invalidate()
			if hit == pressed {
				w.activateControl(pressed)
			}
		}
		return 0

	case wmCaptureChanged:
		if w.st.pressID != ctrlNone {
			w.st.pressID = ctrlNone
			w.invalidate()
		}
		return 0

	case wmKeyDown:
		w.onKeyDown(uint32(wParam))
		return 0

	case wmTimer:
		switch wParam {
		case timerAnimID:
			w.onAnimTick()
		case timerAppPollID:
			w.refreshRunningWarning()
		case timerCopiedID:
			w.stopCopiedTimer()
			if w.st.pathCopied {
				w.st.pathCopied = false
				w.invalidate()
			}
		}
		return 0

	case wmAppProgress:
		w.onAsyncProgress()
		return 0

	case wmAppDone:
		w.onAsyncDone()
		return 0

	case wmClose:
		// 正在写入或清理程序文件时拦截关闭请求（含 Alt+F4）。
		if w.st.phase == phaseProgress {
			return 0
		}
		procDestroyWindow.Call(w.hwnd)
		return 0

	case wmDestroy:
		w.stopAnimTimer()
		w.stopAppPollTimer()
		w.stopCopiedTimer()
		if w.st != nil {
			w.st.warningMeasureFn = nil
		}
		if w.canvas != nil {
			w.canvas.close()
			w.canvas = nil
		}
		procPostQuitMessage.Call(0)
		return 0
	}

	r, _, _ := procDefWindowProcW.Call(w.hwnd, uintptr(msg), wParam, lParam)
	return r
}

// applyDWMFrame 配置 Win11 原生圆角、深浅色沉浸式标题属性、主题边框与 Win10/11 通用窗口阴影。
func (w *setupWindow) applyDWMFrame() {
	if w.hwnd == 0 {
		return
	}
	pal := activePalette(w.st)

	var darkFlag uint32
	if w.st.darkMode {
		darkFlag = 1
	}
	hrDark, _, _ := procDwmSetWindowAttribute.Call(
		w.hwnd,
		dwmwaUseImmersiveDarkMode,
		uintptr(unsafe.Pointer(&darkFlag)),
		4,
	)
	if int32(hrDark) < 0 {
		procDwmSetWindowAttribute.Call(
			w.hwnd,
			dwmwaUseImmersiveDarkModeLegacy,
			uintptr(unsafe.Pointer(&darkFlag)),
			4,
		)
	}

	corner := uint32(dwmwcpRound)
	procDwmSetWindowAttribute.Call(
		w.hwnd,
		dwmwaWindowCornerPreference,
		uintptr(unsafe.Pointer(&corner)),
		4,
	)

	// COLORREF 字节序为 0x00BBGGRR，与当前主题边框色一致。
	borderColor := colorRef(pal.borderR, pal.borderG, pal.borderB)
	hrBorder, _, _ := procDwmSetWindowAttribute.Call(
		w.hwnd,
		dwmwaBorderColor,
		uintptr(unsafe.Pointer(&borderColor)),
		4,
	)
	// Win10 不支持 DWMWA_BORDER_COLOR，回退为画布内绘 1px 细边框。
	if int32(hrBorder) < 0 {
		w.st.drawOuterBorder = true
	}

	margins := dwmMargins{Left: 1, Right: 1, Top: 1, Bottom: 1}
	procDwmExtendFrameIntoClientAre.Call(w.hwnd, uintptr(unsafe.Pointer(&margins)))
}

// onPaint 确保离屏画布与当前客户区物理像素匹配，绘制后一次性 BitBlt 到窗口。
func (w *setupWindow) onPaint() {
	var ps paintStruct
	hdc, _, _ := procBeginPaint.Call(w.hwnd, uintptr(unsafe.Pointer(&ps)))
	if hdc == 0 {
		return
	}
	defer procEndPaint.Call(w.hwnd, uintptr(unsafe.Pointer(&ps)))

	var rc winRect
	procGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&rc)))
	cw := int(rc.Right - rc.Left)
	ch := int(rc.Bottom - rc.Top)
	if cw <= 0 || ch <= 0 {
		return
	}

	if w.canvas == nil || w.canvas.width != cw || w.canvas.height != ch || w.canvas.dpi != w.dpi {
		if w.canvas != nil {
			w.canvas.close()
			w.canvas = nil
		}
		canvas, err := newOffscreenCanvas(cw, ch, w.dpi)
		if err != nil {
			return
		}
		w.canvas = canvas
	}

	renderUI(w.canvas, w.st)
	w.canvas.blitTo(hdc)
}

// invalidate 请求窗口重绘。
func (w *setupWindow) invalidate() {
	if w.hwnd != 0 {
		procInvalidateRect.Call(w.hwnd, 0, 0)
	}
}

// toLogical 将物理客户区坐标转换为 96 DPI 逻辑坐标。
func (w *setupWindow) toLogical(px, py int32) (float32, float32) {
	scale := float32(w.dpi) / float32(baseDPI)
	if scale <= 0 {
		scale = 1
	}
	return float32(px) / scale, float32(py) / scale
}

// lParamToLogical 从鼠标消息的 lParam 解析逻辑坐标。
func (w *setupWindow) lParamToLogical(lParam uintptr) (float32, float32) {
	px := int32(int16(lParam & 0xFFFF))
	py := int32(int16((lParam >> 16) & 0xFFFF))
	return w.toLogical(px, py)
}

// onKeyDown 处理 Tab、Shift+Tab、Space、Enter、Esc 与路径框 Ctrl+C 复制操作。
func (w *setupWindow) onKeyDown(vk uint32) {
	switch vk {
	case vkTab:
		if w.st.pathBoxFocused {
			w.st.pathBoxFocused = false
			w.st.pathCopied = false
			w.stopCopiedTimer()
		}
		shiftDown := isKeyPressed(vkShift)
		delta := 1
		if shiftDown {
			delta = -1
		}
		if stepFocus(w.st, delta) {
			w.invalidate()
		}

	case vkC:
		if w.st.phase == phaseReady && w.st.pathBoxFocused && w.isCtrlPressed() {
			w.copyPathToClipboard()
		}

	case vkSpace:
		if w.st.focusID != ctrlNone {
			w.activateControl(w.st.focusID)
		}

	case vkReturn:
		switch w.st.phase {
		case phaseReady:
			if w.st.focusID == ctrlBrowse || w.st.focusID == ctrlCancel || w.st.focusID == ctrlPrimary {
				w.activateControl(w.st.focusID)
			} else {
				w.activateControl(ctrlPrimary)
			}
		case phaseDone:
			if w.st.focusID == ctrlDoneDefaultSettings || w.st.focusID == ctrlDoneSecondary {
				w.activateControl(w.st.focusID)
			} else {
				w.activateControl(ctrlDonePrimary)
			}
		}

	case vkEscape:
		if w.st.phase != phaseProgress {
			procDestroyWindow.Call(w.hwnd)
		}
	}
}

// activateControl 执行按钮点击或复选框切换对应的业务逻辑。
func (w *setupWindow) activateControl(id controlID) {
	switch id {
	case ctrlMinimize:
		procShowWindow.Call(w.hwnd, swMinimize)

	case ctrlClose, ctrlCancel, ctrlDoneSecondary:
		if w.st.phase != phaseProgress {
			procDestroyWindow.Call(w.hwnd)
		}

	case ctrlBrowse:
		if w.st.phase != phaseReady || w.st.cfg.Mode != ModeInstall {
			return
		}
		w.st.pathBoxFocused = true
		w.st.pathCopied = false
		w.stopCopiedTimer()
		w.invalidate()
		picked, ok, err := pickFolder(w.hwnd, w.st.opts.InstallDir)
		w.st.pathBoxFocused = false
		if err != nil {
			w.st.isRunningWarning = false
			w.stopAppPollTimer()
			w.st.warningText = err.Error()
		} else if ok && strings.TrimSpace(picked) != "" {
			if w.st.cfg.NormalizePickedDir != nil {
				picked = w.st.cfg.NormalizePickedDir(picked)
			}
			w.st.opts.InstallDir = strings.TrimSpace(picked)
			w.refreshDirSpace()
		}
		w.syncWindowHeight()
		w.invalidate()

	case ctrlCheckDesktop:
		w.st.opts.DesktopShortcut = !w.st.opts.DesktopShortcut
		w.invalidate()

	case ctrlCheckOpenWith:
		w.st.opts.RegisterOpenWith = !w.st.opts.RegisterOpenWith
		w.invalidate()

	case ctrlCheckDefaultApp:
		w.st.opts.SetDefaultApp = !w.st.opts.SetDefaultApp
		w.invalidate()

	case ctrlCheckPurge:
		w.st.opts.PurgeUserData = !w.st.opts.PurgeUserData
		w.invalidate()

	case ctrlPrimary:
		w.beginExecute()

	case ctrlDoneDefaultSettings:
		if w.st.cfg.OnOpenDefaultSettings != nil {
			w.st.cfg.OnOpenDefaultSettings()
		}

	case ctrlDonePrimary:
		if w.st.cfg.Mode == ModeInstall {
			w.launchOnClose = true
		}
		procDestroyWindow.Call(w.hwnd)
	}
}

// beginExecute 在点击主按钮时复核运行中实例与目标磁盘空间，通过后切换到进度页并启动后台任务。
func (w *setupWindow) beginExecute() {
	if w.st.phase != phaseReady {
		return
	}
	if w.st.cfg.CheckAppRunning != nil && w.st.cfg.CheckAppRunning() {
		w.st.isRunningWarning = true
		w.st.warningText = runningWarningText(w.st.cfg.Mode)
		w.startAppPollTimer()
		w.syncWindowHeight()
		w.invalidate()
		return
	}

	w.st.isRunningWarning = false
	w.stopAppPollTimer()

	if w.st.cfg.Mode == ModeInstall && w.st.cfg.QueryDirSpace != nil {
		w.st.spaceInfo = w.st.cfg.QueryDirSpace(w.st.opts.InstallDir)
		if w.st.spaceInfo.Warning != "" {
			w.st.warningText = w.st.spaceInfo.Warning
			w.syncWindowHeight()
			w.invalidate()
			return
		}
	}

	w.st.phase = phaseProgress
	w.st.warningText = ""
	w.st.statusText = defaultProgressText(w.st.cfg)
	w.st.targetProgress = minProgressShown
	w.st.displayProgress = 0
	if w.reduceMotion {
		w.st.displayProgress = minProgressShown
	}
	w.st.hoverID = ctrlNone
	w.st.pressID = ctrlNone
	w.st.focusID = ctrlNone
	w.st.showFocusRing = false
	w.st.pathBoxFocused = false
	w.st.pathCopied = false
	w.stopCopiedTimer()
	w.syncWindowHeight()

	w.execMu.Lock()
	w.pendingProg = minProgressShown
	w.pendingMsg = w.st.statusText
	w.execErr = nil
	w.execDone = false
	w.execMu.Unlock()

	if !w.reduceMotion {
		w.startAnimTimer()
	}
	w.invalidate()

	opts := w.st.opts
	onExecute := w.st.cfg.OnExecute
	hwnd := w.hwnd

	go func() {
		var err error
		if onExecute != nil {
			err = onExecute(opts, func(progress float64, status string) {
				if progress < 0 {
					progress = 0
				}
				if progress > 1 {
					progress = 1
				}
				w.execMu.Lock()
				w.pendingProg = progress
				if strings.TrimSpace(status) != "" {
					w.pendingMsg = status
				}
				w.execMu.Unlock()
				procPostMessageW.Call(hwnd, wmAppProgress, 0, 0)
			})
		}
		w.execMu.Lock()
		w.execErr = err
		w.execDone = true
		w.execMu.Unlock()
		procPostMessageW.Call(hwnd, wmAppDone, 0, 0)
	}()
}

// onAsyncProgress 在主线程消费后台协程推送的最新进度与状态文案。
func (w *setupWindow) onAsyncProgress() {
	if w.st.phase != phaseProgress {
		return
	}
	w.execMu.Lock()
	prog := w.pendingProg
	msg := w.pendingMsg
	w.execMu.Unlock()

	if prog > w.st.targetProgress {
		w.st.targetProgress = prog
	}
	if msg != "" {
		w.st.statusText = msg
	}
	if w.reduceMotion {
		w.st.displayProgress = w.st.targetProgress
	}
	w.invalidate()
}

// onAsyncDone 在主线程处理后台安装或卸载结束结果，失败时回退确认页展示错误条。
func (w *setupWindow) onAsyncDone() {
	w.stopAnimTimer()

	w.execMu.Lock()
	err := w.execErr
	w.execMu.Unlock()

	if err != nil {
		w.st.phase = phaseReady
		w.st.warningText = err.Error()
		w.st.hadExecError = true
		if w.st.cfg.CheckAppRunning != nil && w.st.cfg.CheckAppRunning() {
			w.st.isRunningWarning = true
			w.startAppPollTimer()
		} else {
			w.st.isRunningWarning = false
			w.stopAppPollTimer()
		}
		w.syncWindowHeight()
		w.invalidate()
		return
	}

	w.st.phase = phaseDone
	w.st.warningText = ""
	w.st.isRunningWarning = false
	w.stopAppPollTimer()
	w.st.displayProgress = 1
	w.st.targetProgress = 1
	w.st.completed = true
	w.st.hadExecError = false
	w.st.forceDefaultPrompt = false
	w.st.defaultPromptChecked = false
	w.st.defaultPromptNeeded = false
	w.st.doneDetailResolved = false
	w.st.doneDetailOverride = ""
	_ = shouldShowDefaultPrompt(w.st)
	_ = resolveDoneDetail(w.st)
	w.st.focusID = ctrlDonePrimary
	w.syncWindowHeight()
	w.invalidate()
}

// measureWarningText 使用当前离屏画布或按需临时微画布测量折行警示文案的逻辑高度，并按文案、宽度与 DPI 缓存结果。
func (w *setupWindow) measureWarningText(text string, maxW float32) float32 {
	if text == "" || maxW <= 0 {
		return 0
	}
	dpi := w.dpi
	if dpi <= 0 {
		dpi = baseDPI
	}
	if text == w.warnCacheText && maxW == w.warnCacheMaxW && dpi == w.warnCacheDPI {
		return w.warnCacheH
	}
	var h float32
	if w.canvas != nil && w.canvas.dpi == dpi {
		h = w.canvas.measureWrappedTextHeight(text, maxW, warningFontSize, fwRegular)
	} else {
		scratch, err := newOffscreenCanvas(16, 16, dpi)
		if err != nil {
			return 0
		}
		h = scratch.measureWrappedTextHeight(text, maxW, warningFontSize, fwRegular)
		scratch.close()
	}
	w.warnCacheText = text
	w.warnCacheMaxW = maxW
	w.warnCacheDPI = dpi
	w.warnCacheH = h
	return h
}

// syncWindowHeight 在动态警示条导致逻辑高度变化时同步调整窗口客户区物理高度，避免裁切或遮挡按钮。
func (w *setupWindow) syncWindowHeight() {
	if w.hwnd == 0 || w.st == nil {
		return
	}
	l := computeLayout(w.st)
	wantW := int32(scaleSize(logicalWidth, w.dpi))
	wantH := int32(scaleSize(int(math.Ceil(float64(l.windowHeight))), w.dpi))
	var rc winRect
	procGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&rc)))
	if rc.Right-rc.Left == wantW && rc.Bottom-rc.Top == wantH {
		return
	}
	procSetWindowPos.Call(
		w.hwnd,
		0,
		0,
		0,
		uintptr(wantW),
		uintptr(wantH),
		swpNoMove|swpNoZOrder|swpNoActivate,
	)
}

// refreshDirSpace 重新查询当前目标目录的磁盘空间并同步内联警告（运行中警示优先级高于空间警示）。
func (w *setupWindow) refreshDirSpace() {
	if w.st.cfg.Mode == ModeInstall && w.st.cfg.QueryDirSpace != nil {
		w.st.spaceInfo = w.st.cfg.QueryDirSpace(w.st.opts.InstallDir)
	}
	if w.st.isRunningWarning {
		w.refreshRunningWarning()
		return
	}
	if w.st.spaceInfo.Warning != "" {
		w.st.warningText = w.st.spaceInfo.Warning
	} else {
		w.st.warningText = ""
		w.st.hadExecError = false
	}
}

// refreshRunningWarning 在运行中警示条激活时复检主程序状态，退出后自动清除警示并停用轮询定时器。
func (w *setupWindow) refreshRunningWarning() {
	if w.st == nil || w.st.phase != phaseReady || !w.st.isRunningWarning {
		w.stopAppPollTimer()
		return
	}
	if w.st.cfg.CheckAppRunning != nil && w.st.cfg.CheckAppRunning() {
		return
	}
	w.st.isRunningWarning = false
	w.stopAppPollTimer()
	if w.st.cfg.Mode == ModeInstall && w.st.spaceInfo.Warning != "" {
		w.st.warningText = w.st.spaceInfo.Warning
	} else {
		w.st.warningText = ""
	}
	w.syncWindowHeight()
	w.invalidate()
}

// onSettingChange 响应系统深浅色与动画设置变更，当主题为跟随系统时即时刷新色板与 DWM 边框。
func (w *setupWindow) onSettingChange(lParam uintptr) {
	w.reduceMotion = isReducedMotionEnabled()
	if w.st == nil || w.st.cfg.Theme != ThemeAuto {
		return
	}
	if lParam != 0 {
		section := readLParamUTF16(lParam)
		if section != "" && !strings.EqualFold(section, "ImmersiveColorSet") {
			return
		}
	}
	newDark := resolveDarkMode(ThemeAuto)
	if newDark != w.st.darkMode {
		w.st.darkMode = newDark
		w.applyDWMFrame()
		w.invalidate()
	}
}

// isCtrlPressed 检查 Ctrl 键是否处于按下状态（允许单测注入覆盖）。
func (w *setupWindow) isCtrlPressed() bool {
	if w.isCtrlPressedFn != nil {
		return w.isCtrlPressedFn()
	}
	return isKeyPressed(vkControl)
}

// copyPathToClipboard 将当前安装目录路径写入系统剪贴板并展示短暂的“已复制”视觉反馈。
func (w *setupWindow) copyPathToClipboard() {
	path := strings.TrimSpace(w.st.opts.InstallDir)
	if path == "" {
		return
	}
	copyFn := w.copyClipboardFn
	if copyFn == nil {
		copyFn = copyTextToClipboard
	}
	if err := copyFn(w.hwnd, path); err != nil {
		return
	}
	w.st.pathCopied = true
	w.startCopiedTimer()
	w.invalidate()
}

// startAnimTimer 启动 60fps 定时插值器，使进度条推进平顺。
func (w *setupWindow) startAnimTimer() {
	if w.animTimerOn || w.hwnd == 0 {
		return
	}
	procSetTimer.Call(w.hwnd, timerAnimID, timerAnimMs, 0)
	w.animTimerOn = true
}

// stopAnimTimer 停止进度条插值定时器。
func (w *setupWindow) stopAnimTimer() {
	if !w.animTimerOn || w.hwnd == 0 {
		return
	}
	procKillTimer.Call(w.hwnd, timerAnimID)
	w.animTimerOn = false
}

// startAppPollTimer 在运行冲突警示激活时启动轻量轮询，检测到主程序退出后自动消除警示。
func (w *setupWindow) startAppPollTimer() {
	if w.appPollTimerOn {
		return
	}
	if w.hwnd != 0 {
		procSetTimer.Call(w.hwnd, timerAppPollID, timerAppPollMs, 0)
	}
	w.appPollTimerOn = true
}

// stopAppPollTimer 停止运行冲突轮询定时器。
func (w *setupWindow) stopAppPollTimer() {
	if !w.appPollTimerOn {
		return
	}
	if w.hwnd != 0 {
		procKillTimer.Call(w.hwnd, timerAppPollID)
	}
	w.appPollTimerOn = false
}

// startCopiedTimer 启动“已复制”提示自动恢复计时器。
func (w *setupWindow) startCopiedTimer() {
	if w.hwnd != 0 {
		procSetTimer.Call(w.hwnd, timerCopiedID, timerCopiedMs, 0)
	}
	w.copiedTimerOn = true
}

// stopCopiedTimer 停止“已复制”提示计时器。
func (w *setupWindow) stopCopiedTimer() {
	if !w.copiedTimerOn {
		return
	}
	if w.hwnd != 0 {
		procKillTimer.Call(w.hwnd, timerCopiedID)
	}
	w.copiedTimerOn = false
}

// onAnimTick 将显示进度向目标进度做指数阻尼插值，仅在实际变化时触发重绘。
func (w *setupWindow) onAnimTick() {
	if w.st.phase != phaseProgress {
		w.stopAnimTimer()
		return
	}
	diff := w.st.targetProgress - w.st.displayProgress
	if math.Abs(diff) < 0.002 {
		if w.st.displayProgress != w.st.targetProgress {
			w.st.displayProgress = w.st.targetProgress
			w.invalidate()
		}
		return
	}
	w.st.displayProgress += diff * 0.22
	w.invalidate()
}

// enablePerMonitorDPIv2 在进程启动界面前主动声明 Per-Monitor DPI v2，兼容无清单直接运行场景。
func enablePerMonitorDPIv2() {
	if procSetProcessDpiAwarenessCtx.Find() == nil {
		procSetProcessDpiAwarenessCtx.Call(dpiAwarenessContextPerMonitorV2)
	}
}

// querySystemDPI 查询当前系统主屏 DPI，不可用时回退至 96。
func querySystemDPI() int {
	if procGetDpiForSystem.Find() == nil {
		if d, _, _ := procGetDpiForSystem.Call(); d > 0 {
			return int(d)
		}
	}
	hdc, _, _ := procGetDC.Call(0)
	if hdc != 0 {
		defer procReleaseDC.Call(0, hdc)
		if d, _, _ := procGetDeviceCaps.Call(hdc, logPixelsX); d > 0 {
			return int(d)
		}
	}
	return baseDPI
}

// queryWindowDPI 查询窗口当前所在显示器的精确 DPI。
func queryWindowDPI(hwnd uintptr) int {
	if hwnd != 0 && procGetDpiForWindow.Find() == nil {
		if d, _, _ := procGetDpiForWindow.Call(hwnd); d > 0 {
			return int(d)
		}
	}
	return querySystemDPI()
}

// centerOnWorkArea 优先计算窗口在鼠标指针所在显示器工作区内的居中坐标，失败时回退主显示器工作区。
func centerOnWorkArea(w, h int32) (int32, int32) {
	if wa, ok := queryCursorMonitorWorkArea(); ok {
		return centerRectInWorkArea(w, h, wa)
	}
	var wa winRect
	ok, _, _ := procSystemParametersInfoW.Call(spiGetWorkArea, 0, uintptr(unsafe.Pointer(&wa)), 0)
	if ok == 0 {
		return 120, 120
	}
	return centerRectInWorkArea(w, h, wa)
}

// queryCursorMonitorWorkArea 查询当前鼠标指针所在显示器的可用工作区（不含任务栏）。
func queryCursorMonitorWorkArea() (winRect, bool) {
	var pt winPoint
	if ok, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt))); ok == 0 {
		return winRect{}, false
	}
	// 使用指针传参的 MonitorFromRect 规避结构体按值传参在 32/64 位间的 ABI 差异。
	rc := winRect{Left: pt.X, Top: pt.Y, Right: pt.X + 1, Bottom: pt.Y + 1}
	hMon, _, _ := procMonitorFromRect.Call(uintptr(unsafe.Pointer(&rc)), monitorDefaultToNearest)
	if hMon == 0 {
		return winRect{}, false
	}
	var mi monitorInfo
	mi.Size = uint32(unsafe.Sizeof(mi))
	if ok, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi))); ok == 0 {
		return winRect{}, false
	}
	return mi.Work, true
}

// centerRectInWorkArea 将指定物理尺寸居中放置在给定工作区矩形内，同时兼容负坐标副屏并防止越界。
func centerRectInWorkArea(w, h int32, wa winRect) (int32, int32) {
	x := wa.Left + (wa.Right-wa.Left-w)/2
	y := wa.Top + (wa.Bottom-wa.Top-h)/2
	if x < wa.Left {
		x = wa.Left
	}
	if y < wa.Top {
		y = wa.Top
	}
	return x, y
}

// isSystemDarkMode 读取 Windows 当前应用深浅色模式设置（AppsUseLightTheme == 0 表示深色模式）。
func isSystemDarkMode() bool {
	k, err := registry.OpenKey(
		registry.CURRENT_USER,
		`Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`,
		registry.QUERY_VALUE,
	)
	if err != nil {
		return false
	}
	defer k.Close()
	val, _, err := k.GetIntegerValue("AppsUseLightTheme")
	if err != nil {
		return false
	}
	return val == 0
}

// readLParamUTF16 安全读取 Win32 消息 lParam 指向的有限长度 UTF-16 字符串，避免直接转换 uintptr。
func readLParamUTF16(lParam uintptr) string {
	if lParam == 0 {
		return ""
	}
	n, _, _ := procLstrlenW.Call(lParam)
	if n == 0 || n > 128 {
		return ""
	}
	var buf [128]uint16
	procRtlMoveMemory.Call(
		uintptr(unsafe.Pointer(&buf[0])),
		lParam,
		n*2,
	)
	return windows.UTF16ToString(buf[:n])
}

// copyTextToClipboard 将文本以 CF_UNICODETEXT 格式写入 Windows 剪贴板，任何中间步骤失败均释放全局内存。
func copyTextToClipboard(hwnd uintptr, text string) error {
	u16, err := windows.UTF16FromString(text)
	if err != nil {
		return err
	}
	byteLen := uintptr(len(u16) * 2)
	hMem, _, allocErr := procGlobalAlloc.Call(gmemMoveable, byteLen)
	if hMem == 0 {
		return fmt.Errorf("GlobalAlloc 失败: %w", allocErr)
	}
	ptr, _, lockErr := procGlobalLock.Call(hMem)
	if ptr == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("GlobalLock 失败: %w", lockErr)
	}
	procRtlMoveMemory.Call(ptr, uintptr(unsafe.Pointer(&u16[0])), byteLen)
	procGlobalUnlock.Call(hMem)

	ok, _, openErr := procOpenClipboard.Call(hwnd)
	if ok == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("OpenClipboard 失败: %w", openErr)
	}
	defer procCloseClipboard.Call()

	procEmptyClipboard.Call()
	res, _, setErr := procSetClipboardData.Call(cfUnicodeText, hMem)
	if res == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("SetClipboardData 失败: %w", setErr)
	}
	// SetClipboardData 成功后由系统接管全局内存块，不可再释放 hMem。
	return nil
}

// isReducedMotionEnabled 检查 Windows 是否关闭了系统客户端区域动画效果。
func isReducedMotionEnabled() bool {
	var enabled int32 = 1
	ok, _, _ := procSystemParametersInfoW.Call(spiGetClientAreaAnimation, 0, uintptr(unsafe.Pointer(&enabled)), 0)
	return ok != 0 && enabled == 0
}

// isKeyPressed 检查指定虚拟键当前是否处于按下状态。
func isKeyPressed(vk uint32) bool {
	state, _, _ := procGetKeyState.Call(uintptr(vk))
	return (uint16(state) & 0x8000) != 0
}

// colorRef 将 RGB 转换为 Win32 COLORREF (0x00BBGGRR)。
func colorRef(r, g, b byte) uint32 {
	return uint32(r) | (uint32(g) << 8) | (uint32(b) << 16)
}
