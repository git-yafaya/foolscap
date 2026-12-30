//go:build windows

// 本文件测试 Windows 标签页脱离拖拽的色彩解析、DPI 几何换算、分层幽灵胶囊渲染、Z 序命中、WM_COPYDATA 子类化与 EndTabDrag 落地路径。
package desktop

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestTabDragColorAndDPIGeometry(t *testing.T) {
	fallback := rgbColor{R: 0x11, G: 0x22, B: 0x33}
	cases := []struct {
		raw  string
		want rgbColor
	}{
		{"#f3f6f1", rgbColor{0xf3, 0xf6, 0xf1}},
		{" #B5402F ", rgbColor{0xb5, 0x40, 0x2f}},
		{"#abc", rgbColor{0xaa, 0xbb, 0xcc}},
		{"#12345680", rgbColor{0x12, 0x34, 0x56}},
		{"rgb(243, 246, 241)", rgbColor{243, 246, 241}},
		{"rgba(28, 30, 28, 0.92)", rgbColor{28, 30, 28}},
		{"rgb(181 64 47 / 85%)", rgbColor{181, 64, 47}},
		{"", fallback},
		{"not-a-color", fallback},
		{"#12", fallback},
	}
	for _, tc := range cases {
		if got := parseCSSColor(tc.raw, fallback); got != tc.want {
			t.Fatalf("parseCSSColor(%q) = %+v, want %+v", tc.raw, got, tc.want)
		}
	}

	// 96 / 120 (125%) / 144 (150%) / 192 (200%) DPI 物理 <-> CSS 像素换算。
	if got := physToCSSPx(300, 96); got != 300 {
		t.Fatalf("physToCSSPx(300, 96) = %d, want 300", got)
	}
	if got := physToCSSPx(300, 144); got != 200 {
		t.Fatalf("physToCSSPx(300, 144) = %d, want 200", got)
	}
	if got := physToCSSPx(375, 120); got != 300 {
		t.Fatalf("physToCSSPx(375, 120) = %d, want 300", got)
	}
	if got := physToCSSPx(400, 192); got != 200 {
		t.Fatalf("physToCSSPx(400, 192) = %d, want 200", got)
	}
	if got := cssToPhysPx(160, 144); got != 240 {
		t.Fatalf("cssToPhysPx(160, 144) = %d, want 240", got)
	}

	// 幽灵胶囊尺寸夹紧（120..240 CSS px）与 DPI 缩放。
	mSmall := calcGhostPillMetrics(TabDragStart{TabWidth: 40, GrabOffsetX: -10, GrabOffsetY: 99}, 144)
	if mSmall.pillWCSS != tabGhostMinCSSWidth || mSmall.physGrabX != 0 || mSmall.physGrabY != cssToPhysPx(tabGhostPillCSSHeight, 144) {
		t.Fatalf("unexpected clamped small metrics: %+v", mSmall)
	}
	mLarge := calcGhostPillMetrics(TabDragStart{TabWidth: 500, GrabOffsetX: 120, GrabOffsetY: 18}, 144)
	if mLarge.pillWCSS != tabGhostMaxCSSWidth || mLarge.physGrabX != 180 || mLarge.physGrabY != 27 {
		t.Fatalf("unexpected clamped large metrics: %+v", mLarge)
	}
	mDefault := calcGhostPillMetrics(TabDragStart{TabWidth: 0, GrabOffsetX: 50, GrabOffsetY: 10}, 96)
	if mDefault.pillWCSS != tabGhostDefaultCSSWidth || mDefault.canvasW != tabGhostDefaultCSSWidth+tabGhostPadLeftCSS+tabGhostPadRightCSS {
		t.Fatalf("unexpected default metrics: %+v", mDefault)
	}
}

func TestIsPointInTabDropBandAcrossDPIAndMonitors(t *testing.T) {
	// 100% DPI 正常窗口 [100, 50, 1100, 750]，顶部接收带高度 58px，右侧排除 138px（X < 962）。
	frame96 := winRect{Left: 100, Top: 50, Right: 1100, Bottom: 750}
	if !isPointInTabDropBand(winPoint{X: 100, Y: 50}, frame96, 96) {
		t.Fatal("top-left edge should be inside drop band")
	}
	if !isPointInTabDropBand(winPoint{X: 961, Y: 108}, frame96, 96) {
		t.Fatal("just left of window controls and at bottom of 58px band should be inside")
	}
	if isPointInTabDropBand(winPoint{X: 962, Y: 70}, frame96, 96) {
		t.Fatal("window controls area (rightmost 138px) must be excluded")
	}
	if isPointInTabDropBand(winPoint{X: 300, Y: 109}, frame96, 96) {
		t.Fatal("below 58px drop band must be excluded")
	}
	if isPointInTabDropBand(winPoint{X: 300, Y: 49}, frame96, 96) {
		t.Fatal("above window top must be excluded")
	}

	// 150% DPI（144）：bandH = 87px, controlsW = 207px。
	frame144 := winRect{Left: -1500, Top: 20, Right: -300, Bottom: 900}
	if !isPointInTabDropBand(winPoint{X: -508, Y: 107}, frame144, 144) {
		t.Fatal("negative-monitor 150% DPI point inside band should match")
	}
	if isPointInTabDropBand(winPoint{X: -507, Y: 60}, frame144, 144) {
		t.Fatal("negative-monitor 150% DPI point inside 207px controls must be excluded")
	}
	if isPointInTabDropBand(winPoint{X: -900, Y: 108}, frame144, 144) {
		t.Fatal("negative-monitor 150% DPI point below 87px band must be excluded")
	}

	// 极窄窗口（宽度 <= 138*dpi/96）时不再扣除右侧按钮区，保持整个顶部带可接收。
	narrow := winRect{Left: 0, Top: 0, Right: 120, Bottom: 200}
	if !isPointInTabDropBand(winPoint{X: 110, Y: 20}, narrow, 96) {
		t.Fatal("narrow window should keep full width in drop band")
	}
}

func TestRenderGhostPillDIBPremultipliedARGBAndVisuals(t *testing.T) {
	cases := []struct {
		name string
		info TabDragStart
		dpi  uint32
	}{
		{
			name: "light_clean_96dpi",
			info: TabDragStart{
				Title:       "项目规划与开发说明文档.md",
				Dirty:       false,
				GrabOffsetX: 60,
				GrabOffsetY: 16,
				TabWidth:    180,
				PaperHex:    "#f3f6f1",
				InkHex:      "#1c1e1c",
				AccentHex:   "#b5402f",
			},
			dpi: 96,
		},
		{
			name: "dark_dirty_144dpi_rgb",
			info: TabDragStart{
				Title:       "notes-draft.txt",
				Dirty:       true,
				GrabOffsetX: 80,
				GrabOffsetY: 18,
				TabWidth:    200,
				PaperHex:    "rgb(30, 32, 30)",
				InkHex:      "rgb(235, 238, 233)",
				AccentHex:   "#d47a5e",
			},
			dpi: 144,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			metrics := calcGhostPillMetrics(tc.info, tc.dpi)
			surface, err := renderGhostPillDIB(tc.info, metrics)
			if err != nil {
				t.Fatalf("renderGhostPillDIB failed: %v", err)
			}
			defer surface.close()

			if surface.width != metrics.canvasW || surface.height != metrics.canvasH {
				t.Fatalf("surface size = %dx%d, want %dx%d", surface.width, surface.height, metrics.canvasW, metrics.canvasH)
			}

			// 校验全部像素严格满足 UpdateLayeredWindow 预乘 Alpha 约束（B/G/R <= A）。
			for i := 0; i+3 < len(surface.pixels); i += 4 {
				b, g, r, a := surface.pixels[i], surface.pixels[i+1], surface.pixels[i+2], surface.pixels[i+3]
				if b > a || g > a || r > a {
					t.Fatalf("non-premultiplied pixel at byte %d: BGRA=(%d,%d,%d,%d)", i, b, g, r, a)
				}
			}

			pixelAt := func(x, y int32) (b, g, r, a byte) {
				idx := (int(y)*int(surface.width) + int(x)) * 4
				return surface.pixels[idx], surface.pixels[idx+1], surface.pixels[idx+2], surface.pixels[idx+3]
			}

			// 左上角阴影外边缘必须全透明。
			if _, _, _, a := pixelAt(0, 0); a != 0 {
				t.Fatalf("top-left outer corner alpha = %d, want 0", a)
			}

			// 胶囊中心区域应具有约 92% 不透明度。
			centerX := metrics.physPadLeft + cssToPhysPx(metrics.pillWCSS/2, tc.dpi)
			centerY := metrics.physPadTop + cssToPhysPx(metrics.pillHCSS/2, tc.dpi)
			if _, _, _, a := pixelAt(centerX, centerY); a < 210 {
				t.Fatalf("pill interior alpha = %d, want >= 210", a)
			}

			// 胶囊正下方投影区域应存在柔和半透明阴影像素。
			shadowY := metrics.physPadTop + cssToPhysPx(metrics.pillHCSS+3, tc.dpi)
			if shadowY < surface.height {
				if _, _, _, a := pixelAt(centerX, shadowY); a == 0 || a > 160 {
					t.Fatalf("shadow pixel alpha at (%d,%d) = %d, want in (0, 160]", centerX, shadowY, a)
				}
			}

			// 文本区域内应存在明显非背景墨色像素（确认抗锯齿文字实际落盘绘制）。
			paper := parseCSSColor(tc.info.PaperHex, rgbColor{0xf3, 0xf6, 0xf1})
			textPixels := 0
			xStart := metrics.physPadLeft + cssToPhysPx(12, tc.dpi)
			xEnd := metrics.physPadLeft + cssToPhysPx(metrics.pillWCSS-28, tc.dpi)
			yStart := metrics.physPadTop + cssToPhysPx(8, tc.dpi)
			yEnd := metrics.physPadTop + cssToPhysPx(metrics.pillHCSS-8, tc.dpi)
			for y := yStart; y < yEnd; y++ {
				for x := xStart; x < xEnd; x++ {
					b, g, r, a := pixelAt(x, y)
					if a == 0 {
						continue
					}
					// 反预乘并与纸色比较。
					ur := int(r) * 255 / int(a)
					ug := int(g) * 255 / int(a)
					ub := int(b) * 255 / int(a)
					diff := absInt(ur-int(paper.R)) + absInt(ug-int(paper.G)) + absInt(ub-int(paper.B))
					if diff > 90 {
						textPixels++
					}
				}
			}
			if textPixels < 15 {
				t.Fatalf("expected rendered antialiased title pixels > 15, got %d", textPixels)
			}
		})
	}
}

func TestGhostPillLifecycleAndWindowFromPointPassThrough(t *testing.T) {
	app := NewApp(nil)
	if err := app.StartTabDrag(TabDragStart{
		Title:       "测试文档.md",
		Dirty:       true,
		GrabOffsetX: 48,
		GrabOffsetY: 16,
		TabWidth:    170,
		PaperHex:    "#f3f6f1",
		InkHex:      "#1c1e1c",
		AccentHex:   "#b5402f",
	}); err != nil {
		t.Fatalf("StartTabDrag failed: %v", err)
	}

	app.tabDragMu.Lock()
	sess := app.tabDragSession
	app.tabDragMu.Unlock()
	if sess == nil || sess.ghostHwnd == 0 || !isWindowValid(sess.ghostHwnd) {
		t.Fatalf("expected valid ghost layered window after StartTabDrag, sess=%+v", sess)
	}
	ghostHwnd := sess.ghostHwnd

	// 切换脱离与归位应安全不阻塞，并可反复切换。
	if _, err := app.SetTabDragDetached(true); err != nil {
		t.Fatalf("SetTabDragDetached(true) failed: %v", err)
	}
	if target, err := app.SetTabDragDetached(false); err != nil || target == nil || target.HasTarget {
		t.Fatalf("SetTabDragDetached(false) = (%+v, %v), want HasTarget=false", target, err)
	}

	// Cancel 结束拖拽后必须销毁幽灵窗口并释放会话。
	res, err := app.EndTabDrag(TabDragEndRequest{Detached: true, Cancel: true})
	if err != nil || res == nil || res.Action != tabDragActionNone {
		t.Fatalf("EndTabDrag(cancel) = (%+v, %v), want action=none", res, err)
	}
	if isWindowValid(ghostHwnd) {
		t.Fatalf("expected ghost HWND 0x%x to be destroyed after EndTabDrag", ghostHwnd)
	}
}

func TestSubclassWMCopyDataValidationAndPreferencePropSync(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// 启动独立 GUI 线程承载两个真实 Win32 窗口（源窗口 + 目标窗口），用于端到端测试 SetPropW / SetWindowSubclass / WM_COPYDATA。
	type testWindowPair struct {
		sourceHwnd uintptr
		targetHwnd uintptr
		quit       func()
	}
	createPair := func() testWindowPair {
		t.Helper()
		ready := make(chan [2]uintptr, 1)
		done := make(chan struct{})

		go func() {
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			defer close(done)

			className := "FoolscapTabDragTestHost"
			classPtr, _ := windows.UTF16PtrFromString(className)
			hInst, _, _ := procGetModuleHandleW.Call(0)
			cb := syscall.NewCallback(func(hwnd, msg, wParam, lParam uintptr) uintptr {
				if uint32(msg) == wmGhostQuit {
					procPostQuitMessage.Call(0)
					return 0
				}
				ret, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
				return ret
			})
			wc := wndClassExW{
				Size:      uint32(unsafe.Sizeof(wndClassExW{})),
				WndProc:   cb,
				Instance:  hInst,
				ClassName: classPtr,
			}
			procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

			titlePtr, _ := windows.UTF16PtrFromString("host")
			src, _, _ := procCreateWindowExW.Call(0, uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(titlePtr)), wsPopup, 0, 0, 300, 120, 0, 0, hInst, 0)
			dst, _, _ := procCreateWindowExW.Call(0, uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(titlePtr)), wsPopup, 0, 0, 300, 120, 0, 0, hInst, 0)
			ready <- [2]uintptr{src, dst}

			var msg winMsg
			for {
				ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
				if int32(ret) <= 0 {
					break
				}
				procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
				procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
			}
			if isWindowValid(src) {
				procDestroyWindow.Call(src)
			}
			if isWindowValid(dst) {
				procDestroyWindow.Call(dst)
			}
		}()

		hwnds := <-ready
		if hwnds[0] == 0 || hwnds[1] == 0 {
			t.Fatalf("failed to create test Win32 windows: %+v", hwnds)
		}
		return testWindowPair{
			sourceHwnd: hwnds[0],
			targetHwnd: hwnds[1],
			quit: func() {
				procPostMessageW.Call(hwnds[1], wmGhostQuit, 0, 0)
				<-done
			},
		}
	}

	pair := createPair()
	defer pair.quit()

	var eventsMu sync.Mutex
	type emittedEvent struct {
		name    string
		payload map[string]any
	}
	var events []emittedEvent

	targetApp := NewApp(nil)
	targetApp.dataDir = dataDir
	targetApp.frontendReady = true
	targetApp.emitEventFn = func(_ context.Context, name string, data ...interface{}) {
		eventsMu.Lock()
		defer eventsMu.Unlock()
		var p map[string]any
		if len(data) == 1 {
			p, _ = data[0].(map[string]any)
		}
		events = append(events, emittedEvent{name: name, payload: p})
	}

	if !targetApp.attachTabDragWindowToHwnd(pair.targetHwnd) {
		t.Fatal("attachTabDragWindowToHwnd failed")
	}

	initPropNames()
	if got := getWindowPropUint(pair.targetHwnd, propMarkerU16); got != 1 {
		t.Fatalf("FoolscapWindowMarker = %d, want 1", got)
	}
	if got := getWindowPropUint(pair.targetHwnd, propMultiTabU16); got != 1 {
		t.Fatalf("FoolscapMultiTab = %d, want 1", got)
	}
	if got := getWindowPropUint(pair.targetHwnd, propClosingU16); got != 0 {
		t.Fatalf("FoolscapClosing = %d, want 0", got)
	}

	// 1. 真实 WM_COPYDATA hover / leave。
	if !sendTabDragIPC(pair.targetHwnd, pair.sourceHwnd, tabDragIPCMessage{Op: tabDragOpHover, ClientX: 215}) {
		t.Fatal("WM_COPYDATA hover should be accepted")
	}
	if !sendTabDragIPC(pair.targetHwnd, pair.sourceHwnd, tabDragIPCMessage{Op: tabDragOpLeave}) {
		t.Fatal("WM_COPYDATA leave should be accepted")
	}

	// 2. 真实 WM_COPYDATA drop（先写入合法 handoff 文件，接收端非破坏性读取）。
	draftText := `{"name":"跨窗停靠.md","text":"hello"}`
	token, handoffPath, err := targetApp.writeHandoffDraft(draftText)
	if err != nil {
		t.Fatalf("writeHandoffDraft failed: %v", err)
	}
	if !sendTabDragIPC(pair.targetHwnd, pair.sourceHwnd, tabDragIPCMessage{Op: tabDragOpDrop, Token: token, ClientX: 180}) {
		t.Fatal("WM_COPYDATA drop with valid handoff should return TAB_DROP_ACCEPTED")
	}
	if _, statErr := os.Stat(handoffPath); statErr != nil {
		t.Fatalf("receiver must read handoff non-destructively until AckHandoff: %v", statErr)
	}

	eventsMu.Lock()
	if len(events) != 3 {
		t.Fatalf("expected 3 emitted events, got %d: %+v", len(events), events)
	}
	if events[0].name != eventTabDragHover || events[0].payload["active"] != true || events[0].payload["clientX"] != 215 {
		t.Fatalf("unexpected hover event: %+v", events[0])
	}
	if events[1].name != eventTabDragHover || events[1].payload["active"] != false || events[1].payload["clientX"] != 0 {
		t.Fatalf("unexpected leave event: %+v", events[1])
	}
	if events[2].name != eventAcceptTab || events[2].payload["token"] != token || events[2].payload["draftJson"] != draftText || events[2].payload["clientX"] != 180 {
		t.Fatalf("unexpected accept-tab event: %+v", events[2])
	}
	eventsMu.Unlock()

	// 3. 安全拒绝：非法令牌、缺 senderHwnd、超长载荷 (>4096B)、单标签模式、关闭中。
	if sendTabDragIPC(pair.targetHwnd, pair.sourceHwnd, tabDragIPCMessage{Op: tabDragOpDrop, Token: "../escape", ClientX: 10}) {
		t.Fatal("invalid handoff token must be rejected")
	}
	if sendTabDragIPC(pair.targetHwnd, 0, tabDragIPCMessage{Op: tabDragOpHover, ClientX: 10}) {
		t.Fatal("zero sender HWND must be rejected")
	}
	oversized := make([]byte, maxTabDragIPCBytes+16)
	for i := range oversized {
		oversized[i] = 'a'
	}
	bigCDS := copyDataStruct{
		DwData: tabDragCopyDataMagic,
		CbData: uint32(len(oversized)),
		LpData: uintptr(unsafe.Pointer(&oversized[0])),
	}
	var bigRes uintptr
	procSendMessageTimeoutW.Call(pair.targetHwnd, wmCopyData, pair.sourceHwnd, uintptr(unsafe.Pointer(&bigCDS)), smtoAbortIfHung, 500, uintptr(unsafe.Pointer(&bigRes)))
	runtime.KeepAlive(oversized)
	if bigRes != 0 {
		t.Fatalf("oversized WM_COPYDATA payload (>4096B) must be rejected, got %d", bigRes)
	}

	// 4. PatchPreferences 与 Store("preferences") 必须实时同步 FoolscapMultiTab 属性，并在单标签时拒绝跨窗停靠。
	if _, err := targetApp.PatchPreferences(`{"tabMode":"single"}`); err != nil {
		t.Fatalf("PatchPreferences single failed: %v", err)
	}
	if got := getWindowPropUint(pair.targetHwnd, propMultiTabU16); got != 0 {
		t.Fatalf("FoolscapMultiTab after PatchPreferences(single) = %d, want 0", got)
	}
	if sendTabDragIPC(pair.targetHwnd, pair.sourceHwnd, tabDragIPCMessage{Op: tabDragOpDrop, Token: token, ClientX: 50}) {
		t.Fatal("single-tab target must reject WM_COPYDATA drop")
	}

	if err := targetApp.Store("preferences", `{"tabMode":"multi"}`); err != nil {
		t.Fatalf("Store preferences multi failed: %v", err)
	}
	if got := getWindowPropUint(pair.targetHwnd, propMultiTabU16); got != 1 {
		t.Fatalf("FoolscapMultiTab after Store(preferences, multi) = %d, want 1", got)
	}

	// 5. 标记关闭后拒绝接收，shutdownTabDragWindow 卸载子类化并清理全部窗口属性。
	targetApp.markWindowClosing()
	if got := getWindowPropUint(pair.targetHwnd, propClosingU16); got != 1 {
		t.Fatalf("FoolscapClosing after markWindowClosing = %d, want 1", got)
	}
	if sendTabDragIPC(pair.targetHwnd, pair.sourceHwnd, tabDragIPCMessage{Op: tabDragOpHover, ClientX: 50}) {
		t.Fatal("closing window must reject WM_COPYDATA hover")
	}

	targetApp.shutdownTabDragWindow()
	if getWindowPropUint(pair.targetHwnd, propMarkerU16) != 0 ||
		getWindowPropUint(pair.targetHwnd, propMultiTabU16) != 0 ||
		getWindowPropUint(pair.targetHwnd, propClosingU16) != 0 {
		t.Fatal("shutdownTabDragWindow must remove all Foolscap window props")
	}
}

func TestEndTabDragOutcomesAndFallbackSafety(t *testing.T) {
	draftPayload := `{"name":"草稿.md","text":"content"}`

	t.Run("not_detached_returns_none", func(t *testing.T) {
		app := NewApp(nil)
		res, err := app.EndTabDrag(TabDragEndRequest{Detached: false, DraftJSON: draftPayload})
		if err != nil || res.Action != tabDragActionNone {
			t.Fatalf("got (%+v, %v), want action=none", res, err)
		}
	})

	t.Run("docked_when_target_accepts_and_keeps_handoff_file", func(t *testing.T) {
		dataDir := filepath.Join(t.TempDir(), "Foolscap")
		app := NewApp(nil)
		app.dataDir = dataDir
		app.tabDragCursorPosFn = func() (int32, int32, bool) { return 600, 30, true }
		app.tabDragFindTargetFn = func(x, y int32, selfHwnd, ghostHwnd uintptr) (uintptr, uint32, int, bool) {
			return uintptr(0x2222), 4321, 145, true
		}

		var gotToken string
		var gotClientX int
		app.tabDragSendDropFn = func(targetHwnd, senderHwnd uintptr, token string, clientX int) bool {
			gotToken = token
			gotClientX = clientX
			return targetHwnd == uintptr(0x2222)
		}

		var broughtHwnd uintptr
		var broughtPID uint32
		app.tabDragBringTargetFn = func(hwnd uintptr, pid uint32) {
			broughtHwnd = hwnd
			broughtPID = pid
		}

		res, err := app.EndTabDrag(TabDragEndRequest{
			Detached:          true,
			Cancel:            false,
			IsSingleDocSource: false,
			DraftJSON:         draftPayload,
		})
		if err != nil || res == nil || res.Action != tabDragActionDocked {
			t.Fatalf("got (%+v, %v), want action=docked", res, err)
		}
		if !validHandoffTokenPattern.MatchString(gotToken) || gotClientX != 145 {
			t.Fatalf("unexpected drop IPC params: token=%q clientX=%d", gotToken, gotClientX)
		}
		if broughtHwnd != uintptr(0x2222) || broughtPID != 4321 {
			t.Fatalf("expected target window to be brought to front, got hwnd=0x%x pid=%d", broughtHwnd, broughtPID)
		}
		handoffFile := filepath.Join(dataDir, handoffsDirName, gotToken+".json")
		raw, readErr := os.ReadFile(handoffFile)
		if readErr != nil || string(raw) != draftPayload {
			t.Fatalf("expected handoff file preserved for AckHandoff, got raw=%q err=%v", string(raw), readErr)
		}
	})

	t.Run("rejected_drop_cleans_handoff_and_falls_back_to_torn_off", func(t *testing.T) {
		dataDir := filepath.Join(t.TempDir(), "Foolscap")
		app := NewApp(nil)
		app.dataDir = dataDir
		app.selfExecutableFn = func() (string, error) { return `D:\Foolscap\foolscap.exe`, nil }
		app.tabDragCursorPosFn = func() (int32, int32, bool) { return 500, 300, true }
		app.tabDragFindTargetFn = func(int32, int32, uintptr, uintptr) (uintptr, uint32, int, bool) {
			return uintptr(0x3333), 9999, 100, true
		}

		var rejectedToken string
		app.tabDragSendDropFn = func(_ uintptr, _ uintptr, token string, _ int) bool {
			rejectedToken = token
			return false
		}

		var spawnedArgs []string
		app.spawnProcessFn = func(_ string, args []string) error {
			spawnedArgs = append([]string(nil), args...)
			return nil
		}

		res, err := app.EndTabDrag(TabDragEndRequest{
			Detached:          true,
			Cancel:            false,
			IsSingleDocSource: false,
			DraftJSON:         draftPayload,
		})
		if err != nil || res == nil || res.Action != tabDragActionTorn {
			t.Fatalf("got (%+v, %v), want fallback action=torn_off", res, err)
		}
		// 被目标拒绝的旧交接文件必须已删除，仅保留新拉起子窗口的交接文件。
		if rejectedToken == "" {
			t.Fatal("expected rejected drop attempt")
		}
		if _, statErr := os.Stat(filepath.Join(dataDir, handoffsDirName, rejectedToken+".json")); !os.IsNotExist(statErr) {
			t.Fatalf("rejected handoff file should be deleted, statErr=%v", statErr)
		}
		childOpts := ParseLaunchOptions(spawnedArgs, "")
		if !childOpts.NewWindow || !validHandoffTokenPattern.MatchString(childOpts.HandoffToken) || !childOpts.HasWinPos {
			t.Fatalf("unexpected fallback spawn args: %v", spawnedArgs)
		}
		if childOpts.HandoffToken == rejectedToken {
			t.Fatal("fallback tear-off must allocate a fresh handoff token")
		}
	})

	t.Run("desktop_drop_single_doc_source_moves_self", func(t *testing.T) {
		app := NewApp(nil)
		app.tabDragCursorPosFn = func() (int32, int32, bool) { return 720, 260, true }
		app.tabDragFindTargetFn = func(int32, int32, uintptr, uintptr) (uintptr, uint32, int, bool) {
			return 0, 0, 0, false
		}

		// 预设带抓取偏移的空壳会话。
		app.tabDragSession = &tabDragSession{
			selfHwnd:  uintptr(0x4444),
			metrics:   ghostPillMetrics{physGrabX: 60, physGrabY: 20},
			hoverStop: make(chan struct{}),
			hoverDone: make(chan struct{}),
		}
		close(app.tabDragSession.hoverDone)

		var movedHwnd uintptr
		var gotTargetX, gotTargetY int32
		app.tabDragMoveSelfFn = func(selfHwnd uintptr, targetX, targetY, _, _ int32) {
			movedHwnd = selfHwnd
			gotTargetX = targetX
			gotTargetY = targetY
		}

		res, err := app.EndTabDrag(TabDragEndRequest{
			Detached:          true,
			Cancel:            false,
			IsSingleDocSource: true,
			DraftJSON:         draftPayload,
		})
		if err != nil || res == nil || res.Action != tabDragActionMoved {
			t.Fatalf("got (%+v, %v), want action=moved_self", res, err)
		}
		if movedHwnd != uintptr(0x4444) || gotTargetX != 660 || gotTargetY != 240 {
			t.Fatalf("moved self params = (hwnd=0x%x, x=%d, y=%d), want (0x4444, 660, 240)", movedHwnd, gotTargetX, gotTargetY)
		}
	})

	t.Run("desktop_drop_multi_doc_source_spawns_at_physical_pos", func(t *testing.T) {
		dataDir := filepath.Join(t.TempDir(), "Foolscap")
		app := NewApp(nil)
		app.dataDir = dataDir
		app.selfExecutableFn = func() (string, error) { return `D:\Foolscap\foolscap.exe`, nil }
		app.tabDragCursorPosFn = func() (int32, int32, bool) { return 460, 220, true }
		app.tabDragFindTargetFn = func(int32, int32, uintptr, uintptr) (uintptr, uint32, int, bool) {
			return 0, 0, 0, false
		}
		app.tabDragSession = &tabDragSession{
			metrics:   ghostPillMetrics{physGrabX: 60, physGrabY: 20},
			hoverStop: make(chan struct{}),
			hoverDone: make(chan struct{}),
		}
		close(app.tabDragSession.hoverDone)

		var spawnedArgs []string
		app.spawnProcessFn = func(_ string, args []string) error {
			spawnedArgs = append([]string(nil), args...)
			return nil
		}

		res, err := app.EndTabDrag(TabDragEndRequest{
			Detached:          true,
			Cancel:            false,
			IsSingleDocSource: false,
			DraftJSON:         draftPayload,
		})
		if err != nil || res == nil || res.Action != tabDragActionTorn {
			t.Fatalf("got (%+v, %v), want action=torn_off", res, err)
		}
		opts := ParseLaunchOptions(spawnedArgs, "")
		if !opts.HasWinPos || opts.WinX != 400 || opts.WinY != 200 {
			t.Fatalf("unexpected physical spawn pos: %+v (args=%v)", opts, spawnedArgs)
		}
	})

	t.Run("json_contract_field_names", func(t *testing.T) {
		startRaw, err := json.Marshal(TabDragStart{
			Title: "a.md", Dirty: true, GrabOffsetX: 1, GrabOffsetY: 2, TabWidth: 160,
			PaperHex: "#fff", InkHex: "#000", AccentHex: "#f00",
		})
		if err != nil {
			t.Fatal(err)
		}
		for _, k := range []string{`"title"`, `"dirty"`, `"grabOffsetX"`, `"grabOffsetY"`, `"tabWidth"`, `"paperHex"`, `"inkHex"`, `"accentHex"`} {
			if !strings.Contains(string(startRaw), k) {
				t.Fatalf("TabDragStart JSON missing %s: %s", k, startRaw)
			}
		}

		endReqRaw, err := json.Marshal(TabDragEndRequest{Detached: true, Cancel: false, IsSingleDocSource: true, DraftJSON: "{}"})
		if err != nil {
			t.Fatal(err)
		}
		for _, k := range []string{`"detached"`, `"cancel"`, `"isSingleDocSource"`, `"draftJson"`} {
			if !strings.Contains(string(endReqRaw), k) {
				t.Fatalf("TabDragEndRequest JSON missing %s: %s", k, endReqRaw)
			}
		}

		targetRaw, _ := json.Marshal(TabDragTarget{HasTarget: true})
		if string(targetRaw) != `{"hasTarget":true}` {
			t.Fatalf("unexpected TabDragTarget JSON: %s", targetRaw)
		}
		resRaw, _ := json.Marshal(TabDragEndResult{Action: tabDragActionDocked})
		if string(resRaw) != `{"action":"docked"}` {
			t.Fatalf("unexpected TabDragEndResult JSON: %s", resRaw)
		}
	})
}

func TestDispatchTabDragEventNotReadyRejected(t *testing.T) {
	app := NewApp(nil)
	// 未就绪且无测试钩子时，handleVerifiedTabDragPayload 必须返回 0 拒绝接受，避免静默吞掉拖入标签。
	hoverRaw := []byte(`{"op":"hover","clientX":120}`)
	if ret := app.handleVerifiedTabDragPayload(hoverRaw); ret != 0 {
		t.Fatalf("unready app should reject hover payload, got %d", ret)
	}
	if ret := app.handleVerifiedTabDragPayload([]byte(`{invalid`)); ret != 0 {
		t.Fatalf("invalid JSON should be rejected, got %d", ret)
	}
	if ret := app.handleVerifiedTabDragPayload([]byte(`{"op":"unknown"}`)); ret != 0 {
		t.Fatalf("unknown op should be rejected, got %d", ret)
	}
	// 等待队列排空测试（确保不泄漏）。
	time.Sleep(5 * time.Millisecond)
}

func TestFindTargetTabBarWindowZOrderAndGhostPassThrough(t *testing.T) {
	// 与正式版 wails.exe.manifest 一致，启用 Per-Monitor V2 DPI 感知，确保 DWM 物理坐标、WindowFromPoint 与 GetDpiForWindow 坐标系一致。
	procSetDpiCtx := modUser32.NewProc("SetProcessDpiAwarenessContext")
	if procSetDpiCtx.Find() == nil {
		// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
		procSetDpiCtx.Call(^uintptr(3))
	}

	// 在真实 Windows 桌面上创建可见顶层目标窗口、覆盖窗口与真实分层幽灵胶囊，验证：
	// 1. 幽灵胶囊盖在目标标题栏上方时，findTargetTabBarWindowWithGhost 仍能穿透幽灵命中目标窗口；
	// 2. 其他顶层窗口遮挡目标标题栏时，绝不能穿透命中被遮挡的后台目标窗口。
	ready := make(chan [3]uintptr, 1)
	done := make(chan struct{})
	const (
		winX = 120
		winY = 120
		winW = 480
		winH = 180
	)

	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)

		className := "FoolscapTabDragZOrderHost"
		classPtr, _ := windows.UTF16PtrFromString(className)
		hInst, _, _ := procGetModuleHandleW.Call(0)
		cb := syscall.NewCallback(func(hwnd, msg, wParam, lParam uintptr) uintptr {
			if uint32(msg) == wmGhostQuit {
				procPostQuitMessage.Call(0)
				return 0
			}
			ret, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
			return ret
		})
		wc := wndClassExW{
			Size:      uint32(unsafe.Sizeof(wndClassExW{})),
			WndProc:   cb,
			Instance:  hInst,
			ClassName: classPtr,
		}
		procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

		titlePtr, _ := windows.UTF16PtrFromString("zhost")
		exStyle := uintptr(wsExToolWindow | wsExTopmost | wsExNoActivate)
		selfW, _, _ := procCreateWindowExW.Call(exStyle, uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(titlePtr)), wsPopup, 0, 0, 200, 100, 0, 0, hInst, 0)
		targetW, _, _ := procCreateWindowExW.Call(exStyle, uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(titlePtr)), wsPopup, winX, winY, winW, winH, 0, 0, hInst, 0)
		coverW, _, _ := procCreateWindowExW.Call(exStyle, uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(titlePtr)), wsPopup, winX, winY, winW, winH, 0, 0, hInst, 0)

		procShowWindow.Call(targetW, swShowNoAct)
		ready <- [3]uintptr{selfW, targetW, coverW}

		var msg winMsg
		for {
			ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
			if int32(ret) <= 0 {
				break
			}
			procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
			procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
		}
		for _, h := range []uintptr{coverW, targetW, selfW} {
			if isWindowValid(h) {
				procDestroyWindow.Call(h)
			}
		}
	}()

	hwnds := <-ready
	selfHwnd, targetHwnd, coverHwnd := hwnds[0], hwnds[1], hwnds[2]
	defer func() {
		procPostMessageW.Call(targetHwnd, wmGhostQuit, 0, 0)
		<-done
	}()

	targetApp := NewApp(nil)
	targetApp.dataDir = t.TempDir()
	if !targetApp.attachTabDragWindowToHwnd(targetHwnd) {
		t.Fatal("attachTabDragWindowToHwnd failed on visible target window")
	}
	defer targetApp.shutdownTabDragWindow()

	// 将目标窗口置于最前（不抢焦点）并确认测试点落在其顶部标签接收带内。
	procSetWindowPos.Call(targetHwnd, hwndTopmost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate|swpShowWindow)
	frame, ok := getWindowVisibleFrame(targetHwnd)
	if !ok {
		t.Fatal("getWindowVisibleFrame failed for visible target window")
	}
	dpi := getWindowDPI(targetHwnd)
	testPt := winPoint{X: frame.Left + 150, Y: frame.Top + 24}

	// 启动真实分层幽灵胶囊，并直接叠放在 testPt 正上方。
	sourceApp := NewApp(nil)
	if err := sourceApp.StartTabDrag(TabDragStart{
		Title:       "穿透验证.md",
		TabWidth:    180,
		GrabOffsetX: 60,
		GrabOffsetY: 16,
		PaperHex:    "#f3f6f1",
		InkHex:      "#1c1e1c",
		AccentHex:   "#b5402f",
	}); err != nil {
		t.Fatalf("StartTabDrag failed: %v", err)
	}
	defer func() { _, _ = sourceApp.EndTabDrag(TabDragEndRequest{Cancel: true}) }()

	sourceApp.tabDragMu.Lock()
	ghostHwnd := sourceApp.tabDragSession.ghostHwnd
	sourceApp.tabDragMu.Unlock()

	procSetWindowPos.Call(ghostHwnd, hwndTopmost, uintptr(testPt.X-60), uintptr(testPt.Y-16), 0, 0, swpNoSize|swpNoActivate|swpShowWindow)
	procShowWindow.Call(ghostHwnd, swShowNoAct)
	time.Sleep(15 * time.Millisecond)

	// 1. 幽灵胶囊叠在目标标题栏上方时，必须穿透幽灵准确命中 targetHwnd（而非 ghostHwnd 或未命中），且 clientX 按目标 DPI 换算为 CSS px。
	match := sourceApp.findTargetTabBarWindowWithGhost(testPt, selfHwnd, ghostHwnd)
	if match.hwnd != targetHwnd {
		t.Fatalf("expected findTargetTabBarWindowWithGhost to pass through ghost (0x%x) and hit target (0x%x), got 0x%x (rootAtPt=0x%x frame=%+v dpi=%d)",
			ghostHwnd, targetHwnd, match.hwnd, rootWindowFromPoint(testPt), frame, dpi)
	}
	wantCSSX := physToCSSPx(150, dpi)
	if match.cssClientX != wantCSSX {
		t.Fatalf("match.cssClientX = %d, want %d (dpi=%d)", match.cssClientX, wantCSSX, dpi)
	}

	// 2. 用不透明非稿纸窗口 coverHwnd 盖在 targetHwnd 前方，验证绝不穿透命中被遮挡的 targetHwnd。
	procShowWindow.Call(coverHwnd, swShowNoAct)
	procSetWindowPos.Call(coverHwnd, hwndTopmost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate|swpShowWindow)
	time.Sleep(15 * time.Millisecond)

	obscured := sourceApp.findTargetTabBarWindowWithGhost(testPt, selfHwnd, ghostHwnd)
	if obscured.hwnd != 0 {
		t.Fatalf("obscured Foolscap target must never be hit through covering window 0x%x, got 0x%x", coverHwnd, obscured.hwnd)
	}
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}
