//go:build windows

// 本文件测试 Windows 平台窗口半屏贴靠几何、DWM 隐形边框补偿、注册表升级版本读取与 ShellExecuteW 提权结果映射。
package desktop

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"foolscap/internal/setup"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func TestWindowSnapGeometryAndDWMCompensation(t *testing.T) {
	// 普通显示器 [0, 0, 1920, 1040]
	primaryWork := winRect{Left: 0, Top: 0, Right: 1920, Bottom: 1040}
	if isWindowNearRight(winRect{Left: 80, Top: 60, Right: 980, Bottom: 760}, primaryWork) {
		t.Fatalf("expected window closer to left edge to yield nearRight=false")
	}
	if !isWindowNearRight(winRect{Left: 900, Top: 60, Right: 1880, Bottom: 760}, primaryWork) {
		t.Fatalf("expected window closer to right edge to yield nearRight=true")
	}

	// 左侧副屏负坐标 [-1920, 0, 0, 1040]
	leftMonitorWork := winRect{Left: -1920, Top: 0, Right: 0, Bottom: 1040}
	if !isWindowNearRight(winRect{Left: -900, Top: 50, Right: -40, Bottom: 700}, leftMonitorWork) {
		t.Fatalf("expected negative-coord window near right edge to yield nearRight=true")
	}
	if isWindowNearRight(winRect{Left: -1900, Top: 50, Right: -1000, Bottom: 700}, leftMonitorWork) {
		t.Fatalf("expected negative-coord window near left edge to yield nearRight=false")
	}

	// 最大化状态按光标横坐标判断左右半屏
	if isCursorNearRight(960, primaryWork) {
		t.Fatalf("expected cursor at center (960) to lean left")
	}
	if !isCursorNearRight(961, primaryWork) {
		t.Fatalf("expected cursor right of center (961) to lean right")
	}
	if !isCursorNearRight(-200, leftMonitorWork) || isCursorNearRight(-1500, leftMonitorWork) {
		t.Fatalf("cursor side detection failed on negative-coord monitor")
	}

	// DWM 7px 透明边框内缩补偿 + 异常值保护
	insets := calcDWMInsets(
		winRect{Left: 100, Top: 100, Right: 1114, Bottom: 807},
		winRect{Left: 107, Top: 100, Right: 1107, Bottom: 800},
	)
	if insets != (dwmInsets{Left: 7, Top: 0, Right: 7, Bottom: 7}) {
		t.Fatalf("unexpected DWM insets: %+v", insets)
	}
	clamped := calcDWMInsets(
		winRect{Left: 100, Top: 100, Right: 500, Bottom: 500},
		winRect{Left: 90, Top: 150, Right: 510, Bottom: 400},
	)
	if clamped != (dwmInsets{}) {
		t.Fatalf("expected out-of-range DWM insets to be clamped to 0, got %+v", clamped)
	}

	// 左半屏与右半屏严格严丝合缝贴合 rcWork
	lx, ly, lw, lh := calcHalfSnapRect(primaryWork, false, insets)
	if lx != -7 || ly != 0 || lw != 974 || lh != 1047 {
		t.Fatalf("unexpected left half rect: (%d,%d,%d,%d)", lx, ly, lw, lh)
	}
	rx, ry, rw, rh := calcHalfSnapRect(primaryWork, true, insets)
	if rx != 953 || ry != 0 || rw != 974 || rh != 1047 {
		t.Fatalf("unexpected right half rect: (%d,%d,%d,%d)", rx, ry, rw, rh)
	}

	// 奇数宽度屏幕保证左右半屏之和完整覆盖不留 1px 缝隙
	oddWork := winRect{Left: 0, Top: 0, Right: 1365, Bottom: 728}
	_, _, olw, _ := calcHalfSnapRect(oddWork, false, dwmInsets{})
	orx, _, orw, _ := calcHalfSnapRect(oddWork, true, dwmInsets{})
	if olw != 682 || orx != 682 || orw != 683 || olw+orw != 1365 {
		t.Fatalf("odd-width half snap mismatch: leftW=%d rightX=%d rightW=%d", olw, orx, orw)
	}

	// 无 GUI 窗口的单测进程调用 RememberWindowSide / SnapNearestHalf 应安全无 panic
	app := NewApp(nil)
	app.RememberWindowSide()
	side := app.SnapNearestHalf()
	if side != sideLeft && side != sideRight {
		t.Fatalf("unexpected snap side %q", side)
	}
}

func TestInterpretShellExecuteResult(t *testing.T) {
	if ok, err := interpretShellExecuteResult(42, nil); !ok || err != nil {
		t.Fatalf("expected ret=42 to return (true, nil), got (%v, %v)", ok, err)
	}
	if ok, err := interpretShellExecuteResult(seErrAccessDenied, nil); ok || err != nil {
		t.Fatalf("expected SE_ERR_ACCESSDENIED (5) to return (false, nil), got (%v, %v)", ok, err)
	}
	if ok, err := interpretShellExecuteResult(0, windows.ERROR_CANCELLED); ok || err != nil {
		t.Fatalf("expected ERROR_CANCELLED (1223) to return (false, nil), got (%v, %v)", ok, err)
	}
	if ok, err := interpretShellExecuteResult(2, windows.ERROR_FILE_NOT_FOUND); ok || err == nil {
		t.Fatalf("expected other ShellExecute error to return (false, error), got (%v, %v)", ok, err)
	}
}

func TestLaunchWithTopmostGuard(t *testing.T) {
	const fakeHwnd = uintptr(0x1234)

	t.Run("topmost_window_temporarily_unpinned_and_restored_on_uac_cancel", func(t *testing.T) {
		var ops []string
		var gotExecHwnd uintptr
		started, err := launchWithTopmostGuard(
			fakeHwnd,
			func(h uintptr) bool { return h == fakeHwnd },
			func(_ uintptr, topmost bool) {
				if topmost {
					ops = append(ops, "set-topmost")
				} else {
					ops = append(ops, "clear-topmost")
				}
			},
			func(h uintptr) (uintptr, error) {
				gotExecHwnd = h
				ops = append(ops, "shell-exec")
				return 0, windows.ERROR_CANCELLED
			},
		)
		if err != nil || started {
			t.Fatalf("expected (false, nil) on UAC cancel, got (%v, %v)", started, err)
		}
		if gotExecHwnd != fakeHwnd {
			t.Fatalf("ShellExecute owner hwnd = 0x%x, want 0x%x", gotExecHwnd, fakeHwnd)
		}
		if len(ops) != 3 || ops[0] != "clear-topmost" || ops[1] != "shell-exec" || ops[2] != "set-topmost" {
			t.Fatalf("unexpected topmost guard sequence on cancel: %v", ops)
		}
	})

	t.Run("topmost_window_stays_unpinned_when_uac_approved", func(t *testing.T) {
		var ops []string
		started, err := launchWithTopmostGuard(
			fakeHwnd,
			func(uintptr) bool { return true },
			func(_ uintptr, topmost bool) {
				if topmost {
					ops = append(ops, "set-topmost")
				} else {
					ops = append(ops, "clear-topmost")
				}
			},
			func(uintptr) (uintptr, error) {
				ops = append(ops, "shell-exec")
				return 42, nil
			},
		)
		if err != nil || !started {
			t.Fatalf("expected (true, nil), got (%v, %v)", started, err)
		}
		if len(ops) != 2 || ops[0] != "clear-topmost" || ops[1] != "shell-exec" {
			t.Fatalf("unexpected topmost guard sequence on approve: %v", ops)
		}
	})

	t.Run("non_topmost_window_never_toggles_topmost_flag", func(t *testing.T) {
		toggled := false
		started, err := launchWithTopmostGuard(
			fakeHwnd,
			func(uintptr) bool { return false },
			func(uintptr, bool) { toggled = true },
			func(h uintptr) (uintptr, error) {
				if h != fakeHwnd {
					t.Fatalf("owner hwnd = 0x%x, want 0x%x", h, fakeHwnd)
				}
				return 0, windows.ERROR_CANCELLED
			},
		)
		if err != nil || started || toggled {
			t.Fatalf("started=%v err=%v toggled=%v", started, err, toggled)
		}
	})
}

func TestReadPreviousVersionFromRegistry(t *testing.T) {
	testKey := fmt.Sprintf(`Software\FoolscapDesktopUnitTest_%d`, os.Getpid())
	t.Cleanup(func() {
		_ = registry.DeleteKey(registry.CURRENT_USER, testKey)
	})
	_ = registry.DeleteKey(registry.CURRENT_USER, testKey)

	// 键不存在时返回空字符串。
	if got := readPreviousVersionFromKey(registry.CURRENT_USER, testKey); got != "" {
		t.Fatalf("missing key returned %q, want empty", got)
	}

	k, _, err := registry.CreateKey(registry.CURRENT_USER, testKey, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		t.Fatalf("CreateKey failed: %v", err)
	}
	// 键存在但无 PreviousVersion 值时返回空字符串。
	if got := readPreviousVersionFromKey(registry.CURRENT_USER, testKey); got != "" {
		_ = k.Close()
		t.Fatalf("missing value returned %q, want empty", got)
	}

	if err := k.SetStringValue(setup.PreviousVersionValueName, " v0.2.0 "); err != nil {
		_ = k.Close()
		t.Fatalf("SetStringValue failed: %v", err)
	}
	_ = k.Close()

	if got := readPreviousVersionFromKey(registry.CURRENT_USER, testKey); got != "v0.2.0" {
		t.Fatalf("readPreviousVersionFromKey = %q, want v0.2.0", got)
	}
	if got := cleanVersionTag(readPreviousVersionFromKey(registry.CURRENT_USER, testKey)); got != "0.2.0" {
		t.Fatalf("cleaned PreviousVersion = %q, want 0.2.0", got)
	}
}

func TestILCreateFromPathWRoundTrip(t *testing.T) {
	file := filepath.Join(t.TempDir(), "示例 文档.md")
	if err := os.WriteFile(file, []byte("# hi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pathPtr, err := windows.UTF16PtrFromString(file)
	if err != nil {
		t.Fatal(err)
	}
	pidl, _, _ := procILCreateFromPathW.Call(uintptr(unsafe.Pointer(pathPtr)))
	if pidl == 0 {
		t.Fatalf("ILCreateFromPathW returned nil PIDL for existing file %q", file)
	}
	procILFree.Call(pidl)
}

func TestClampWindowOriginMonitorAndProcessCount(t *testing.T) {
	work := winRect{Left: 0, Top: 0, Right: 1920, Bottom: 1040}
	if x, y := clampWindowOrigin(200, 150, 1040, 720, work); x != 200 || y != 150 {
		t.Fatalf("in-bounds origin changed: (%d,%d)", x, y)
	}
	if x, y := clampWindowOrigin(-50, -30, 1040, 720, work); x != 0 || y != 0 {
		t.Fatalf("top-left clamp failed: (%d,%d)", x, y)
	}
	if x, y := clampWindowOrigin(1600, 900, 1040, 720, work); x != 880 || y != 320 {
		t.Fatalf("bottom-right clamp failed: (%d,%d), want (880,320)", x, y)
	}

	// 左侧副屏负坐标夹紧
	leftMon := winRect{Left: -1920, Top: 0, Right: 0, Bottom: 1040}
	if x, y := clampWindowOrigin(-200, 100, 1040, 720, leftMon); x != -1040 || y != 100 {
		t.Fatalf("negative monitor clamp failed: (%d,%d), want (-1040,100)", x, y)
	}

	// 真实 Win32 MonitorFromPoint(100, 100) 应返回有效工作区。
	if rc, ok := getMonitorWorkRectAtPoint(100, 100); !ok || rc.Right <= rc.Left || rc.Bottom <= rc.Top {
		t.Fatalf("getMonitorWorkRectAtPoint(100, 100) failed: ok=%v rc=%+v", ok, rc)
	}

	// 真实 CreateToolhelp32Snapshot 排除自身 PID 计数验证：不存在的进程名应为 0；传入 PID=0 时至少能找到当前测试进程。
	if n := countOtherProcessesByName("foolscap-never-exists-xyz.exe", uint32(os.Getpid())); n != 0 {
		t.Fatalf("expected 0 for nonexistent process name, got %d", n)
	}
	if exe, err := os.Executable(); err == nil {
		if n := countOtherProcessesByName(filepath.Base(exe), 0); n < 1 {
			t.Fatalf("expected snapshot to find current process %q when selfPID=0, got %d", filepath.Base(exe), n)
		}
	}
}

func TestAcquireNamedPrimaryMutexClosesDuplicateHandleImmediately(t *testing.T) {
	mutexName := fmt.Sprintf("foolscap-primary-unit-test-%d", os.Getpid())

	got1, release1 := acquireNamedPrimaryMutex(mutexName)
	if !got1 {
		t.Fatalf("first acquireNamedPrimaryMutex(%q) = false, want true", mutexName)
	}

	// 第二个调用者在已存在时必须返回 false 且立即关闭副本句柄，不续命该内核互斥体。
	got2, release2 := acquireNamedPrimaryMutex(mutexName)
	if got2 {
		release2()
		release1()
		t.Fatalf("second acquireNamedPrimaryMutex(%q) = true while held, want false", mutexName)
	}
	release2()

	// 首个主窗口退出释放后，第三个调用者必须能立刻重新当选主窗口。
	release1()
	got3, release3 := acquireNamedPrimaryMutex(mutexName)
	defer release3()
	if !got3 {
		t.Fatalf("third acquireNamedPrimaryMutex(%q) = false after first released, duplicate handle may have leaked", mutexName)
	}
}

func TestWithCrossProcessStoreMutexOS(t *testing.T) {
	mutexName := fmt.Sprintf("foolscap-store-lock-unit-test-%d", os.Getpid())
	calls := 0
	for i := 0; i < 3; i++ {
		if err := withCrossProcessStoreMutexOS(mutexName, func() error {
			calls++
			return nil
		}); err != nil {
			t.Fatalf("withCrossProcessStoreMutexOS #%d failed: %v", i, err)
		}
	}
	if calls != 3 {
		t.Fatalf("calls = %d, want 3", calls)
	}
}
