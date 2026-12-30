// 本文件验证深浅色主题切换、升级重装文案与偏好保留、磁盘空间预检、运行警告自动消除、动态多行警示条及路径复制与光标屏居中。
package setupui

import (
	"math"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestDarkModeAndAutoThemeRendering(t *testing.T) {
	outDir := t.TempDir()

	// 1. 强制深色模式输出精确深纸墨背景色 #171D1C，且涵盖安装升级与卸载界面。
	darkCases := []struct {
		name  string
		cfg   Config
		state string
	}{
		{
			name: "install_dark_upgrade",
			cfg: Config{
				Mode:            ModeInstall,
				Theme:           ThemeDark,
				Version:         "0.8.3",
				ExistingVersion: "0.8.2",
				InitialDir:      `D:\Foolscap`,
				HasInitialPrefs: true,
				InitialDesktop:  false,
				InitialOpenWith: true,
				InitialDefaultApp: true,
				QueryDirSpace: func(string) SpaceInfo {
					return SpaceInfo{
						RequiredBytes: 15 * 1024 * 1024,
						FreeBytes:     128*1024*1024*1024 + 400*1024*1024,
						HasFreeInfo:   true,
					}
				},
			},
			state: "ready",
		},
		{
			name: "uninstall_dark_long_error",
			cfg: Config{
				Mode:          ModeUninstall,
				Theme:         ThemeDark,
				Version:       "0.8.3",
				InitialDir:    `D:\Foolscap`,
				PurgeSubLabel: "个人偏好、草稿、下载字体与红笔标注（约 12.4 MB）",
			},
			state: "long-error",
		},
		{
			name: "install_dark_done",
			cfg: Config{
				Mode:            ModeInstall,
				Theme:           ThemeDark,
				Version:         "0.8.3",
				ExistingVersion: "0.8.2",
				InitialDir:      `D:\Foolscap`,
			},
			state: "done",
		},
	}

	for _, tc := range darkCases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(outDir, tc.name+".png")
			if err := RenderPreviewPNG(tc.cfg, tc.state, previewDPI, path); err != nil {
				t.Fatalf("RenderPreviewPNG(%s) 失败: %v", tc.name, err)
			}
			img := decodeTestPNG(t, path)
			r, g, b, a := img.At(12, 12).RGBA()
			if a>>8 != 0xFF || r>>8 != 0x17 || g>>8 != 0x1D || b>>8 != 0x1C {
				t.Fatalf("深色背景采样不符 #171D1C: got #%02X%02X%02X (a=%d)", r>>8, g>>8, b>>8, a>>8)
			}
		})
	}

	// 2. ThemeAuto 跟随 systemDarkThemeFn 并在收到 ImmersiveColorSet 广播时即时刷新。
	origFn := systemDarkThemeFn
	defer func() { systemDarkThemeFn = origFn }()

	isDark := false
	systemDarkThemeFn = func() bool { return isDark }

	stAuto := newUIState(Config{Mode: ModeInstall, Theme: ThemeAuto, InitialDir: `D:\Foolscap`})
	if stAuto.darkMode {
		t.Fatal("systemDarkThemeFn=false 时 ThemeAuto 应为浅色")
	}

	win := &setupWindow{st: stAuto}
	isDark = true
	unrelated := windows.StringToUTF16("Environment")
	win.onSettingChange(uintptr(unsafe.Pointer(&unrelated[0])))
	if stAuto.darkMode {
		t.Fatal("非 ImmersiveColorSet 广播不应触发深浅色切换")
	}

	immersive := windows.StringToUTF16("ImmersiveColorSet")
	win.onSettingChange(uintptr(unsafe.Pointer(&immersive[0])))
	if !stAuto.darkMode {
		t.Fatal("收到 ImmersiveColorSet 广播后 ThemeAuto 应切换至深色模式")
	}

	// 强制浅色模式下忽略系统主题广播。
	stPinned := newUIState(Config{Mode: ModeInstall, Theme: ThemeLight, InitialDir: `D:\Foolscap`})
	winPinned := &setupWindow{st: stPinned}
	winPinned.onSettingChange(uintptr(unsafe.Pointer(&immersive[0])))
	if stPinned.darkMode {
		t.Fatal("ThemeLight 不应受系统主题广播影响")
	}

	// 3. 深色模式连续渲染 30 帧零 GDI 句柄泄漏。
	if err := acquireGdiplus(); err != nil {
		t.Fatalf("初始化 GDI+ 失败: %v", err)
	}
	defer releaseGdiplus()

	procGetGuiResources := modUser32.NewProc("GetGuiResources")
	const grGDIObjects = 0
	currentProc := uintptr(windows.CurrentProcess())

	stLeak := newUIState(darkCases[0].cfg)
	stLeak.warningText = "无法写入目标文件：文件正被占用，请关闭所有稿纸窗口后重试。\n若问题持续，请检查目录写入权限。"
	w := scaleSize(logicalWidth, previewDPI)
	h := scaleSize(logicalHeight+40, previewDPI)
	for i := 0; i < 3; i++ {
		c, err := newOffscreenCanvas(w, h, previewDPI)
		if err != nil {
			t.Fatal(err)
		}
		renderUI(c, stLeak)
		c.close()
	}
	before, _, _ := procGetGuiResources.Call(currentProc, grGDIObjects)
	for i := 0; i < 30; i++ {
		c, err := newOffscreenCanvas(w, h, previewDPI)
		if err != nil {
			t.Fatal(err)
		}
		renderUI(c, stLeak)
		c.close()
	}
	after, _, _ := procGetGuiResources.Call(currentProc, grGDIObjects)
	if after > before {
		t.Fatalf("深色多行警告渲染存在 GDI 泄漏: before=%d after=%d", before, after)
	}
}

func TestUpgradeReinstallAndPreservedPreferences(t *testing.T) {
	// 1. 全新安装保持默认文案与默认复选框。
	freshCfg := Config{Mode: ModeInstall, Version: "0.8.3", InitialDir: `D:\Foolscap`}
	if got := detectInstallKind(freshCfg); got != installFresh {
		t.Fatalf("全新安装类型不符：%v", got)
	}
	if got := headerSubtitle(freshCfg); got != "面向 Windows 的简洁文本编辑器。" {
		t.Fatalf("全新安装副标题不符：%q", got)
	}
	if got := installPrimaryButtonLabel(freshCfg); got != "立即安装" {
		t.Fatalf("全新安装按钮文案不符：%q", got)
	}
	if got := defaultProgressText(freshCfg); got != "正在写入程序文件…" {
		t.Fatalf("全新安装进度文案不符：%q", got)
	}
	if got := installDoneHeadline(freshCfg); got != "安装完成" {
		t.Fatalf("全新安装完成标题不符：%q", got)
	}

	// 2. 跨版本升级展示版本过渡、立即升级与保留的用户偏好。
	upgCfg := Config{
		Mode:              ModeInstall,
		Version:           "0.8.3",
		ExistingVersion:   "0.8.2",
		InitialDir:        `D:\Foolscap`,
		HasInitialPrefs:   true,
		InitialDesktop:    false,
		InitialOpenWith:   true,
		InitialDefaultApp: true,
	}
	if got := detectInstallKind(upgCfg); got != installUpgrade {
		t.Fatalf("升级类型不符：%v", got)
	}
	if got := headerSubtitle(upgCfg); got != "已安装 v0.8.2 → 升级至 v0.8.3" {
		t.Fatalf("升级副标题不符：%q", got)
	}
	if got := installPrimaryButtonLabel(upgCfg); got != "立即升级" {
		t.Fatalf("升级按钮文案不符：%q", got)
	}
	if got := defaultProgressText(upgCfg); got != "正在升级…" {
		t.Fatalf("升级进度文案不符：%q", got)
	}
	if got := installDoneHeadline(upgCfg); got != "升级完成" {
		t.Fatalf("升级完成标题不符：%q", got)
	}
	stUpg := newUIState(upgCfg)
	if stUpg.opts.DesktopShortcut || !stUpg.opts.RegisterOpenWith || !stUpg.opts.SetDefaultApp {
		t.Fatalf("升级模式应完整保留探测到的复选框状态：%+v", stUpg.opts)
	}

	// 3. 同版本覆盖重装（兼容带 v 前缀）。
	reinstallCfg := Config{Mode: ModeInstall, Version: "0.8.3", ExistingVersion: "v0.8.3", InitialDir: `D:\Foolscap`}
	if got := detectInstallKind(reinstallCfg); got != installReinstall {
		t.Fatalf("同版本应识别为重装：%v", got)
	}
	if got := headerSubtitle(reinstallCfg); got != "已安装当前版本 v0.8.3，可覆盖修复" {
		t.Fatalf("同版本副标题不符：%q", got)
	}
	if got := installPrimaryButtonLabel(reinstallCfg); got != "重新安装" {
		t.Fatalf("同版本按钮文案不符：%q", got)
	}
}

func TestDiskSpacePreCheckAndCapacityBlocking(t *testing.T) {
	// 1. 正常容量格式化文案。
	capText := formatSpaceCaption(SpaceInfo{
		RequiredBytes: 15 * 1024 * 1024,
		FreeBytes:     128*1024*1024*1024 + 400*1024*1024,
		HasFreeInfo:   true,
	})
	if capText != "预计占用 15 MB · 可用 128.4 GB" {
		t.Fatalf("空间元数据文案不符：%q", capText)
	}

	// 2. 低磁盘空间或只读盘阻止 beginExecute 进入进度页。
	executed := false
	st := newUIState(Config{
		Mode:            ModeInstall,
		InitialDir:      `E:\Foolscap`,
		CheckAppRunning: func() bool { return false },
		QueryDirSpace: func(string) SpaceInfo {
			return SpaceInfo{
				RequiredBytes: 15 * 1024 * 1024,
				FreeBytes:     10 * 1024 * 1024,
				HasFreeInfo:   true,
				Warning:       "目标磁盘 E:\\ 可用空间不足（仅剩 10 MB，至少需要 32 MB）。",
			}
		},
		OnExecute: func(Options, func(float64, string)) error {
			executed = true
			return nil
		},
	})
	if !strings.Contains(st.warningText, "可用空间不足") {
		t.Fatalf("低空间初始化应展示内联警示：%q", st.warningText)
	}
	win := &setupWindow{st: st}
	win.beginExecute()
	if st.phase != phaseReady || executed {
		t.Fatalf("低空间状态下必须拦截安装执行：phase=%v executed=%v", st.phase, executed)
	}
}

func TestAutoClearingRunningWarning(t *testing.T) {
	running := true
	spaceWarn := "目标磁盘 E:\\ 可用空间不足（仅剩 12 MB，至少需要 32 MB）。"

	// 1. 纯运行中警告在主程序退出后自动清空并停用轮询定时器。
	st := newUIState(Config{
		Mode:            ModeInstall,
		InitialDir:      `D:\Foolscap`,
		CheckAppRunning: func() bool { return running },
	})
	if !st.isRunningWarning || !strings.Contains(st.warningText, "稿纸正在运行") {
		t.Fatalf("运行中初检状态异常：isRunning=%v warn=%q", st.isRunningWarning, st.warningText)
	}
	win := &setupWindow{st: st}
	win.startAppPollTimer()
	if !win.appPollTimerOn {
		t.Fatal("运行中警示激活时应开启轮询定时器")
	}

	// 仍在运行：警示与定时器均保持。
	win.refreshRunningWarning()
	if !st.isRunningWarning || st.warningText == "" || !win.appPollTimerOn {
		t.Fatalf("主程序仍在运行时不应清除警示：isRunning=%v timer=%v", st.isRunningWarning, win.appPollTimerOn)
	}

	// 主程序已退出：自动清除警示并停止定时器。
	running = false
	win.refreshRunningWarning()
	if st.isRunningWarning || st.warningText != "" || win.appPollTimerOn {
		t.Fatalf("主程序退出后应自动消除警示并停止定时器：isRunning=%v warn=%q timer=%v", st.isRunningWarning, st.warningText, win.appPollTimerOn)
	}

	// 2. 同时存在运行中冲突与空间不足时：主程序退出后自动回落显示空间不足警示。
	running = true
	stBoth := newUIState(Config{
		Mode:            ModeInstall,
		InitialDir:      `E:\Foolscap`,
		CheckAppRunning: func() bool { return running },
		QueryDirSpace: func(string) SpaceInfo {
			return SpaceInfo{HasFreeInfo: true, FreeBytes: 12 * 1024 * 1024, Warning: spaceWarn}
		},
	})
	if !stBoth.isRunningWarning || !strings.Contains(stBoth.warningText, "稿纸正在运行") {
		t.Fatalf("运行冲突警示优先级应高于空间警示：%q", stBoth.warningText)
	}
	winBoth := &setupWindow{st: stBoth}
	winBoth.startAppPollTimer()
	running = false
	winBoth.refreshRunningWarning()
	if stBoth.isRunningWarning || stBoth.warningText != spaceWarn || winBoth.appPollTimerOn {
		t.Fatalf("主程序关闭后应回落显示空间警示：isRunning=%v warn=%q timer=%v", stBoth.isRunningWarning, stBoth.warningText, winBoth.appPollTimerOn)
	}
}

func TestDynamicWarningBannerHeightExpansionAndNoOverlap(t *testing.T) {
	outDir := t.TempDir()

	// 1. 常规单行运行警告保持 388 逻辑高度不变。
	for _, mode := range []Mode{ModeInstall, ModeUninstall} {
		stShort := newUIState(Config{Mode: mode, Theme: ThemeLight, InitialDir: `D:\Foolscap`})
		stShort.warningText = runningWarningText(mode)
		lShort := computeLayout(stShort)
		if lShort.windowHeight != logicalHeight {
			t.Fatalf("mode=%v 单行警告不应拉高窗口：got %.1f, want %d", mode, lShort.windowHeight, logicalHeight)
		}
	}

	// 2. 超长多行报错文案动态扩展警示条与窗口高度，且与页脚按钮保持 >= 16px 安全间距。
	longMsg := "无法写入程序文件 D:\\VeryLongDirectory\\SubFolder\\Foolscap\\foolscap.exe：目标文件正被另一个进程占用（错误码 32），且杀毒软件可能拦截了临时文件替换操作。\n请先关闭全部稿纸窗口与命令行占用，核对目录写入权限后重新点击执行；若仍失败请尝试更换到其他非系统目录安装。"
	for _, mode := range []Mode{ModeInstall, ModeUninstall} {
		stLong := newUIState(Config{Mode: mode, Theme: ThemeLight, InitialDir: `D:\Foolscap`})
		stLong.warningText = longMsg
		lLong := computeLayout(stLong)
		if lLong.warningBox.H <= installWarnMinH {
			t.Fatalf("mode=%v 多行报错警示条高度应动态扩展：got %.1f", mode, lLong.warningBox.H)
		}
		if lLong.windowHeight <= logicalHeight {
			t.Fatalf("mode=%v 超长报错应自动扩展窗口高度：got %.1f", mode, lLong.windowHeight)
		}
		gap := lLong.primaryBtn.Y - (lLong.warningBox.Y + lLong.warningBox.H)
		if gap < minWarningFooterGap-0.5 {
			t.Fatalf("mode=%v 警示条与底部按钮间距不足：gap=%.1f (< %d)", mode, gap, minWarningFooterGap)
		}
		bottomMargin := lLong.windowHeight - (lLong.primaryBtn.Y + lLong.primaryBtn.H)
		if math.Abs(float64(bottomMargin-24)) > 1.0 {
			t.Fatalf("mode=%v 底部留白应保持 24px，实际 %.1f", mode, bottomMargin)
		}
	}

	// 3. RenderPreviewPNG("long-error") 在 96 DPI 与 144 DPI 下均正确放大画布高度而不裁切。
	for _, dpi := range []int{baseDPI, previewDPI} {
		path := filepath.Join(outDir, "install_long_error.png")
		if err := RenderPreviewPNG(Config{
			Mode:       ModeInstall,
			Theme:      ThemeLight,
			Version:    "0.8.3",
			InitialDir: `D:\Foolscap`,
		}, "long-error", dpi, path); err != nil {
			t.Fatalf("RenderPreviewPNG(long-error, dpi=%d) 失败: %v", dpi, err)
		}
		img := decodeTestPNG(t, path)
		baseH := scaleSize(logicalHeight, dpi)
		if img.Bounds().Dy() <= baseH {
			t.Fatalf("dpi=%d 多行错误预览图高度应大于默认高度 %d，实际 %d", dpi, baseH, img.Bounds().Dy())
		}
	}
}

func TestCursorMonitorCenteringAndCopyablePathBox(t *testing.T) {
	// 1. 多显示器工作区居中算法（含负坐标左侧副屏与超小屏夹紧）。
	x1, y1 := centerRectInWorkArea(480, 388, winRect{Left: 0, Top: 0, Right: 1920, Bottom: 1040})
	if x1 != 720 || y1 != 326 {
		t.Fatalf("主屏居中坐标不符：got (%d,%d), want (720,326)", x1, y1)
	}
	x2, y2 := centerRectInWorkArea(480, 388, winRect{Left: -1920, Top: 0, Right: 0, Bottom: 1040})
	if x2 != -1200 || y2 != 326 {
		t.Fatalf("负坐标副屏居中坐标不符：got (%d,%d), want (-1200,326)", x2, y2)
	}
	x3, y3 := centerRectInWorkArea(800, 700, winRect{Left: 100, Top: 50, Right: 500, Bottom: 450})
	if x3 != 100 || y3 != 50 {
		t.Fatalf("小屏溢出时应夹紧至工作区左上角：got (%d,%d), want (100,50)", x3, y3)
	}

	// 2. 路径框聚焦 + Ctrl+C 复制路径并展示“已复制”反馈，定时器到期自动恢复。
	st := newUIState(Config{Mode: ModeInstall, InitialDir: `D:\Apps\Foolscap`})
	var copiedText string
	ctrlHeld := true
	win := &setupWindow{
		st:              st,
		isCtrlPressedFn: func() bool { return ctrlHeld },
		copyClipboardFn: func(_ uintptr, text string) error {
			copiedText = text
			return nil
		},
	}

	// 未聚焦路径框时按 Ctrl+C 不复制。
	win.onKeyDown(vkC)
	if copiedText != "" || st.pathCopied {
		t.Fatalf("路径框未聚焦时不应触发复制：copied=%q pathCopied=%v", copiedText, st.pathCopied)
	}

	// 聚焦路径框但不按 Ctrl 不复制。
	st.pathBoxFocused = true
	ctrlHeld = false
	win.onKeyDown(vkC)
	if copiedText != "" || st.pathCopied {
		t.Fatalf("未按住 Ctrl 时不应触发复制：copied=%q", copiedText)
	}

	// 聚焦路径框并按 Ctrl+C 正常复制并启动反馈计时器。
	ctrlHeld = true
	win.onKeyDown(vkC)
	if copiedText != `D:\Apps\Foolscap` || !st.pathCopied || !win.copiedTimerOn {
		t.Fatalf("Ctrl+C 复制路径状态异常：copied=%q pathCopied=%v timer=%v", copiedText, st.pathCopied, win.copiedTimerOn)
	}

	// 触发计时器到期，自动清除“已复制”状态。
	win.handleMessage(wmTimer, timerCopiedID, 0)
	if st.pathCopied || win.copiedTimerOn {
		t.Fatalf("计时器到期后应清除已复制反馈：pathCopied=%v timer=%v", st.pathCopied, win.copiedTimerOn)
	}

	// 按 Tab 离开路径框时同时清除 pathBoxFocused。
	win.onKeyDown(vkTab)
	if st.pathBoxFocused {
		t.Fatal("按 Tab 导航后应取消路径框聚焦状态")
	}
}
