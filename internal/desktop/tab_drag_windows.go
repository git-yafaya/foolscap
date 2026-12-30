//go:build windows

// 本文件实现 Windows 原生分层幽灵标签胶囊、Z 序防穿透命中检测、WM_COPYDATA 跨窗口停靠子类化与物理 DPI 落地放置。
package desktop

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	propFoolscapWindowMarker = "FoolscapWindowMarker"
	propFoolscapMultiTab     = "FoolscapMultiTab"
	propFoolscapClosing      = "FoolscapClosing"

	tabGhostWindowClassName = "FoolscapTabDragGhost"
	tabDragSubclassID       = uintptr(0x46535442)
	tabDragCopyDataMagic    = uintptr(0x46535442) // 'FSTB'
	maxTabDragIPCBytes      = 4096
	tabDropAccepted         = uintptr(1)
	tabDropSendTimeoutMs    = 1200

	tabDragTimerID         = uintptr(1)
	tabDragTimerIntervalMs = 10
	tabDragMaxMouseUpTicks = 3
	maxZOrderWalkSteps     = 4096

	tabDropBandCSSHeight    = 58
	tabDropControlsCSSWidth = 138
	tabGhostMinCSSWidth     = 120
	tabGhostMaxCSSWidth     = 240
	tabGhostDefaultCSSWidth = 168
	tabGhostPillCSSHeight   = 36
	tabGhostPadLeftCSS      = 10
	tabGhostPadRightCSS     = 10
	tabGhostPadTopCSS       = 6
	tabGhostPadBottomCSS    = 14
	tabGhostPillAlpha       = 235 // ~92% 透明度

	smtoAbortIfHung = 0x0002
	whCallWndProc   = 4

	wmDestroy   = 0x0002
	wmCopyData  = 0x004A
	wmNCDestroy = 0x0082
	wmNCHitTest = 0x0084
	wmTimer     = 0x0113
	wmAppBase   = 0x8000
	wmGhostShow = wmAppBase + 1
	wmGhostHide = wmAppBase + 2
	wmGhostQuit = wmAppBase + 3

	htTransparent = ^uintptr(0)
	gaRoot        = 2
	gwHwndNext    = 2
	swHide        = 0
	swShowNoAct   = 4
	vkLButton     = 0x01
	vkRButton     = 0x02
	smSwapButton  = 23

	wsPopup         = 0x80000000
	wsExTransparent = 0x00000020
	wsExToolWindow  = 0x00000080
	wsExLayered     = 0x00080000
	wsExNoActivate  = 0x08000000

	ulwAlpha   = 0x00000002
	acSrcOver  = 0
	acSrcAlpha = 1

	biRGB                   = 0
	dibRGBColors            = 0
	fwMedium                = 500
	outTTOnlyPrecis         = 7
	clipDefaultPrec         = 0
	antialiasedQuality      = 4
	defaultPitch            = 0
	pixelFormat32bppPARGB   = 0x000E200B
	smoothingModeAntiAlias  = 4
	textHintAntiAliasFit    = 3
	pixelOffsetHighQuality  = 2
	fillModeAlternate       = 0
	fillModeWinding         = 1
	stringAlignmentNear     = 0
	stringAlignmentCenter   = 1
	stringTrimEllipsisChar  = 3
	stringFormatFlagsNoWrap = 0x00001000
	bezierCircleKappa       = 0.552284749831

	tabDragOpHover = "hover"
	tabDragOpLeave = "leave"
	tabDragOpDrop  = "drop"
)

var (
	modComctl32 = windows.NewLazySystemDLL("comctl32.dll")
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")
	modGdiplus  = windows.NewLazySystemDLL("gdiplus.dll")

	procSetWindowSubclass    = modComctl32.NewProc("SetWindowSubclass")
	procRemoveWindowSubclass = modComctl32.NewProc("RemoveWindowSubclass")
	procDefSubclassProc      = modComctl32.NewProc("DefSubclassProc")

	procGetModuleHandleW      = modKernel32.NewProc("GetModuleHandleW")
	procRtlMoveMemory         = modKernel32.NewProc("RtlMoveMemory")
	procSetPropW              = modUser32.NewProc("SetPropW")
	procGetPropW              = modUser32.NewProc("GetPropW")
	procRemovePropW           = modUser32.NewProc("RemovePropW")
	procGetTopWindow          = modUser32.NewProc("GetTopWindow")
	procWindowFromPoint       = modUser32.NewProc("WindowFromPoint")
	procGetAncestor           = modUser32.NewProc("GetAncestor")
	procScreenToClient        = modUser32.NewProc("ScreenToClient")
	procRegisterWindowMessage = modUser32.NewProc("RegisterWindowMessageW")
	procSendMessageTimeoutW   = modUser32.NewProc("SendMessageTimeoutW")
	procPostMessageW          = modUser32.NewProc("PostMessageW")
	procSetWindowsHookExW     = modUser32.NewProc("SetWindowsHookExW")
	procUnhookWindowsHookEx   = modUser32.NewProc("UnhookWindowsHookEx")
	procCallNextHookEx        = modUser32.NewProc("CallNextHookEx")
	procRegisterClassExW      = modUser32.NewProc("RegisterClassExW")
	procCreateWindowExW       = modUser32.NewProc("CreateWindowExW")
	procDestroyWindow         = modUser32.NewProc("DestroyWindow")
	procDefWindowProcW        = modUser32.NewProc("DefWindowProcW")
	procGetMessageW           = modUser32.NewProc("GetMessageW")
	procTranslateMessage      = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW      = modUser32.NewProc("DispatchMessageW")
	procPostQuitMessage       = modUser32.NewProc("PostQuitMessage")
	procSetTimer              = modUser32.NewProc("SetTimer")
	procKillTimer             = modUser32.NewProc("KillTimer")
	procUpdateLayeredWindow   = modUser32.NewProc("UpdateLayeredWindow")
	procGetAsyncKeyState      = modUser32.NewProc("GetAsyncKeyState")
	procGetSystemMetrics      = modUser32.NewProc("GetSystemMetrics")
	procIsWindow              = modUser32.NewProc("IsWindow")

	procCreateCompatibleDC = modGdi32.NewProc("CreateCompatibleDC")
	procDeleteDC           = modGdi32.NewProc("DeleteDC")
	procCreateDIBSection   = modGdi32.NewProc("CreateDIBSection")
	procSelectObject       = modGdi32.NewProc("SelectObject")
	procDeleteObject       = modGdi32.NewProc("DeleteObject")
	procGdiFlush           = modGdi32.NewProc("GdiFlush")

	procGdiplusStartup             = modGdiplus.NewProc("GdiplusStartup")
	procGdiplusShutdown            = modGdiplus.NewProc("GdiplusShutdown")
	procGdipCreateBitmapFromScan0  = modGdiplus.NewProc("GdipCreateBitmapFromScan0")
	procGdipGetImageGraphicsCtx    = modGdiplus.NewProc("GdipGetImageGraphicsContext")
	procGdipDisposeImage           = modGdiplus.NewProc("GdipDisposeImage")
	procGdipDeleteGraphics         = modGdiplus.NewProc("GdipDeleteGraphics")
	procGdipSetSmoothingMode       = modGdiplus.NewProc("GdipSetSmoothingMode")
	procGdipSetTextRenderingHint   = modGdiplus.NewProc("GdipSetTextRenderingHint")
	procGdipSetPixelOffsetMode     = modGdiplus.NewProc("GdipSetPixelOffsetMode")
	procGdipGraphicsClear          = modGdiplus.NewProc("GdipGraphicsClear")
	procGdipCreateSolidFill        = modGdiplus.NewProc("GdipCreateSolidFill")
	procGdipDeleteBrush            = modGdiplus.NewProc("GdipDeleteBrush")
	procGdipCreatePath             = modGdiplus.NewProc("GdipCreatePath")
	procGdipDeletePath             = modGdiplus.NewProc("GdipDeletePath")
	procGdipStartPathFigure        = modGdiplus.NewProc("GdipStartPathFigure")
	procGdipClosePathFigure        = modGdiplus.NewProc("GdipClosePathFigure")
	procGdipAddPathLine2           = modGdiplus.NewProc("GdipAddPathLine2")
	procGdipAddPathBeziers         = modGdiplus.NewProc("GdipAddPathBeziers")
	procGdipFillPath               = modGdiplus.NewProc("GdipFillPath")
	procGdipCreateFontFromLogfontW = modGdiplus.NewProc("GdipCreateFontFromLogfontW")
	procGdipDeleteFont             = modGdiplus.NewProc("GdipDeleteFont")
	procGdipCreateStringFormat     = modGdiplus.NewProc("GdipCreateStringFormat")
	procGdipStringFormatTypo       = modGdiplus.NewProc("GdipStringFormatGetGenericTypographic")
	procGdipCloneStringFormat      = modGdiplus.NewProc("GdipCloneStringFormat")
	procGdipGetStringFormatFlags   = modGdiplus.NewProc("GdipGetStringFormatFlags")
	procGdipSetStringFormatFlags   = modGdiplus.NewProc("GdipSetStringFormatFlags")
	procGdipDeleteStringFormat     = modGdiplus.NewProc("GdipDeleteStringFormat")
	procGdipSetStringFormatAlign   = modGdiplus.NewProc("GdipSetStringFormatAlign")
	procGdipSetStringFormatLineAlg = modGdiplus.NewProc("GdipSetStringFormatLineAlign")
	procGdipSetStringFormatTrim    = modGdiplus.NewProc("GdipSetStringFormatTrimming")
	procGdipDrawString             = modGdiplus.NewProc("GdipDrawString")
)

type copyDataStruct struct {
	DwData uintptr
	CbData uint32
	LpData uintptr
}

type cwpStruct struct {
	LParam  uintptr
	WParam  uintptr
	Message uint32
	Hwnd    uintptr
}

type blendFunction struct {
	BlendOp             byte
	BlendFlags          byte
	SourceConstantAlpha byte
	AlphaFormat         byte
}

type winSize struct {
	CX int32
	CY int32
}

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

type winMsg struct {
	Hwnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      winPoint
}

type gdiplusStartupInput struct {
	GdiplusVersion           uint32
	DebugEventCallback       uintptr
	SuppressBackgroundThread int32
	SuppressExternalCodecs   int32
}

type bitmapInfoHeader struct {
	Size          uint32
	Width         int32
	Height        int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}

type bitmapInfo struct {
	Header bitmapInfoHeader
	Colors [1]uint32
}

type gpPointF struct {
	X, Y float32
}

type gpRectF struct {
	X, Y, W, H float32
}

type rgbColor struct {
	R, G, B byte
}

type tabDragIPCMessage struct {
	Op      string `json:"op"`
	ClientX int    `json:"clientX,omitempty"`
	Token   string `json:"token,omitempty"`
}

type tabDragTargetMatch struct {
	hwnd       uintptr
	pid        uint32
	dpi        uint32
	frame      winRect
	cssClientX int
}

type ghostPillMetrics struct {
	dpi         uint32
	scale       float32
	pillWCSS    int
	pillHCSS    int
	padLeftCSS  int
	padRightCSS int
	padTopCSS   int
	padBotCSS   int
	physGrabX   int32
	physGrabY   int32
	physPadLeft int32
	physPadTop  int32
	canvasW     int32
	canvasH     int32
}

type ghostPillSurface struct {
	memDC  uintptr
	dib    uintptr
	oldBmp uintptr
	width  int32
	height int32
	pixels []byte
}

// tabDragSession 保存单次标签脱离拖拽的原生幽灵窗口线程与跨窗口悬停通知协程。
type tabDragSession struct {
	app         *App
	info        TabDragStart
	selfHwnd    uintptr
	metrics     ghostPillMetrics
	ghostHwnd   uintptr
	ghostDone   chan struct{}
	hoverMu     sync.Mutex
	hoverOn     bool
	hoverTarget uintptr
	hoverCSSX   int
	hoverPosCh  chan winPoint
	hoverLeave  chan struct{}
	hoverStop   chan struct{}
	hoverDone   chan struct{}
	stopOnce    sync.Once

	// 仅在幽灵窗口所属 OS 线程的 ghostWndProc 中读写。
	detached     bool
	mouseUpTicks int
}

var (
	tabDragSubclassOnce    sync.Once
	tabDragSubclassCB      uintptr
	tabDragInstallHookCB   uintptr
	wmTabDragInstall       uint32
	wmTabDragUnsubclass    uint32
	subclassInstallMu      sync.Mutex
	subclassInstallTarget  uintptr
	subclassInstallSuccess bool

	tabDragAppsMu sync.RWMutex
	tabDragApps   = map[uintptr]*App{}

	ghostClassOnce   sync.Once
	ghostClassErr    error
	ghostWndProcCB   uintptr
	ghostSessionsMu  sync.RWMutex
	ghostSessions    = map[uintptr]*tabDragSession{}

	tabGdiplusMu    sync.Mutex
	tabGdiplusRefs  int
	tabGdiplusToken uintptr

	propMarkerU16   *uint16
	propMultiTabU16 *uint16
	propClosingU16  *uint16
	propNamesOnce   sync.Once
)

func initPropNames() {
	propNamesOnce.Do(func() {
		propMarkerU16, _ = windows.UTF16PtrFromString(propFoolscapWindowMarker)
		propMultiTabU16, _ = windows.UTF16PtrFromString(propFoolscapMultiTab)
		propClosingU16, _ = windows.UTF16PtrFromString(propFoolscapClosing)
	})
}

func initTabDragSubclassGlobals() {
	tabDragSubclassOnce.Do(func() {
		tabDragSubclassCB = syscall.NewCallback(tabDragSubclassProc)
		tabDragInstallHookCB = syscall.NewCallback(tabDragInstallHookProc)
		if namePtr, err := windows.UTF16PtrFromString("Foolscap.TabDrag.InstallSubclass"); err == nil {
			msg, _, _ := procRegisterWindowMessage.Call(uintptr(unsafe.Pointer(namePtr)))
			wmTabDragInstall = uint32(msg)
		}
		if namePtr, err := windows.UTF16PtrFromString("Foolscap.TabDrag.Unsubclass"); err == nil {
			msg, _, _ := procRegisterWindowMessage.Call(uintptr(unsafe.Pointer(namePtr)))
			wmTabDragUnsubclass = uint32(msg)
		}
	})
}

// tabDragInstallHookProc 仅在临时线程钩子触发目标窗口专属消息时，于窗口所属 GUI 线程安全执行 SetWindowSubclass。
func tabDragInstallHookProc(nCode, wParam, lParam uintptr) uintptr {
	if int32(nCode) >= 0 && lParam != 0 {
		var cwp cwpStruct
		procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&cwp)), lParam, unsafe.Sizeof(cwp))
		if cwp.Hwnd == subclassInstallTarget && wmTabDragInstall != 0 && cwp.Message == wmTabDragInstall {
			ok, _, _ := procSetWindowSubclass.Call(cwp.Hwnd, tabDragSubclassCB, tabDragSubclassID, 0)
			if ok != 0 {
				subclassInstallSuccess = true
			}
		}
	}
	ret, _, _ := procCallNextHookEx.Call(0, nCode, wParam, lParam)
	return ret
}

// installWindowSubclassOnOwnerThread 确保 comctl32!SetWindowSubclass 在 hwnd 所属的 Win32 GUI 线程上执行，规避跨线程调用返回失败。
func installWindowSubclassOnOwnerThread(hwnd uintptr) bool {
	if hwnd == 0 || !isWindowValid(hwnd) {
		return false
	}
	initTabDragSubclassGlobals()

	var pid uint32
	targetTID, _, _ := procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if targetTID == 0 || pid != uint32(os.Getpid()) {
		return false
	}

	if uint32(targetTID) == windows.GetCurrentThreadId() {
		ok, _, _ := procSetWindowSubclass.Call(hwnd, tabDragSubclassCB, tabDragSubclassID, 0)
		return ok != 0
	}
	if wmTabDragInstall == 0 {
		return false
	}

	subclassInstallMu.Lock()
	defer subclassInstallMu.Unlock()

	subclassInstallTarget = hwnd
	subclassInstallSuccess = false
	defer func() {
		subclassInstallTarget = 0
	}()

	// 仅挂接当前进程主窗口所属单个线程的局部钩子，发送单条同步消息安装子类后立刻卸载。
	hHook, _, _ := procSetWindowsHookExW.Call(whCallWndProc, tabDragInstallHookCB, 0, targetTID)
	if hHook == 0 {
		return false
	}
	defer procUnhookWindowsHookEx.Call(hHook)

	var res uintptr
	procSendMessageTimeoutW.Call(
		hwnd,
		uintptr(wmTabDragInstall),
		0,
		0,
		smtoAbortIfHung,
		1000,
		uintptr(unsafe.Pointer(&res)),
	)
	return subclassInstallSuccess
}

func setWindowPropUint(hwnd uintptr, namePtr *uint16, val uintptr) {
	if hwnd == 0 || namePtr == nil {
		return
	}
	procSetPropW.Call(hwnd, uintptr(unsafe.Pointer(namePtr)), val)
}

func getWindowPropUint(hwnd uintptr, namePtr *uint16) uintptr {
	if hwnd == 0 || namePtr == nil {
		return 0
	}
	val, _, _ := procGetPropW.Call(hwnd, uintptr(unsafe.Pointer(namePtr)))
	return val
}

func removeWindowProp(hwnd uintptr, namePtr *uint16) {
	if hwnd == 0 || namePtr == nil {
		return
	}
	procRemovePropW.Call(hwnd, uintptr(unsafe.Pointer(namePtr)))
}

func clearWindowTabDragProps(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	initPropNames()
	removeWindowProp(hwnd, propMarkerU16)
	removeWindowProp(hwnd, propMultiTabU16)
	removeWindowProp(hwnd, propClosingU16)
}

func registerTabDragApp(hwnd uintptr, app *App) {
	tabDragAppsMu.Lock()
	tabDragApps[hwnd] = app
	tabDragAppsMu.Unlock()
}

func unregisterTabDragApp(hwnd uintptr) {
	tabDragAppsMu.Lock()
	delete(tabDragApps, hwnd)
	tabDragAppsMu.Unlock()
}

func lookupTabDragApp(hwnd uintptr) *App {
	tabDragAppsMu.RLock()
	app := tabDragApps[hwnd]
	tabDragAppsMu.RUnlock()
	return app
}

// attachTabDragWindowToHwnd 为指定窗口安装跨窗口标记属性与 WM_COPYDATA 子类化处理器。
func (a *App) attachTabDragWindowToHwnd(hwnd uintptr) bool {
	if hwnd == 0 {
		return false
	}
	initPropNames()
	initTabDragSubclassGlobals()

	a.tabDragMu.Lock()
	closing := a.tabDragClosing
	alreadySame := a.tabDragHwnd == hwnd && a.tabDragSubclassed
	a.tabDragHwnd = hwnd
	a.tabDragMu.Unlock()

	multiVal := uintptr(1)
	if a.readLiveTabMode() == tabModeSingle {
		multiVal = 0
	}
	closingVal := uintptr(0)
	if closing {
		closingVal = 1
	}

	setWindowPropUint(hwnd, propMarkerU16, 1)
	setWindowPropUint(hwnd, propMultiTabU16, multiVal)
	setWindowPropUint(hwnd, propClosingU16, closingVal)
	registerTabDragApp(hwnd, a)

	if alreadySame {
		return true
	}

	if installWindowSubclassOnOwnerThread(hwnd) {
		a.tabDragMu.Lock()
		if a.tabDragHwnd == hwnd {
			a.tabDragSubclassed = true
		}
		a.tabDragMu.Unlock()
		return true
	}
	return false
}

// initTabDragWindow 在窗口启动与 DOM 就绪时登记主窗口标记属性并安装 WM_COPYDATA 子类化。
func (a *App) initTabDragWindow() {
	hwnd := a.resolveTabDragSelfHwnd()
	if hwnd == 0 {
		return
	}
	a.attachTabDragWindowToHwnd(hwnd)
}

// syncWindowTabModeProp 根据当前持久化偏好实时同步 FoolscapMultiTab 窗口属性。
func (a *App) syncWindowTabModeProp() {
	initPropNames()
	hwnd := a.resolveTabDragSelfHwnd()
	if hwnd == 0 {
		return
	}
	a.tabDragMu.Lock()
	attached := a.tabDragSubclassed && a.tabDragHwnd == hwnd
	a.tabDragMu.Unlock()
	if !attached {
		a.attachTabDragWindowToHwnd(hwnd)
		return
	}
	multiVal := uintptr(1)
	if a.readLiveTabMode() == tabModeSingle {
		multiVal = 0
	}
	setWindowPropUint(hwnd, propMultiTabU16, multiVal)
}

// markWindowClosing 标记当前窗口正在关闭，立即阻止其他窗口向其悬停或停靠标签。
func (a *App) markWindowClosing() {
	initPropNames()
	a.tabDragMu.Lock()
	a.tabDragClosing = true
	hwnd := a.tabDragHwnd
	a.tabDragMu.Unlock()

	if hwnd == 0 {
		hwnd = findOwnWailsWindowHandle(uint32(os.Getpid()))
	}
	if hwnd != 0 {
		setWindowPropUint(hwnd, propClosingU16, 1)
	}
}

// shutdownTabDragWindow 在窗口退出时清理拖拽幽灵窗口、在 GUI 线程安全卸载子类化并移除窗口属性。
func (a *App) shutdownTabDragWindow() {
	a.markWindowClosing()

	a.tabDragMu.Lock()
	sess := a.tabDragSession
	a.tabDragSession = nil
	hwnd := a.tabDragHwnd
	subclassed := a.tabDragSubclassed
	a.tabDragSubclassed = false
	a.tabDragHwnd = 0
	a.tabDragMu.Unlock()

	if sess != nil {
		sess.stop()
	}
	if hwnd == 0 {
		return
	}

	if subclassed && isWindowValid(hwnd) {
		if wmTabDragUnsubclass != 0 {
			var res uintptr
			procSendMessageTimeoutW.Call(
				hwnd,
				uintptr(wmTabDragUnsubclass),
				0,
				0,
				smtoAbortIfHung,
				500,
				uintptr(unsafe.Pointer(&res)),
			)
		}
	}
	unregisterTabDragApp(hwnd)
	if isWindowValid(hwnd) {
		clearWindowTabDragProps(hwnd)
	}
}

func (a *App) resolveTabDragSelfHwnd() uintptr {
	a.tabDragMu.Lock()
	hwnd := a.tabDragHwnd
	a.tabDragMu.Unlock()
	if hwnd != 0 && isWindowValid(hwnd) {
		return hwnd
	}
	return findOwnWailsWindowHandle(uint32(os.Getpid()))
}

func isWindowValid(hwnd uintptr) bool {
	if hwnd == 0 {
		return false
	}
	res, _, _ := procIsWindow.Call(hwnd)
	return res != 0
}

// tabDragSubclassProc 在主窗口 GUI 线程内处理跨进程 WM_COPYDATA 悬停/离开/停靠消息，并在销毁时自动卸载子类。
func tabDragSubclassProc(hwnd, msg, wParam, lParam, uIDSubclass, _ uintptr) uintptr {
	if wmTabDragUnsubclass != 0 && uint32(msg) == wmTabDragUnsubclass {
		procRemoveWindowSubclass.Call(hwnd, tabDragSubclassCB, uIDSubclass)
		unregisterTabDragApp(hwnd)
		clearWindowTabDragProps(hwnd)
		return 1
	}

	switch uint32(msg) {
	case wmDestroy:
		initPropNames()
		setWindowPropUint(hwnd, propClosingU16, 1)
	case wmNCDestroy:
		procRemoveWindowSubclass.Call(hwnd, tabDragSubclassCB, uIDSubclass)
		unregisterTabDragApp(hwnd)
		clearWindowTabDragProps(hwnd)
	case wmCopyData:
		if cds, ok := readCopyDataStruct(lParam); ok && cds.DwData == tabDragCopyDataMagic {
			if app := lookupTabDragApp(hwnd); app != nil {
				return app.handleTabDragCopyData(hwnd, wParam, &cds)
			}
			return 0
		}
	}
	ret, _, _ := procDefSubclassProc.Call(hwnd, msg, wParam, lParam)
	return ret
}

func readCopyDataStruct(lParam uintptr) (copyDataStruct, bool) {
	if lParam == 0 {
		return copyDataStruct{}, false
	}
	var cds copyDataStruct
	procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&cds)), lParam, unsafe.Sizeof(cds))
	return cds, true
}

func readCopyDataBytes(lpData uintptr, size uint32) []byte {
	if lpData == 0 || size == 0 {
		return nil
	}
	buf := make([]byte, size)
	procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&buf[0])), lpData, uintptr(size))
	return buf
}

// handleTabDragCopyData 严格校验 WM_COPYDATA 长度、发送方同程序路径与本窗多标签未关闭状态后分发悬停/离开/接收事件。
func (a *App) handleTabDragCopyData(selfHwnd, senderHwnd uintptr, cds *copyDataStruct) uintptr {
	if cds == nil || cds.CbData == 0 || cds.CbData > maxTabDragIPCBytes || cds.LpData == 0 {
		return 0
	}
	// 必须在 WM_COPYDATA 返回前拷贝载荷，避免后续访问已失效的跨进程临时缓冲。
	raw := readCopyDataBytes(cds.LpData, cds.CbData)

	if senderHwnd == 0 {
		return 0
	}
	var senderPID uint32
	procGetWindowThreadProcessId.Call(senderHwnd, uintptr(unsafe.Pointer(&senderPID)))
	if senderPID == 0 {
		return 0
	}
	selfExe, err := a.resolveSelfExecutable()
	if err != nil || strings.TrimSpace(selfExe) == "" {
		return 0
	}
	if !processMatchesExecutable(senderPID, selfExe) {
		return 0
	}

	initPropNames()
	if getWindowPropUint(selfHwnd, propFoolscapMultiTabPtr()) != 1 || getWindowPropUint(selfHwnd, propFoolscapClosingPtr()) != 0 {
		return 0
	}

	return a.handleVerifiedTabDragPayload(raw)
}

func propFoolscapMultiTabPtr() *uint16 {
	initPropNames()
	return propMultiTabU16
}

func propFoolscapClosingPtr() *uint16 {
	initPropNames()
	return propClosingU16
}

// handleVerifiedTabDragPayload 解析已通过安全校验的跨窗口载荷并按操作派发 Wails 前端事件。
func (a *App) handleVerifiedTabDragPayload(raw []byte) uintptr {
	if len(raw) == 0 || len(raw) > maxTabDragIPCBytes {
		return 0
	}
	var msg tabDragIPCMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		return 0
	}

	switch msg.Op {
	case tabDragOpHover:
		clientX := msg.ClientX
		if clientX < 0 {
			clientX = 0
		}
		if !a.dispatchTabDragEvent(eventTabDragHover, map[string]any{
			"active":  true,
			"clientX": clientX,
		}) {
			return 0
		}
		return tabDropAccepted

	case tabDragOpLeave:
		if !a.dispatchTabDragEvent(eventTabDragHover, map[string]any{
			"active":  false,
			"clientX": 0,
		}) {
			return 0
		}
		return tabDropAccepted

	case tabDragOpDrop:
		if !validHandoffTokenPattern.MatchString(msg.Token) {
			return 0
		}
		draftJSON := a.readHandoffFile(msg.Token)
		if strings.TrimSpace(draftJSON) == "" {
			return 0
		}
		clientX := msg.ClientX
		if clientX < 0 {
			clientX = 0
		}
		if !a.dispatchTabDragEvent(eventAcceptTab, map[string]any{
			"token":     msg.Token,
			"draftJson": draftJSON,
			"clientX":   clientX,
		}) {
			return 0
		}
		return tabDropAccepted

	default:
		return 0
	}
}

// StartTabDrag 初始化一次标签拖拽会话并预渲染高 DPI 透明分层幽灵标签窗口（初始隐藏）。
func (a *App) StartTabDrag(info TabDragStart) error {
	a.initTabDragWindow()

	a.tabDragMu.Lock()
	prev := a.tabDragSession
	a.tabDragSession = nil
	a.tabDragMu.Unlock()
	if prev != nil {
		prev.stop()
	}

	selfHwnd := a.resolveTabDragSelfHwnd()
	dpi := getWindowDPI(selfHwnd)
	metrics := calcGhostPillMetrics(info, dpi)

	sess, err := startTabDragSession(a, info, selfHwnd, metrics)
	if err != nil {
		return err
	}

	a.tabDragMu.Lock()
	if a.tabDragClosing {
		a.tabDragMu.Unlock()
		sess.stop()
		return nil
	}
	a.tabDragSession = sess
	a.tabDragMu.Unlock()
	return nil
}

// SetTabDragDetached 切换标签脱离状态：脱离时显示跟随光标的幽灵胶囊并开始跨窗口命中检测，回到原栏时立即隐藏并通知目标离开。
func (a *App) SetTabDragDetached(detached bool) (*TabDragTarget, error) {
	a.tabDragMu.Lock()
	sess := a.tabDragSession
	a.tabDragMu.Unlock()

	if sess == nil {
		return &TabDragTarget{HasTarget: false}, nil
	}

	if detached {
		sess.setHoverEnabled(true)
		if sess.ghostHwnd != 0 {
			procPostMessageW.Call(sess.ghostHwnd, wmGhostShow, 0, 0)
		}
		if pt, ok := a.currentCursorPos(); ok {
			match := a.findTargetTabBarWindowWithGhost(pt, sess.selfHwnd, sess.ghostHwnd)
			sess.enqueueHoverPos(pt)
			return &TabDragTarget{HasTarget: match.hwnd != 0}, nil
		}
		return &TabDragTarget{HasTarget: false}, nil
	}

	sess.setHoverEnabled(false)
	if sess.ghostHwnd != 0 {
		procPostMessageW.Call(sess.ghostHwnd, wmGhostHide, 0, 0)
	}
	sess.requestHoverLeave()
	return &TabDragTarget{HasTarget: false}, nil
}

// EndTabDrag 结束或取消标签拖拽：停止追踪与销毁幽灵窗口，并按光标落点执行跨窗口停靠、单标签窗口直移或拖出独立新窗口。
func (a *App) EndTabDrag(req TabDragEndRequest) (*TabDragEndResult, error) {
	a.tabDragMu.Lock()
	sess := a.tabDragSession
	a.tabDragSession = nil
	a.tabDragMu.Unlock()

	var (
		selfHwnd  uintptr
		physGrabX int32
		physGrabY int32
	)
	if sess != nil {
		selfHwnd = sess.selfHwnd
		physGrabX = sess.metrics.physGrabX
		physGrabY = sess.metrics.physGrabY
		sess.stop()
	} else {
		selfHwnd = a.resolveTabDragSelfHwnd()
	}

	if req.Cancel || !req.Detached {
		return &TabDragEndResult{Action: tabDragActionNone}, nil
	}

	cursorPt, ok := a.currentCursorPos()
	if !ok {
		return &TabDragEndResult{Action: tabDragActionNone}, nil
	}

	// 松手瞬间重新以物理光标坐标校验一次顶层可见目标窗口，防止快速甩动时错投。
	target := a.findTargetTabBarWindowWithGhost(cursorPt, selfHwnd, 0)
	if target.hwnd != 0 && strings.TrimSpace(req.DraftJSON) != "" {
		token, handoffPath, err := a.writeHandoffDraft(req.DraftJSON)
		if err == nil {
			if a.sendTabDragDrop(target.hwnd, selfHwnd, token, target.cssClientX) {
				if a.tabDragBringTargetFn != nil {
					a.tabDragBringTargetFn(target.hwnd, target.pid)
				} else {
					allowProcessSetForeground(target.pid)
					bringWindowHandleToFrontOS(target.hwnd)
				}
				return &TabDragEndResult{Action: tabDragActionDocked}, nil
			}
			// 目标窗口拒绝或超时：立即清理未消费的交接文件，并继续降级为桌面落点以免丢失标签。
			_ = os.Remove(handoffPath)
		}
	}

	targetX := cursorPt.X - physGrabX
	targetY := cursorPt.Y - physGrabY

	if req.IsSingleDocSource {
		if a.tabDragMoveSelfFn != nil {
			a.tabDragMoveSelfFn(selfHwnd, targetX, targetY, cursorPt.X, cursorPt.Y)
		} else {
			moveSelfWindowToPhysicalPos(selfHwnd, targetX, targetY, cursorPt)
		}
		return &TabDragEndResult{Action: tabDragActionMoved}, nil
	}

	if strings.TrimSpace(req.DraftJSON) == "" {
		return &TabDragEndResult{Action: tabDragActionNone}, errors.New(errEmptyHandoffDraft)
	}
	spawnX, spawnY := clampPointToMonitorWorkArea(targetX, targetY, cursorPt.X, cursorPt.Y)
	if err := a.spawnWindowWithDraftAtPhysicalPos(req.DraftJSON, int(spawnX), int(spawnY)); err != nil {
		return nil, err
	}
	return &TabDragEndResult{Action: tabDragActionTorn}, nil
}

func (a *App) currentCursorPos() (winPoint, bool) {
	if a.tabDragCursorPosFn != nil {
		x, y, ok := a.tabDragCursorPosFn()
		return winPoint{X: x, Y: y}, ok
	}
	return getCursorPosOS()
}

func getCursorPosOS() (winPoint, bool) {
	var pt winPoint
	ok, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	return pt, ok != 0
}

// moveSelfWindowToPhysicalPos 在单标签窗口拖拽落于空白桌面时，若最大化先还原，再夹紧至光标所在显示器工作区移动到位。
func moveSelfWindowToPhysicalPos(selfHwnd uintptr, targetX, targetY int32, cursorPt winPoint) {
	if selfHwnd == 0 || !isWindowValid(selfHwnd) {
		return
	}
	wasZoomed := isWindowZoomed(selfHwnd)
	if wasZoomed {
		procShowWindow.Call(selfHwnd, swRestore)
	}

	var rc winRect
	if ok, _, _ := procGetWindowRect.Call(selfHwnd, uintptr(unsafe.Pointer(&rc))); ok == 0 {
		return
	}
	winW := rc.Right - rc.Left
	winH := rc.Bottom - rc.Top
	clampedX, clampedY := clampWindowPosToMonitorWorkArea(targetX, targetY, winW, winH, cursorPt.X, cursorPt.Y)

	flags := uintptr(swpNoSize | swpNoZOrder | swpNoActivate)
	if wasZoomed {
		flags |= swpFrameChanged
	}
	procSetWindowPos.Call(selfHwnd, 0, uintptr(clampedX), uintptr(clampedY), 0, 0, flags)

	// 跨不同 DPI 屏幕移动触发缩放后再次校正，保证窗口完整落在目标显示器工作区内。
	var rcAfter winRect
	if ok, _, _ := procGetWindowRect.Call(selfHwnd, uintptr(unsafe.Pointer(&rcAfter))); ok != 0 {
		winW2 := rcAfter.Right - rcAfter.Left
		winH2 := rcAfter.Bottom - rcAfter.Top
		if winW2 != winW || winH2 != winH {
			if workAfter, okWork := getMonitorWorkRect(selfHwnd); okWork {
				clampedX2, clampedY2 := clampWindowOrigin(targetX, targetY, winW2, winH2, workAfter)
				if clampedX2 != rcAfter.Left || clampedY2 != rcAfter.Top {
					procSetWindowPos.Call(selfHwnd, 0, uintptr(clampedX2), uintptr(clampedY2), 0, 0, swpNoSize|swpNoZOrder|swpNoActivate)
				}
			}
		}
	}
}

// findTargetTabBarWindow 按 Z 序查找光标下方未被其他程序遮挡的同程序多标签窗口，并返回其 CSS clientX。
func (a *App) findTargetTabBarWindow(cursorPt winPoint, selfHwnd uintptr) tabDragTargetMatch {
	return a.findTargetTabBarWindowWithGhost(cursorPt, selfHwnd, 0)
}

func (a *App) findTargetTabBarWindowWithGhost(cursorPt winPoint, selfHwnd, ghostHwnd uintptr) tabDragTargetMatch {
	if a.tabDragFindTargetFn != nil {
		hwnd, pid, cssX, ok := a.tabDragFindTargetFn(cursorPt.X, cursorPt.Y, selfHwnd, ghostHwnd)
		if !ok || hwnd == 0 {
			return tabDragTargetMatch{}
		}
		return tabDragTargetMatch{hwnd: hwnd, pid: pid, cssClientX: cssX}
	}

	selfExe, err := a.resolveSelfExecutable()
	if err != nil || strings.TrimSpace(selfExe) == "" {
		return tabDragTargetMatch{}
	}

	topHitRoot := rootWindowFromPoint(cursorPt)
	if topHitRoot == 0 || topHitRoot == selfHwnd || topHitRoot == ghostHwnd {
		return tabDragTargetMatch{}
	}

	initPropNames()
	hwnd, _, _ := procGetTopWindow.Call(0)
	for steps := 0; hwnd != 0 && steps < maxZOrderWalkSteps; steps++ {
		if hwnd != selfHwnd && hwnd != ghostHwnd {
			visible, _, _ := procIsWindowVisible.Call(hwnd)
			iconic, _, _ := procIsIconic.Call(hwnd)
			if visible != 0 && iconic == 0 && topHitRoot == hwnd {
				if getWindowPropUint(hwnd, propMarkerU16) == 1 &&
					getWindowPropUint(hwnd, propMultiTabU16) == 1 &&
					getWindowPropUint(hwnd, propClosingU16) == 0 {
					var pid uint32
					procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
					if pid != 0 && processMatchesExecutable(pid, selfExe) {
						if frame, ok := getWindowVisibleFrame(hwnd); ok {
							dpi := getWindowDPI(hwnd)
							if isPointInTabDropBand(cursorPt, frame, dpi) {
								cssX := computeTargetCSSClientX(hwnd, cursorPt, frame, dpi)
								return tabDragTargetMatch{
									hwnd:       hwnd,
									pid:        pid,
									dpi:        dpi,
									frame:      frame,
									cssClientX: cssX,
								}
							}
						}
					}
				}
				// 已命中光标处唯一顶层根窗口但未通过目标条件，无需继续穿透下层被遮挡窗口。
				return tabDragTargetMatch{}
			}
		}
		hwnd, _, _ = procGetWindow.Call(hwnd, gwHwndNext)
	}
	return tabDragTargetMatch{}
}

func rootWindowFromPoint(pt winPoint) uintptr {
	var hit uintptr
	if unsafe.Sizeof(uintptr(0)) == 8 {
		ptPacked := uintptr(uint64(uint32(pt.X)) | (uint64(uint32(pt.Y)) << 32))
		hit, _, _ = procWindowFromPoint.Call(ptPacked)
	} else {
		hit, _, _ = procWindowFromPoint.Call(uintptr(pt.X), uintptr(pt.Y))
	}
	if hit == 0 {
		return 0
	}
	root, _, _ := procGetAncestor.Call(hit, gaRoot)
	if root != 0 {
		return root
	}
	return hit
}

func processMatchesExecutable(pid uint32, wantExe string) bool {
	if pid == 0 || strings.TrimSpace(wantExe) == "" {
		return false
	}
	exePath, ok := queryProcessExecutablePath(pid)
	if !ok {
		return false
	}
	return strings.EqualFold(filepath.Clean(exePath), filepath.Clean(wantExe))
}

func queryProcessExecutablePath(pid uint32) (string, bool) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil || handle == 0 {
		return "", false
	}
	defer windows.CloseHandle(handle)

	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(handle, 0, &buf[0], &size); err != nil || size == 0 {
		return "", false
	}
	return syscall.UTF16ToString(buf[:size]), true
}

// isPointInTabDropBand 判断物理光标是否位于目标窗口顶部标签接收带（排除右侧 138px 窗口控制按钮区）。
func isPointInTabDropBand(pt winPoint, frame winRect, dpi uint32) bool {
	if frame.Right <= frame.Left || frame.Bottom <= frame.Top {
		return false
	}
	if dpi == 0 {
		dpi = 96
	}
	bandH := cssToPhysPx(tabDropBandCSSHeight, dpi)
	controlsW := cssToPhysPx(tabDropControlsCSSWidth, dpi)

	maxY := frame.Top + bandH
	if maxY > frame.Bottom {
		maxY = frame.Bottom
	}
	if pt.Y < frame.Top || pt.Y > maxY {
		return false
	}

	maxX := frame.Right
	if frame.Right-frame.Left > controlsW {
		maxX = frame.Right - controlsW
	}
	return pt.X >= frame.Left && pt.X < maxX
}

func computeTargetCSSClientX(hwnd uintptr, cursorPt winPoint, frame winRect, dpi uint32) int {
	physClientX := cursorPt.X - frame.Left
	if hwnd != 0 {
		pt := cursorPt
		if ok, _, _ := procScreenToClient.Call(hwnd, uintptr(unsafe.Pointer(&pt))); ok != 0 {
			physClientX = pt.X
		}
	}
	cssX := physToCSSPx(physClientX, dpi)
	if cssX < 0 {
		return 0
	}
	return cssX
}

// physToCSSPx 按目标窗口物理 DPI 将客户区物理像素换算为 WebView2 CSS 像素。
func physToCSSPx(physPx int32, dpi uint32) int {
	if dpi == 0 {
		dpi = 96
	}
	return int(math.Round(float64(physPx) * 96.0 / float64(dpi)))
}

// cssToPhysPx 按物理 DPI 将 CSS 像素换算为物理像素。
func cssToPhysPx(cssPx int, dpi uint32) int32 {
	if dpi == 0 {
		dpi = 96
	}
	return int32(math.Round(float64(cssPx) * float64(dpi) / 96.0))
}

func (a *App) sendTabDragDrop(targetHwnd, senderHwnd uintptr, token string, clientX int) bool {
	if a.tabDragSendDropFn != nil {
		return a.tabDragSendDropFn(targetHwnd, senderHwnd, token, clientX)
	}
	return sendTabDragIPC(targetHwnd, senderHwnd, tabDragIPCMessage{
		Op:      tabDragOpDrop,
		Token:   token,
		ClientX: clientX,
	})
}

func sendTabDragIPC(targetHwnd, senderHwnd uintptr, msg tabDragIPCMessage) bool {
	if targetHwnd == 0 || senderHwnd == 0 {
		return false
	}
	payload, err := json.Marshal(msg)
	if err != nil || len(payload) == 0 || len(payload) > maxTabDragIPCBytes {
		return false
	}
	cds := copyDataStruct{
		DwData: tabDragCopyDataMagic,
		CbData: uint32(len(payload)),
		LpData: uintptr(unsafe.Pointer(&payload[0])),
	}
	var result uintptr
	ok, _, _ := procSendMessageTimeoutW.Call(
		targetHwnd,
		wmCopyData,
		senderHwnd,
		uintptr(unsafe.Pointer(&cds)),
		smtoAbortIfHung,
		tabDropSendTimeoutMs,
		uintptr(unsafe.Pointer(&result)),
	)
	runtime.KeepAlive(payload)
	return ok != 0 && result == tabDropAccepted
}

// startTabDragSession 启动独立的锁定 OS 线程幽灵窗口与跨窗口悬停通知协程。
func startTabDragSession(app *App, info TabDragStart, selfHwnd uintptr, metrics ghostPillMetrics) (*tabDragSession, error) {
	sess := &tabDragSession{
		app:        app,
		info:       info,
		selfHwnd:   selfHwnd,
		metrics:    metrics,
		ghostDone:  make(chan struct{}),
		hoverCSSX:  -1,
		hoverPosCh: make(chan winPoint, 1),
		hoverLeave: make(chan struct{}, 1),
		hoverStop:  make(chan struct{}),
		hoverDone:  make(chan struct{}),
	}

	go sess.runHoverWorker()

	readyCh := make(chan error, 1)
	go sess.runGhostLoop(readyCh)

	if err := <-readyCh; err != nil {
		close(sess.hoverStop)
		<-sess.hoverDone
		return nil, err
	}
	return sess, nil
}

func (s *tabDragSession) setHoverEnabled(on bool) {
	s.hoverMu.Lock()
	s.hoverOn = on
	s.hoverMu.Unlock()
}

func (s *tabDragSession) isHoverEnabled() bool {
	s.hoverMu.Lock()
	on := s.hoverOn
	s.hoverMu.Unlock()
	return on
}

func (s *tabDragSession) enqueueHoverPos(pt winPoint) {
	select {
	case s.hoverPosCh <- pt:
	default:
		select {
		case <-s.hoverPosCh:
		default:
		}
		select {
		case s.hoverPosCh <- pt:
		default:
		}
	}
}

func (s *tabDragSession) requestHoverLeave() {
	select {
	case s.hoverLeave <- struct{}{}:
	default:
	}
}

func (s *tabDragSession) ipcSenderHwnd() uintptr {
	if s.selfHwnd != 0 {
		return s.selfHwnd
	}
	return s.ghostHwnd
}

// runHoverWorker 串行执行跨窗口 Z 序命中与 hover/leave IPC，避免 SendMessageTimeout 阻塞幽灵胶囊跟手移动。
func (s *tabDragSession) runHoverWorker() {
	defer close(s.hoverDone)

	sendLeave := func() {
		if s.hoverTarget != 0 {
			_ = sendTabDragIPC(s.hoverTarget, s.ipcSenderHwnd(), tabDragIPCMessage{Op: tabDragOpLeave})
			s.hoverTarget = 0
			s.hoverCSSX = -1
		}
	}

	for {
		select {
		case <-s.hoverStop:
			sendLeave()
			return
		case <-s.hoverLeave:
			// 清空陈旧光标位置后再通知离开，避免离开后立即被旧坐标重新点亮。
			select {
			case <-s.hoverPosCh:
			default:
			}
			sendLeave()
		case pt := <-s.hoverPosCh:
			if !s.isHoverEnabled() {
				sendLeave()
				continue
			}
			match := s.app.findTargetTabBarWindowWithGhost(pt, s.selfHwnd, s.ghostHwnd)
			if match.hwnd != s.hoverTarget {
				sendLeave()
				s.hoverTarget = match.hwnd
				s.hoverCSSX = -1
			}
			if match.hwnd != 0 && match.cssClientX != s.hoverCSSX {
				if sendTabDragIPC(match.hwnd, s.ipcSenderHwnd(), tabDragIPCMessage{
					Op:      tabDragOpHover,
					ClientX: match.cssClientX,
				}) {
					s.hoverCSSX = match.cssClientX
				}
			}
		}
	}
}

func (s *tabDragSession) stop() {
	s.stopOnce.Do(func() {
		s.setHoverEnabled(false)
		if s.ghostHwnd != 0 {
			procPostMessageW.Call(s.ghostHwnd, wmGhostQuit, 0, 0)
			select {
			case <-s.ghostDone:
			case <-time.After(2 * time.Second):
			}
		}
		close(s.hoverStop)
		select {
		case <-s.hoverDone:
		case <-time.After(2 * time.Second):
		}
	})
}

func ensureGhostWindowClass() error {
	ghostClassOnce.Do(func() {
		ghostWndProcCB = syscall.NewCallback(ghostWndProc)
		hInst, _, _ := procGetModuleHandleW.Call(0)
		classPtr, err := windows.UTF16PtrFromString(tabGhostWindowClassName)
		if err != nil {
			ghostClassErr = err
			return
		}
		wc := wndClassExW{
			Size:      uint32(unsafe.Sizeof(wndClassExW{})),
			WndProc:   ghostWndProcCB,
			Instance:  hInst,
			ClassName: classPtr,
		}
		atom, _, regErr := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 && !errors.Is(regErr, windows.ERROR_CLASS_ALREADY_EXISTS) {
			ghostClassErr = fmt.Errorf("注册幽灵标签窗口类失败: %w", regErr)
		}
	})
	return ghostClassErr
}

func registerGhostSession(hwnd uintptr, sess *tabDragSession) {
	ghostSessionsMu.Lock()
	ghostSessions[hwnd] = sess
	ghostSessionsMu.Unlock()
}

func unregisterGhostSession(hwnd uintptr) {
	ghostSessionsMu.Lock()
	delete(ghostSessions, hwnd)
	ghostSessionsMu.Unlock()
}

func lookupGhostSession(hwnd uintptr) *tabDragSession {
	ghostSessionsMu.RLock()
	sess := ghostSessions[hwnd]
	ghostSessionsMu.RUnlock()
	return sess
}

// runGhostLoop 在独立锁定 OS 线程上创建并驱动分层幽灵标签窗口消息循环。
func (s *tabDragSession) runGhostLoop(readyCh chan<- error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(s.ghostDone)

	if err := ensureGhostWindowClass(); err != nil {
		readyCh <- err
		return
	}

	hInst, _, _ := procGetModuleHandleW.Call(0)
	classPtr, _ := windows.UTF16PtrFromString(tabGhostWindowClassName)
	titlePtr, _ := windows.UTF16PtrFromString("")

	exStyle := uintptr(wsExLayered | wsExTransparent | wsExToolWindow | wsExTopmost | wsExNoActivate)
	hwnd, _, createErr := procCreateWindowExW.Call(
		exStyle,
		uintptr(unsafe.Pointer(classPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		wsPopup,
		0, 0,
		uintptr(s.metrics.canvasW),
		uintptr(s.metrics.canvasH),
		0, 0, hInst, 0,
	)
	if hwnd == 0 {
		readyCh <- fmt.Errorf("创建幽灵标签窗口失败: %w", createErr)
		return
	}

	s.ghostHwnd = hwnd
	registerGhostSession(hwnd, s)
	defer func() {
		procKillTimer.Call(hwnd, tabDragTimerID)
		unregisterGhostSession(hwnd)
		if isWindowValid(hwnd) {
			procDestroyWindow.Call(hwnd)
		}
	}()

	if err := applyGhostPillSurface(hwnd, s.info, s.metrics); err != nil {
		readyCh <- err
		return
	}
	readyCh <- nil

	var msg winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

func ghostWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	sess := lookupGhostSession(hwnd)
	switch uint32(msg) {
	case wmNCHitTest:
		return htTransparent

	case wmGhostShow:
		if sess != nil {
			sess.detached = true
			sess.mouseUpTicks = 0
			if pt, ok := getCursorPosOS(); ok {
				x := pt.X - sess.metrics.physGrabX - sess.metrics.physPadLeft
				y := pt.Y - sess.metrics.physGrabY - sess.metrics.physPadTop
				procSetWindowPos.Call(
					hwnd,
					hwndTopmost,
					uintptr(x),
					uintptr(y),
					0, 0,
					swpNoSize|swpNoActivate|swpShowWindow,
				)
				sess.enqueueHoverPos(pt)
			}
			procShowWindow.Call(hwnd, swShowNoAct)
			procSetTimer.Call(hwnd, tabDragTimerID, tabDragTimerIntervalMs, 0)
		}
		return 0

	case wmGhostHide:
		procKillTimer.Call(hwnd, tabDragTimerID)
		procShowWindow.Call(hwnd, swHide)
		if sess != nil {
			sess.detached = false
			sess.mouseUpTicks = 0
		}
		return 0

	case wmGhostQuit:
		procKillTimer.Call(hwnd, tabDragTimerID)
		procShowWindow.Call(hwnd, swHide)
		if sess != nil {
			sess.detached = false
		}
		procDestroyWindow.Call(hwnd)
		procPostQuitMessage.Call(0)
		return 0

	case wmTimer:
		if wParam == tabDragTimerID && sess != nil {
			if !sess.detached {
				procKillTimer.Call(hwnd, tabDragTimerID)
				return 0
			}
			// 兜底检测主鼠标键抬起，防止极端情况下 pointerup 丢失导致幽灵标签常驻屏幕。
			if !isPrimaryMouseButtonDown() {
				sess.mouseUpTicks++
				if sess.mouseUpTicks > tabDragMaxMouseUpTicks {
					procKillTimer.Call(hwnd, tabDragTimerID)
					procShowWindow.Call(hwnd, swHide)
					sess.detached = false
					sess.setHoverEnabled(false)
					sess.requestHoverLeave()
					return 0
				}
			} else {
				sess.mouseUpTicks = 0
			}
			if pt, ok := getCursorPosOS(); ok {
				x := pt.X - sess.metrics.physGrabX - sess.metrics.physPadLeft
				y := pt.Y - sess.metrics.physGrabY - sess.metrics.physPadTop
				procSetWindowPos.Call(
					hwnd,
					0,
					uintptr(x),
					uintptr(y),
					0, 0,
					swpNoSize|swpNoZOrder|swpNoActivate,
				)
				sess.enqueueHoverPos(pt)
			}
		}
		return 0
	}

	ret, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
	return ret
}

func isPrimaryMouseButtonDown() bool {
	vk := uintptr(vkLButton)
	if swapped, _, _ := procGetSystemMetrics.Call(smSwapButton); swapped != 0 {
		vk = vkRButton
	}
	state, _, _ := procGetAsyncKeyState.Call(vk)
	return (uint16(state) & 0x8000) != 0
}

// calcGhostPillMetrics 按窗口 DPI 计算幽灵胶囊画布尺寸、阴影边距与抓取偏移（物理像素）。
func calcGhostPillMetrics(info TabDragStart, dpi uint32) ghostPillMetrics {
	if dpi == 0 {
		dpi = 96
	}
	pillW := info.TabWidth
	if pillW <= 0 {
		pillW = tabGhostDefaultCSSWidth
	}
	pillW = clampInt(pillW, tabGhostMinCSSWidth, tabGhostMaxCSSWidth)
	grabX := clampInt(info.GrabOffsetX, 0, pillW)
	grabY := clampInt(info.GrabOffsetY, 0, tabGhostPillCSSHeight)

	return ghostPillMetrics{
		dpi:         dpi,
		scale:       float32(dpi) / 96.0,
		pillWCSS:    pillW,
		pillHCSS:    tabGhostPillCSSHeight,
		padLeftCSS:  tabGhostPadLeftCSS,
		padRightCSS: tabGhostPadRightCSS,
		padTopCSS:   tabGhostPadTopCSS,
		padBotCSS:   tabGhostPadBottomCSS,
		physGrabX:   cssToPhysPx(grabX, dpi),
		physGrabY:   cssToPhysPx(grabY, dpi),
		physPadLeft: cssToPhysPx(tabGhostPadLeftCSS, dpi),
		physPadTop:  cssToPhysPx(tabGhostPadTopCSS, dpi),
		canvasW:     cssToPhysPx(pillW+tabGhostPadLeftCSS+tabGhostPadRightCSS, dpi),
		canvasH:     cssToPhysPx(tabGhostPillCSSHeight+tabGhostPadTopCSS+tabGhostPadBottomCSS, dpi),
	}
}

func clampInt(v, minVal, maxVal int) int {
	if v < minVal {
		return minVal
	}
	if v > maxVal {
		return maxVal
	}
	return v
}

func acquireTabDragGdiplus() error {
	tabGdiplusMu.Lock()
	defer tabGdiplusMu.Unlock()
	if tabGdiplusRefs > 0 {
		tabGdiplusRefs++
		return nil
	}
	in := gdiplusStartupInput{GdiplusVersion: 1}
	var token uintptr
	st, _, _ := procGdiplusStartup.Call(
		uintptr(unsafe.Pointer(&token)),
		uintptr(unsafe.Pointer(&in)),
		0,
	)
	if st != 0 {
		return fmt.Errorf("初始化 GDI+ 失败 (status=%d)", st)
	}
	tabGdiplusToken = token
	tabGdiplusRefs = 1
	return nil
}

func releaseTabDragGdiplus() {
	tabGdiplusMu.Lock()
	defer tabGdiplusMu.Unlock()
	if tabGdiplusRefs <= 0 {
		return
	}
	tabGdiplusRefs--
	if tabGdiplusRefs == 0 && tabGdiplusToken != 0 {
		procGdiplusShutdown.Call(tabGdiplusToken)
		tabGdiplusToken = 0
	}
}

// applyGhostPillSurface 离屏渲染 32 位预乘 ARGB 幽灵胶囊并提交至 UpdateLayeredWindow，随后立即释放 GDI 句柄。
func applyGhostPillSurface(hwnd uintptr, info TabDragStart, metrics ghostPillMetrics) error {
	surface, err := renderGhostPillDIB(info, metrics)
	if err != nil {
		return err
	}
	defer surface.close()

	sz := winSize{CX: surface.width, CY: surface.height}
	srcPt := winPoint{X: 0, Y: 0}
	blend := blendFunction{
		BlendOp:             acSrcOver,
		BlendFlags:          0,
		SourceConstantAlpha: 255,
		AlphaFormat:         acSrcAlpha,
	}
	ok, _, ulwErr := procUpdateLayeredWindow.Call(
		hwnd,
		0,
		0,
		uintptr(unsafe.Pointer(&sz)),
		surface.memDC,
		uintptr(unsafe.Pointer(&srcPt)),
		0,
		uintptr(unsafe.Pointer(&blend)),
		ulwAlpha,
	)
	if ok == 0 {
		return fmt.Errorf("提交幽灵标签分层位图失败: %w", ulwErr)
	}
	return nil
}

// renderGhostPillDIB 绘制纸墨风圆角幽灵标签（约 92% 不透明度、柔和投影、主题描边、强调条/未保存圆点与抗锯齿截断标题）。
func renderGhostPillDIB(info TabDragStart, metrics ghostPillMetrics) (*ghostPillSurface, error) {
	if metrics.canvasW <= 0 || metrics.canvasH <= 0 {
		return nil, errors.New("无效的幽灵标签画布尺寸")
	}
	if err := acquireTabDragGdiplus(); err != nil {
		return nil, err
	}
	defer releaseTabDragGdiplus()

	memDC, _, err := procCreateCompatibleDC.Call(0)
	if memDC == 0 {
		return nil, fmt.Errorf("创建离屏内存 DC 失败: %w", err)
	}

	bi := bitmapInfo{
		Header: bitmapInfoHeader{
			Size:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
			Width:       metrics.canvasW,
			Height:      -metrics.canvasH,
			Planes:      1,
			BitCount:    32,
			Compression: biRGB,
		},
	}
	var bits unsafe.Pointer
	dib, _, dibErr := procCreateDIBSection.Call(
		memDC,
		uintptr(unsafe.Pointer(&bi)),
		dibRGBColors,
		uintptr(unsafe.Pointer(&bits)),
		0,
		0,
	)
	if dib == 0 || bits == nil {
		procDeleteDC.Call(memDC)
		return nil, fmt.Errorf("创建幽灵标签 DIB 失败: %w", dibErr)
	}
	oldBmp, _, _ := procSelectObject.Call(memDC, dib)

	surface := &ghostPillSurface{
		memDC:  memDC,
		dib:    dib,
		oldBmp: oldBmp,
		width:  metrics.canvasW,
		height: metrics.canvasH,
		pixels: unsafe.Slice((*byte)(bits), int(metrics.canvasW)*int(metrics.canvasH)*4),
	}

	var gdipBmp uintptr
	st, _, _ := procGdipCreateBitmapFromScan0.Call(
		uintptr(metrics.canvasW),
		uintptr(metrics.canvasH),
		uintptr(metrics.canvasW*4),
		pixelFormat32bppPARGB,
		uintptr(bits),
		uintptr(unsafe.Pointer(&gdipBmp)),
	)
	if st != 0 || gdipBmp == 0 {
		surface.close()
		return nil, fmt.Errorf("绑定 GDI+ 预乘位图失败 (status=%d)", st)
	}

	var graphics uintptr
	st, _, _ = procGdipGetImageGraphicsCtx.Call(gdipBmp, uintptr(unsafe.Pointer(&graphics)))
	if st != 0 || graphics == 0 {
		procGdipDisposeImage.Call(gdipBmp)
		surface.close()
		return nil, fmt.Errorf("创建 GDI+ 画布失败 (status=%d)", st)
	}

	procGdipSetSmoothingMode.Call(graphics, smoothingModeAntiAlias)
	procGdipSetPixelOffsetMode.Call(graphics, pixelOffsetHighQuality)
	procGdipSetTextRenderingHint.Call(graphics, textHintAntiAliasFit)
	procGdipGraphicsClear.Call(graphics, 0x00000000)

	paper := parseCSSColor(info.PaperHex, rgbColor{R: 0xf3, G: 0xf6, B: 0xf1})
	ink := parseCSSColor(info.InkHex, rgbColor{R: 0x1c, G: 0x1e, B: 0x1c})
	accent := parseCSSColor(info.AccentHex, rgbColor{R: 0xb5, G: 0x40, B: 0x2f})

	s := metrics.scale
	px := float32(metrics.padLeftCSS) * s
	py := float32(metrics.padTopCSS) * s
	pw := float32(metrics.pillWCSS) * s
	ph := float32(metrics.pillHCSS) * s
	radius := float32(8.0) * s

	// 1. 多层柔和下落投影。
	shadowLayers := []struct {
		spread float32
		dy     float32
		alpha  byte
	}{
		{5.5, 5.0, 9},
		{4.0, 4.0, 12},
		{2.5, 3.0, 16},
		{1.2, 2.0, 20},
		{0.3, 1.0, 24},
	}
	for _, layer := range shadowLayers {
		sp := layer.spread * s
		dy := layer.dy * s
		gdipFillRoundedRectPx(graphics, px-sp, py+dy-sp*0.35, pw+sp*2, ph+sp*1.5, radius+sp*0.55, makeARGB(layer.alpha, 0, 0, 0))
	}

	// 2. 纸色胶囊主体（约 92% 透明度）。
	gdipFillRoundedRectPx(graphics, px, py, pw, ph, radius, makeARGB(tabGhostPillAlpha, paper.R, paper.G, paper.B))

	// 3. 顶部主题强调细条。
	barInset := float32(10.0) * s
	barH := float32(2.5) * s
	if barH < 2 {
		barH = 2
	}
	if pw > barInset*2+4 {
		gdipFillRoundedRectPx(graphics, px+barInset, py+float32(1.2)*s, pw-barInset*2, barH, barH/2, makeARGB(220, accent.R, accent.G, accent.B))
	}

	// 4. 细腻内描边（混合墨色与强调色，兼顾浅深色桌面壁纸辨识度）。
	strokeW := s
	if strokeW < 1 {
		strokeW = 1
	}
	borderColor := blendRGB(ink, accent, 0.25)
	gdipStrokeRoundedRectInsetPx(graphics, px, py, pw, ph, radius, strokeW, makeARGB(72, borderColor.R, borderColor.G, borderColor.B))

	// 5. 未保存圆点。
	rightTextPad := float32(12.0) * s
	if info.Dirty {
		dotR := float32(3.5) * s
		dotCX := px + pw - float32(14.0)*s
		dotCY := py + ph/2 + float32(0.5)*s
		gdipFillRoundedRectPx(graphics, dotCX-dotR, dotCY-dotR, dotR*2, dotR*2, dotR, makeARGB(242, accent.R, accent.G, accent.B))
		rightTextPad = float32(26.0) * s
	}

	// 6. 抗锯齿截断标题文本。
	title := strings.TrimSpace(info.Title)
	if title == "" {
		title = "未命名"
	}
	leftTextPad := float32(12.0) * s
	textW := pw - leftTextPad - rightTextPad
	if textW > 8 {
		textRect := gpRectF{
			X: px + leftTextPad,
			Y: py + float32(2.0)*s,
			W: textW,
			H: ph - float32(2.0)*s,
		}
		gdipDrawTitleText(graphics, memDC, title, textRect, float32(13.0)*s, makeARGB(246, ink.R, ink.G, ink.B))
	}

	procGdipDeleteGraphics.Call(graphics)
	procGdipDisposeImage.Call(gdipBmp)
	procGdiFlush.Call()

	// 确保每个像素严格满足 UpdateLayeredWindow 的预乘 Alpha 约束（B/G/R <= A）。
	clampPremultipliedBGRA(surface.pixels)
	return surface, nil
}

func (s *ghostPillSurface) close() {
	if s == nil {
		return
	}
	if s.memDC != 0 {
		if s.oldBmp != 0 {
			procSelectObject.Call(s.memDC, s.oldBmp)
			s.oldBmp = 0
		}
		if s.dib != 0 {
			procDeleteObject.Call(s.dib)
			s.dib = 0
		}
		procDeleteDC.Call(s.memDC)
		s.memDC = 0
	}
	s.pixels = nil
}

func clampPremultipliedBGRA(pixels []byte) {
	for i := 0; i+3 < len(pixels); i += 4 {
		a := pixels[i+3]
		if pixels[i] > a {
			pixels[i] = a
		}
		if pixels[i+1] > a {
			pixels[i+1] = a
		}
		if pixels[i+2] > a {
			pixels[i+2] = a
		}
	}
}

func makeARGB(a, r, g, b byte) uint32 {
	return uint32(a)<<24 | uint32(r)<<16 | uint32(g)<<8 | uint32(b)
}

func blendRGB(a, b rgbColor, t float64) rgbColor {
	mix := func(c1, c2 byte) byte {
		v := math.Round(float64(c1)*(1-t) + float64(c2)*t)
		if v < 0 {
			return 0
		}
		if v > 255 {
			return 255
		}
		return byte(v)
	}
	return rgbColor{
		R: mix(a.R, b.R),
		G: mix(a.G, b.G),
		B: mix(a.B, b.B),
	}
}

// parseCSSColor 解析 #RGB / #RRGGBB / #RRGGBBAA 与 rgb()/rgba() 颜色串，无效时返回回退色。
func parseCSSColor(raw string, fallback rgbColor) rgbColor {
	s := strings.TrimSpace(raw)
	if s == "" {
		return fallback
	}
	if strings.HasPrefix(s, "#") {
		hexStr := s[1:]
		switch len(hexStr) {
		case 3, 4:
			r, errR := strconv.ParseUint(strings.Repeat(hexStr[0:1], 2), 16, 8)
			g, errG := strconv.ParseUint(strings.Repeat(hexStr[1:2], 2), 16, 8)
			b, errB := strconv.ParseUint(strings.Repeat(hexStr[2:3], 2), 16, 8)
			if errR == nil && errG == nil && errB == nil {
				return rgbColor{R: byte(r), G: byte(g), B: byte(b)}
			}
		case 6, 8:
			r, errR := strconv.ParseUint(hexStr[0:2], 16, 8)
			g, errG := strconv.ParseUint(hexStr[2:4], 16, 8)
			b, errB := strconv.ParseUint(hexStr[4:6], 16, 8)
			if errR == nil && errG == nil && errB == nil {
				return rgbColor{R: byte(r), G: byte(g), B: byte(b)}
			}
		}
		return fallback
	}

	lower := strings.ToLower(s)
	if (strings.HasPrefix(lower, "rgb(") || strings.HasPrefix(lower, "rgba(")) && strings.HasSuffix(lower, ")") {
		openIdx := strings.IndexByte(lower, '(')
		inner := lower[openIdx+1 : len(lower)-1]
		inner = strings.ReplaceAll(inner, "/", " ")
		inner = strings.ReplaceAll(inner, ",", " ")
		parts := strings.Fields(inner)
		if len(parts) >= 3 {
			parseComp := func(tok string) (byte, bool) {
				if strings.HasSuffix(tok, "%") {
					pct, err := strconv.ParseFloat(strings.TrimSuffix(tok, "%"), 64)
					if err != nil {
						return 0, false
					}
					v := math.Round(pct * 2.55)
					return byte(clampInt(int(v), 0, 255)), true
				}
				val, err := strconv.ParseFloat(tok, 64)
				if err != nil {
					return 0, false
				}
				return byte(clampInt(int(math.Round(val)), 0, 255)), true
			}
			r, okR := parseComp(parts[0])
			g, okG := parseComp(parts[1])
			b, okB := parseComp(parts[2])
			if okR && okG && okB {
				return rgbColor{R: r, G: g, B: b}
			}
		}
	}
	return fallback
}

func gdipFillPath(graphics, path uintptr, argb uint32) {
	if graphics == 0 || path == 0 {
		return
	}
	var brush uintptr
	st, _, _ := procGdipCreateSolidFill.Call(uintptr(argb), uintptr(unsafe.Pointer(&brush)))
	if st != 0 || brush == 0 {
		return
	}
	defer procGdipDeleteBrush.Call(brush)
	procGdipFillPath.Call(graphics, brush, path)
}

func gdipAddRoundedRectFigure(path uintptr, x, y, w, h, r float32) {
	if w <= 0 || h <= 0 {
		return
	}
	maxR := w / 2
	if h/2 < maxR {
		maxR = h / 2
	}
	if r < 0 {
		r = 0
	}
	if r > maxR {
		r = maxR
	}

	procGdipStartPathFigure.Call(path)
	if r < 0.01 {
		pts := [4]gpPointF{
			{X: x, Y: y},
			{X: x + w, Y: y},
			{X: x + w, Y: y + h},
			{X: x, Y: y + h},
		}
		procGdipAddPathLine2.Call(path, uintptr(unsafe.Pointer(&pts[0])), uintptr(len(pts)))
		procGdipClosePathFigure.Call(path)
		return
	}

	k := r * bezierCircleKappa
	x0, y0 := x, y
	x1, y1 := x+w, y+h

	topRight := [4]gpPointF{
		{X: x1 - r, Y: y0},
		{X: x1 - r + k, Y: y0},
		{X: x1, Y: y0 + r - k},
		{X: x1, Y: y0 + r},
	}
	bottomRight := [4]gpPointF{
		{X: x1, Y: y1 - r},
		{X: x1, Y: y1 - r + k},
		{X: x1 - r + k, Y: y1},
		{X: x1 - r, Y: y1},
	}
	bottomLeft := [4]gpPointF{
		{X: x0 + r, Y: y1},
		{X: x0 + r - k, Y: y1},
		{X: x0, Y: y1 - r + k},
		{X: x0, Y: y1 - r},
	}
	topLeft := [4]gpPointF{
		{X: x0, Y: y0 + r},
		{X: x0, Y: y0 + r - k},
		{X: x0 + r - k, Y: y0},
		{X: x0 + r, Y: y0},
	}

	procGdipAddPathBeziers.Call(path, uintptr(unsafe.Pointer(&topRight[0])), 4)
	procGdipAddPathBeziers.Call(path, uintptr(unsafe.Pointer(&bottomRight[0])), 4)
	procGdipAddPathBeziers.Call(path, uintptr(unsafe.Pointer(&bottomLeft[0])), 4)
	procGdipAddPathBeziers.Call(path, uintptr(unsafe.Pointer(&topLeft[0])), 4)
	procGdipClosePathFigure.Call(path)
}

func gdipFillRoundedRectPx(graphics uintptr, x, y, w, h, r float32, argb uint32) {
	var path uintptr
	st, _, _ := procGdipCreatePath.Call(fillModeWinding, uintptr(unsafe.Pointer(&path)))
	if st != 0 || path == 0 {
		return
	}
	defer procGdipDeletePath.Call(path)
	gdipAddRoundedRectFigure(path, x, y, w, h, r)
	gdipFillPath(graphics, path, argb)
}

func gdipStrokeRoundedRectInsetPx(graphics uintptr, x, y, w, h, r, strokeW float32, argb uint32) {
	if strokeW <= 0 || w <= strokeW*2 || h <= strokeW*2 {
		return
	}
	var path uintptr
	st, _, _ := procGdipCreatePath.Call(fillModeAlternate, uintptr(unsafe.Pointer(&path)))
	if st != 0 || path == 0 {
		return
	}
	defer procGdipDeletePath.Call(path)

	gdipAddRoundedRectFigure(path, x, y, w, h, r)
	innerR := r - strokeW
	if innerR < 0 {
		innerR = 0
	}
	gdipAddRoundedRectFigure(path, x+strokeW, y+strokeW, w-strokeW*2, h-strokeW*2, innerR)
	gdipFillPath(graphics, path, argb)
}

func gdipCreateTitleFont(memDC uintptr, sizePx float32) uintptr {
	px := int32(math.Round(float64(sizePx)))
	if px < 9 {
		px = 9
	}
	for _, family := range []string{"Microsoft YaHei UI", "Segoe UI"} {
		var lf logFontW
		lf.Height = -px
		lf.Weight = fwMedium
		lf.CharSet = defaultCharset
		lf.OutPrecision = outTTOnlyPrecis
		lf.ClipPrecision = clipDefaultPrec
		lf.Quality = antialiasedQuality
		lf.PitchAndFamily = defaultPitch
		if nameU16, err := windows.UTF16FromString(family); err == nil {
			copy(lf.FaceName[:], nameU16)
		}
		var font uintptr
		st, _, _ := procGdipCreateFontFromLogfontW.Call(
			memDC,
			uintptr(unsafe.Pointer(&lf)),
			uintptr(unsafe.Pointer(&font)),
		)
		if st == 0 && font != 0 {
			return font
		}
	}
	return 0
}

func gdipCreateNoWrapFormat() uintptr {
	var base uintptr
	st, _, _ := procGdipStringFormatTypo.Call(uintptr(unsafe.Pointer(&base)))
	if st == 0 && base != 0 {
		var cloned uintptr
		st, _, _ = procGdipCloneStringFormat.Call(base, uintptr(unsafe.Pointer(&cloned)))
		if st == 0 && cloned != 0 {
			var cur uint32
			procGdipGetStringFormatFlags.Call(cloned, uintptr(unsafe.Pointer(&cur)))
			procGdipSetStringFormatFlags.Call(cloned, uintptr(cur)|stringFormatFlagsNoWrap)
			return cloned
		}
	}
	var sf uintptr
	st, _, _ = procGdipCreateStringFormat.Call(stringFormatFlagsNoWrap, 0, uintptr(unsafe.Pointer(&sf)))
	if st != 0 {
		return 0
	}
	return sf
}

func gdipDrawTitleText(graphics, memDC uintptr, title string, rect gpRectF, sizePx float32, argb uint32) {
	font := gdipCreateTitleFont(memDC, sizePx)
	if font == 0 {
		return
	}
	defer procGdipDeleteFont.Call(font)

	sf := gdipCreateNoWrapFormat()
	if sf == 0 {
		return
	}
	defer procGdipDeleteStringFormat.Call(sf)

	procGdipSetStringFormatAlign.Call(sf, stringAlignmentNear)
	procGdipSetStringFormatLineAlg.Call(sf, stringAlignmentCenter)
	procGdipSetStringFormatTrim.Call(sf, stringTrimEllipsisChar)

	var brush uintptr
	st, _, _ := procGdipCreateSolidFill.Call(uintptr(argb), uintptr(unsafe.Pointer(&brush)))
	if st != 0 || brush == 0 {
		return
	}
	defer procGdipDeleteBrush.Call(brush)

	u16 := windows.StringToUTF16(title)
	charLen := len(u16) - 1
	if charLen <= 0 {
		return
	}
	procGdipDrawString.Call(
		graphics,
		uintptr(unsafe.Pointer(&u16[0])),
		uintptr(int32(charLen)),
		font,
		uintptr(unsafe.Pointer(&rect)),
		sf,
		brush,
	)
}
