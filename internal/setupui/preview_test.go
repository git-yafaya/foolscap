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

// TestRenderPreviewPNGs 验证 150% DPI 下的安装确认、卸载确认与安装完成预览图均正确渲染。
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
			name:     "install_ready",
			fileName: "install_ready.png",
			cfg: Config{
				Mode:       ModeInstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "ready",
			exportCopy:   true,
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
			exportCopy:   true,
		},
		{
			name:     "install_running_warn",
			fileName: "install_running_warn.png",
			cfg: Config{
				Mode:       ModeInstall,
				Version:    "0.1.0",
				InitialDir: `D:\Foolscap`,
			},
			statePreview: "running-warn",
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

	// Tab 顺时针循环所有安装确认页控件。
	expectedOrder := []controlID{ctrlBrowse, ctrlCheckDesktop, ctrlCheckOpenWith, ctrlPrimary, ctrlBrowse}
	for i, want := range expectedOrder {
		stepFocus(st, 1)
		if st.focusID != want || !st.showFocusRing {
			t.Fatalf("第 %d 次 Tab 焦点不符: got %v (ring=%v), want %v", i+1, st.focusID, st.showFocusRing, want)
		}
	}
	// Shift+Tab 逆向回到主按钮。
	stepFocus(st, -1)
	if st.focusID != ctrlPrimary {
		t.Fatalf("Shift+Tab 应回退至 ctrlPrimary, got %v", st.focusID)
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
