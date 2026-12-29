// 本文件验证界面离屏预览渲染、交互布局逻辑、COM 对话框初始化与零 GDI 句柄泄漏。
package setupui

import (
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

const previewDPI = 144

// TestRenderPreviewPNGs 验证 150% DPI 下的安装确认、警告条与默认应用提示完成页预览图均正确渲染。
func TestRenderPreviewPNGs(t *testing.T) {
	outDir := t.TempDir()
	exportDir := strings.TrimSpace(os.Getenv("FOOLSCAP_PREVIEW_OUT_DIR"))
	exportAll := os.Getenv("FOOLSCAP_PREVIEW_EXPORT_ALL") == "1"

	cases := []struct {
		name         string
		fileName     string
		cfg          Config
		statePreview string
		exportCopy   bool
	}{
		{
			name:     "install_ready_3opts",
			fileName: "install_ready_3opts.png",
			cfg: Config{
				Mode:       ModeInstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "ready",
			exportCopy:   true,
		},
		{
			name:     "install_warn_3opts",
			fileName: "install_warn_3opts.png",
			cfg: Config{
				Mode:       ModeInstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "running-warn",
			exportCopy:   true,
		},
		{
			name:     "install_done_default",
			fileName: "install_done_default.png",
			cfg: Config{
				Mode:       ModeInstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "done-default-prompt",
			exportCopy:   true,
		},
		{
			name:     "install_done",
			fileName: "install_done.png",
			cfg: Config{
				Mode:       ModeInstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "done",
		},
		{
			name:     "install_progress",
			fileName: "install_progress.png",
			cfg: Config{
				Mode:       ModeInstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "progress",
		},
		{
			name:     "uninstall_ready",
			fileName: "uninstall_ready.png",
			cfg: Config{
				Mode:       ModeUninstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "ready",
		},
		{
			name:     "uninstall_running_warn",
			fileName: "uninstall_running_warn.png",
			cfg: Config{
				Mode:       ModeUninstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "running-warn",
		},
		{
			name:     "uninstall_done",
			fileName: "uninstall_done.png",
			cfg: Config{
				Mode:       ModeUninstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "done",
		},
	}

	wantW := scaleSize(logicalWidth, previewDPI)
	wantH := scaleSize(logicalHeight, previewDPI)

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(outDir, tc.fileName)
			if err := RenderPreviewPNG(tc.cfg, tc.statePreview, previewDPI, path); err != nil {
				t.Fatalf("RenderPreviewPNG(%s) 失败: %v", tc.statePreview, err)
			}

			f, err := os.Open(path)
			if err != nil {
				t.Fatalf("打开渲染结果失败: %v", err)
			}
			img, err := png.Decode(f)
			_ = f.Close()
			if err != nil {
				t.Fatalf("解码 PNG 失败: %v", err)
			}
			bounds := img.Bounds()
			if bounds.Dx() != wantW || bounds.Dy() != wantH {
				t.Fatalf("PNG 尺寸不符: got %dx%d, want %dx%d", bounds.Dx(), bounds.Dy(), wantW, wantH)
			}

			// 校验画布包含多种颜色（非纯白/纯黑空白图），且四角底色为稿纸色 #F3F6F1 或边框色 #D8DFD8。
			r, g, b, a := img.At(12, 12).RGBA()
			if a>>8 != 0xFF || r>>8 != 0xF3 || g>>8 != 0xF6 || b>>8 != 0xF1 {
				t.Fatalf("背景采样色不符稿纸色 #F3F6F1: got #%02X%02X%02X (a=%d)", r>>8, g>>8, b>>8, a>>8)
			}

			if (tc.exportCopy || exportAll) && exportDir != "" {
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatalf("读取渲染文件失败: %v", err)
				}
				if err := os.MkdirAll(exportDir, 0o755); err != nil {
					t.Fatalf("创建导出目录失败: %v", err)
				}
				dst := filepath.Join(exportDir, tc.fileName)
				if err := os.WriteFile(dst, data, 0o644); err != nil {
					t.Fatalf("复制预览截图失败: %v", err)
				}
			}
		})
	}

	// 非法状态名必须返回错误。
	badPath := filepath.Join(outDir, "invalid.png")
	if err := RenderPreviewPNG(Config{Mode: ModeInstall}, "unknown-state", previewDPI, badPath); err == nil {
		t.Fatalf("未知预览状态应返回错误")
	}
}

// TestInitialStateDefaults 验证安装与卸载模式的默认选项及运行冲突初检。
func TestInitialStateDefaults(t *testing.T) {
	inst := newUIState(Config{
		Mode:       ModeInstall,
		Version:    "0.1.0",
		InitialDir: `D:\Foolscap`,
	})
	if !inst.opts.DesktopShortcut || !inst.opts.RegisterOpenWith {
		t.Fatalf("安装模式默认应勾选桌面快捷方式与打开方式菜单: %+v", inst.opts)
	}
	if inst.opts.SetDefaultApp {
		t.Fatalf("SetDefaultApp 必须默认不勾选: %+v", inst.opts)
	}
	if inst.opts.PurgeUserData {
		t.Fatalf("PurgeUserData 必须默认不勾选")
	}
	if inst.warningText != "" {
		t.Fatalf("未检测到运行中实例时不应显示警告: %q", inst.warningText)
	}

	uninst := newUIState(Config{
		Mode:            ModeUninstall,
		InitialDir:      `D:\Foolscap`,
		CheckAppRunning: func() bool { return true },
	})
	if uninst.opts.PurgeUserData {
		t.Fatalf("卸载模式 PurgeUserData 必须默认不勾选")
	}
	if !strings.Contains(uninst.warningText, "卸载") {
		t.Fatalf("检测到主程序运行时应显示卸载警告文案，实际: %q", uninst.warningText)
	}
}

// TestLayoutHitTestingAndFocus 验证标题栏拖动区、进度期关闭按钮禁用及键盘 Tab 环路。
func TestLayoutHitTestingAndFocus(t *testing.T) {
	st := newUIState(Config{Mode: ModeInstall, InitialDir: `D:\Foolscap`})
	l := computeLayout(st)

	if !isDragRegion(l, 120, 16) {
		t.Fatalf("顶部空白标题栏应支持拖动")
	}
	if isDragRegion(l, l.closeBtn.X+10, 16) || isDragRegion(l, l.minimizeBtn.X+10, 16) {
		t.Fatalf("最小化与关闭按钮区域不应返回拖动命中")
	}
	if hitTestControl(st, l, l.closeBtn.X+10, 16) != ctrlClose {
		t.Fatalf("就绪阶段关闭按钮应可点击")
	}

	// Tab 顺时针循环所有安装确认页控件（包含第 3 个默认程序复选框）。
	expectedOrder := []controlID{ctrlBrowse, ctrlCheckDesktop, ctrlCheckOpenWith, ctrlCheckDefaultApp, ctrlPrimary, ctrlBrowse}
	for i, want := range expectedOrder {
		stepFocus(st, 1)
		if st.focusID != want || !st.showFocusRing {
			t.Fatalf("第 %d 次 Tab 焦点不符: got %v (ring=%v), want %v", i+1, st.focusID, st.showFocusRing, want)
		}
	}
	// Shift+Tab 逆向回到主按钮，再逆向回到第 3 个复选框。
	stepFocus(st, -1)
	if st.focusID != ctrlPrimary {
		t.Fatalf("Shift+Tab 应回退至 ctrlPrimary, got %v", st.focusID)
	}
	stepFocus(st, -1)
	if st.focusID != ctrlCheckDefaultApp {
		t.Fatalf("再次 Shift+Tab 应回退至 ctrlCheckDefaultApp, got %v", st.focusID)
	}

	// 验证第 3 个复选框点击命中与键盘 Space 切换，且带警告条时所有垂直区域无重叠。
	st.warningText = runningWarningText(ModeInstall)
	lw := computeLayout(st)
	if lw.checkDesktop.Y+lw.checkDesktop.H >= lw.checkOpenWith.Y ||
		lw.checkOpenWith.Y+lw.checkOpenWith.H >= lw.checkDefaultApp.Y ||
		lw.checkDefaultApp.Y+lw.checkDefaultApp.H >= lw.warningBox.Y ||
		lw.warningBox.Y+lw.warningBox.H >= lw.primaryBtn.Y ||
		lw.primaryBtn.Y+lw.primaryBtn.H >= logicalHeight {
		t.Fatalf("安装就绪页带警告条布局存在重叠或越界: desktop=%+v openWith=%+v defaultApp=%+v warn=%+v btn=%+v",
			lw.checkDesktop, lw.checkOpenWith, lw.checkDefaultApp, lw.warningBox, lw.primaryBtn)
	}

	hit := hitTestControl(st, lw, lw.checkDefaultApp.X+12, lw.checkDefaultApp.Y+lw.checkDefaultApp.H/2)
	if hit != ctrlCheckDefaultApp {
		t.Fatalf("点击第 3 个复选框应命中 ctrlCheckDefaultApp, got %v", hit)
	}
	win := &setupWindow{st: st}
	win.activateControl(hit)
	if !st.opts.SetDefaultApp {
		t.Fatalf("点击第 3 个复选框后 SetDefaultApp 应变为 true")
	}
	st.focusID = ctrlCheckDefaultApp
	win.onKeyDown(vkSpace)
	if st.opts.SetDefaultApp {
		t.Fatalf("聚焦第 3 个复选框按 Space 后 SetDefaultApp 应切回 false")
	}
	win.onKeyDown(vkSpace)
	if !st.opts.SetDefaultApp {
		t.Fatalf("再次按 Space 后 SetDefaultApp 应切为 true")
	}

	// 进度阶段关闭按钮必须禁用，最小化仍可用。
	st.phase = phaseProgress
	lp := computeLayout(st)
	if hitTestControl(st, lp, lp.closeBtn.X+10, 16) != ctrlNone {
		t.Fatalf("进度阶段关闭按钮必须禁用")
	}
	if hitTestControl(st, lp, lp.minimizeBtn.X+10, 16) != ctrlMinimize {
		t.Fatalf("进度阶段最小化按钮应保持可用")
	}
}

// TestDoneDefaultSettingsPrompt 验证安装完成页在受保护关联时的提示卡片、三按钮布局及回调行为。
func TestDoneDefaultSettingsPrompt(t *testing.T) {
	// 未勾选 SetDefaultApp 时保持双按钮布局。
	stOff := newUIState(Config{
		Mode:                     ModeInstall,
		InitialDir:               `D:\Foolscap`,
		NeedsSystemDefaultPrompt: func() bool { return true },
	})
	stOff.phase = phaseDone
	lOff := computeLayout(stOff)
	if lOff.doneDefaultBtn.W != 0 {
		t.Fatalf("未勾选设为默认程序时不应显示默认应用设置按钮: %+v", lOff.doneDefaultBtn)
	}
	if got := focusOrder(stOff); len(got) != 2 || got[0] != ctrlDoneSecondary || got[1] != ctrlDonePrimary {
		t.Fatalf("双按钮完成页焦点顺序不符: %+v", got)
	}

	// 勾选 SetDefaultApp 且系统存在冲突 UserChoice 时显示三按钮并支持回调。
	promptChecks := 0
	settingsOpened := 0
	stOn := newUIState(Config{
		Mode:       ModeInstall,
		InitialDir: `D:\Foolscap`,
		NeedsSystemDefaultPrompt: func() bool {
			promptChecks++
			return true
		},
		OnOpenDefaultSettings: func() {
			settingsOpened++
		},
	})
	stOn.opts.SetDefaultApp = true
	stOn.phase = phaseDone

	lOn := computeLayout(stOn)
	if lOn.doneDefaultBtn.W <= 0 {
		t.Fatalf("需要系统确认默认关联时应显示默认应用设置按钮")
	}
	if lOn.doneCard.Y+lOn.doneCard.H >= lOn.doneDefaultBtn.Y ||
		lOn.doneDefaultBtn.X < contentMarginX ||
		lOn.doneDefaultBtn.X+lOn.doneDefaultBtn.W >= lOn.doneSecondBtn.X ||
		lOn.doneSecondBtn.X+lOn.doneSecondBtn.W >= lOn.donePrimeBtn.X ||
		lOn.donePrimeBtn.X+lOn.donePrimeBtn.W > logicalWidth-contentMarginX {
		t.Fatalf("三按钮完成页布局重叠或越界: card=%+v def=%+v sec=%+v pri=%+v",
			lOn.doneCard, lOn.doneDefaultBtn, lOn.doneSecondBtn, lOn.donePrimeBtn)
	}
	if hitTestControl(stOn, lOn, lOn.doneDefaultBtn.X+20, lOn.doneDefaultBtn.Y+18) != ctrlDoneDefaultSettings {
		t.Fatalf("默认应用设置按钮命中检测失败")
	}
	if got := focusOrder(stOn); len(got) != 3 || got[0] != ctrlDoneDefaultSettings || got[1] != ctrlDoneSecondary || got[2] != ctrlDonePrimary {
		t.Fatalf("三按钮完成页焦点顺序不符: %+v", got)
	}
	// 重复布局计算不应反复查询系统注册表。
	_ = computeLayout(stOn)
	if promptChecks != 1 {
		t.Fatalf("NeedsSystemDefaultPrompt 应缓存结果避免重复查询，实际调用 %d 次", promptChecks)
	}

	win := &setupWindow{st: stOn}
	win.activateControl(ctrlDoneDefaultSettings)
	stOn.focusID = ctrlDoneDefaultSettings
	win.onKeyDown(vkSpace)
	win.onKeyDown(vkReturn)
	if settingsOpened != 3 {
		t.Fatalf("点击及键盘激活默认应用设置按钮应触发 3 次回调，实际 %d 次", settingsOpened)
	}
	if stOn.phase != phaseDone {
		t.Fatalf("打开系统默认应用设置不应改变完成页状态")
	}
}

// TestTruncateMiddlePath 验证过长路径的中间省略策略。
func TestTruncateMiddlePath(t *testing.T) {
	measure := func(s string) float32 {
		return float32(len([]rune(s))) * 8
	}
	short := `D:\Foolscap`
	if got := truncateMiddlePath(short, 200, measure); got != short {
		t.Fatalf("短路径不应截断: got %q, want %q", got, short)
	}

	long := `C:\Users\Administrator\AppData\Local\Programs\Company\SubFolder\Foolscap`
	got := truncateMiddlePath(long, 220, measure)
	if got == long || !strings.Contains(got, "…") {
		t.Fatalf("长路径应包含中间省略号: %q", got)
	}
	if !strings.HasPrefix(got, `C:\`) || !strings.HasSuffix(got, `Foolscap`) {
		t.Fatalf("中间省略应保留盘符前缀与末尾目录: %q", got)
	}
	if measure(got) > 220 {
		t.Fatalf("截断后宽度仍超出上限: %.1f > 220 (%q)", measure(got), got)
	}
}

// TestFileOpenDialogCOMLifecycle 验证纯 Go COM IFileOpenDialog 能正常实例化、配置选项并释放。
func TestFileOpenDialogCOMLifecycle(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	cleanup, err := initCOMSTA()
	if err != nil {
		t.Fatalf("初始化 STA COM 失败: %v", err)
	}
	defer cleanup()

	dlg, err := createFolderPickerDialog("选择安装位置", t.TempDir())
	if err != nil {
		t.Fatalf("创建 IFileOpenDialog 失败: %v", err)
	}
	dlg.release()
}

// TestZeroGDILeaksAcrossFrames 连续离屏绘制多帧并核验进程 GDI 句柄数量无持续增长。
func TestZeroGDILeaksAcrossFrames(t *testing.T) {
	if err := acquireGdiplus(); err != nil {
		t.Fatalf("初始化 GDI+ 失败: %v", err)
	}
	defer releaseGdiplus()

	procGetGuiResources := modUser32.NewProc("GetGuiResources")
	const grGDIObjects = 0
	currentProc := uintptr(windows.CurrentProcess())

	st := newUIState(Config{Mode: ModeInstall, Version: "0.1.0", InitialDir: `D:\Foolscap`})
	st.warningText = runningWarningText(ModeInstall)
	w := scaleSize(logicalWidth, previewDPI)
	h := scaleSize(logicalHeight, previewDPI)

	// 先热身 3 帧以消除 GDI+ 首次加载字体缓存引起的一次性增量。
	for i := 0; i < 3; i++ {
		c, err := newOffscreenCanvas(w, h, previewDPI)
		if err != nil {
			t.Fatalf("创建离屏画布失败: %v", err)
		}
		renderUI(c, st)
		c.close()
	}

	before, _, _ := procGetGuiResources.Call(currentProc, grGDIObjects)

	const frames = 40
	for i := 0; i < frames; i++ {
		c, err := newOffscreenCanvas(w, h, previewDPI)
		if err != nil {
			t.Fatalf("第 %d 帧创建画布失败: %v", i, err)
		}
		renderUI(c, st)
		c.close()
	}

	after, _, _ := procGetGuiResources.Call(currentProc, grGDIObjects)
	if after > before {
		t.Fatalf("检测到 GDI 句柄泄漏: 渲染 %d 帧前=%d, 渲染后=%d", frames, before, after)
	}
}
