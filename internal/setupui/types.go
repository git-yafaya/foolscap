// 本文件定义安装与卸载界面的公开接口、配色常量、界面状态与逻辑布局计算。
package setupui

import (
	"math"
	"strings"
)

// Mode 指定向导运行在安装还是卸载模式。
type Mode int

const (
	ModeInstall Mode = iota
	ModeUninstall
)

// Options 记录用户在界面上确认的安装或卸载选项。
type Options struct {
	InstallDir       string
	DesktopShortcut  bool
	RegisterOpenWith bool
	SetDefaultApp    bool
	PurgeUserData    bool
}

// Config 定义界面运行所需的初始参数与系统操作回调。
type Config struct {
	Mode                     Mode
	Version                  string
	InitialDir               string
	NormalizePickedDir       func(picked string) string
	CheckAppRunning          func() bool
	OnExecute                func(opts Options, report func(progress float64, status string)) error
	OnLaunchApp              func(installDir string)
	NeedsSystemDefaultPrompt func() bool
	OnOpenDefaultSettings    func()
	DoneDetailText           func(opts Options) string
}

// 窗口逻辑尺寸与布局常量（基于 96 DPI）。
const (
	baseDPI          = 96
	logicalWidth     = 480
	logicalHeight    = 388
	dragBarHeight    = 40
	winCtrlWidth     = 42
	winCtrlHeight    = 34
	contentMarginX   = 28
	contentWidth     = logicalWidth - contentMarginX*2
	iconLogicalW     = 42
	iconLogicalH     = 48
	checkboxBoxSize  = 16
	controlRadius    = 7
	cardRadius       = 10
	checkboxRadius   = 4
	progressBarH     = 6
	focusRingOutset  = 2.5
	focusRingWidth   = 1.5
	footerButtonH    = 36
	footerButtonY    = 328
	footerButtonGap  = 10
	minProgressShown = 0.04
)

// ARGB 颜色常量（与 frontend/src/styles/tokens.css 绿格稿纸色板对齐）。
const (
	colPaper              uint32 = 0xFFF3F6F1
	colRaised             uint32 = 0xFFF8FAF7
	colLine               uint32 = 0xFFD8DFD8
	colLineFocus          uint32 = 0xFF8FA59B
	colChrome             uint32 = 0xFFE7ECE5
	colChromeHover        uint32 = 0xFFDCE3DA
	colChromePress        uint32 = 0xFFCFD8CD
	colInk                uint32 = 0xFF1D2B2A
	colMuted              uint32 = 0xFF5C6D68
	colDisabledInk        uint32 = 0xFFAAB5B0
	colAccent             uint32 = 0xFF2F7A5C
	colAccentHover        uint32 = 0xFF27684E
	colAccentPress        uint32 = 0xFF205640
	colDanger             uint32 = 0xFFA2493B
	colDangerHover        uint32 = 0xFF8E3E31
	colDangerPress        uint32 = 0xFF7A3429
	colWarnFill           uint32 = 0xFFF8ECE9
	colWarnBorder         uint32 = 0xFFE5C5BE
	colWarnInk            uint32 = 0xFF8E3E31
	colTrack              uint32 = 0xFFDFE6DD
	colWinHover           uint32 = 0xFFE3E9E1
	colWinPress           uint32 = 0xFFD6DFD4
	colCloseHoverFill     uint32 = 0xFFF1DDD8
	colClosePressFill     uint32 = 0xFFE6C8C0
	colCloseHoverInk      uint32 = 0xFF8E3E31
	colIconSheet          uint32 = 0xFFEEF2EA
	colIconBorder         uint32 = 0x2E1D2B2A
	colIconGrid           uint32 = 0x732F7A5C
	colCheckboxUncheckedB uint32 = 0xFFB6C2BC
	colOnPrimary          uint32 = 0xFFF8FAF7
	colPillFill           uint32 = 0xFFE7ECE5
	colPillBorder         uint32 = 0xFFD5DDD4
	colBadgeHalo          uint32 = 0xFFE2EEE8
)

// uiPhase 表示界面的三个主要阶段。
type uiPhase int

const (
	phaseReady uiPhase = iota
	phaseProgress
	phaseDone
)

// controlID 标识界面上可交互或可聚焦的控件。
type controlID int

const (
	ctrlNone controlID = iota
	ctrlMinimize
	ctrlClose
	ctrlBrowse
	ctrlCheckDesktop
	ctrlCheckOpenWith
	ctrlCheckDefaultApp
	ctrlCheckPurge
	ctrlCancel
	ctrlPrimary
	ctrlDoneDefaultSettings
	ctrlDoneSecondary
	ctrlDonePrimary
)

// rectF 描述逻辑坐标系下的矩形区域。
type rectF struct {
	X, Y, W, H float32
}

// contains 判断逻辑点是否落在矩形内。
func (r rectF) contains(x, y float32) bool {
	return r.W > 0 && r.H > 0 && x >= r.X && x < r.X+r.W && y >= r.Y && y < r.Y+r.H
}

// uiState 保存界面渲染与交互所需的全部状态。
type uiState struct {
	cfg                  Config
	phase                uiPhase
	opts                 Options
	warningText          string
	statusText           string
	targetProgress       float64
	displayProgress      float64
	hoverID              controlID
	pressID              controlID
	focusID              controlID
	showFocusRing        bool
	pathBoxFocused       bool
	hadExecError         bool
	completed            bool
	drawOuterBorder      bool
	forceDefaultPrompt   bool
	defaultPromptChecked bool
	defaultPromptNeeded  bool
	doneDetailResolved   bool
	doneDetailOverride   string
}

// layout 保存当前界面状态对应的所有区域坐标，渲染与命中检测共用同一套布局。
type layout struct {
	minimizeBtn     rectF
	closeBtn        rectF
	iconRect        rectF
	titleOriginX    float32
	titleOriginY    float32
	subtitleY       float32
	dirLabelY       float32
	dirBox          rectF
	browseBtn       rectF
	checkDesktop    rectF
	checkOpenWith   rectF
	checkDefaultApp rectF
	checkPurge      rectF
	warningBox      rectF
	progressCard    rectF
	progressLabel   rectF
	progressPct     rectF
	progressTrack   rectF
	progressPath    rectF
	doneCard        rectF
	doneBadgeY      float32
	doneHeadline    rectF
	doneDetail      rectF
	doneDefaultHint rectF
	cancelBtn       rectF
	primaryBtn      rectF
	doneDefaultBtn  rectF
	doneSecondBtn   rectF
	donePrimeBtn    rectF
}

// newUIState 根据配置初始化界面状态，并立即检查一次主程序运行状态。
func newUIState(cfg Config) *uiState {
	st := &uiState{
		cfg:   cfg,
		phase: phaseReady,
		opts: Options{
			InstallDir:       strings.TrimSpace(cfg.InitialDir),
			DesktopShortcut:  true,
			RegisterOpenWith: true,
			SetDefaultApp:    false,
			PurgeUserData:    false,
		},
	}
	if cfg.CheckAppRunning != nil && cfg.CheckAppRunning() {
		st.warningText = runningWarningText(cfg.Mode)
	}
	return st
}

// shouldShowDefaultPrompt 判断安装完成页是否需要提示前往 Windows 默认应用设置确认关联。
func shouldShowDefaultPrompt(st *uiState) bool {
	if st.phase != phaseDone || st.cfg.Mode != ModeInstall {
		return false
	}
	if st.forceDefaultPrompt {
		return true
	}
	if !st.opts.SetDefaultApp || st.cfg.NeedsSystemDefaultPrompt == nil {
		return false
	}
	if !st.defaultPromptChecked {
		st.defaultPromptNeeded = st.cfg.NeedsSystemDefaultPrompt()
		st.defaultPromptChecked = true
	}
	return st.defaultPromptNeeded
}

// resolveDoneDetail 解析完成页自定义说明文案，进入完成阶段后仅向回调求值一次。
func resolveDoneDetail(st *uiState) string {
	if st.phase != phaseDone || st.cfg.DoneDetailText == nil {
		return ""
	}
	if !st.doneDetailResolved {
		st.doneDetailOverride = strings.TrimSpace(st.cfg.DoneDetailText(st.opts))
		st.doneDetailResolved = true
	}
	return st.doneDetailOverride
}

// runningWarningText 返回对应模式下检测到主程序正在运行时的提示文案。
func runningWarningText(mode Mode) string {
	if mode == ModeUninstall {
		return "稿纸正在运行，请先关闭窗口以保存草稿，再点击“卸载”。"
	}
	return "稿纸正在运行，请先关闭窗口以保存草稿，再继续安装。"
}

// defaultProgressText 返回对应模式开始执行时的默认进度说明。
func defaultProgressText(mode Mode) string {
	if mode == ModeUninstall {
		return "正在移除程序文件与注册信息…"
	}
	return "正在写入程序文件…"
}

// formatVersionPill 规范化版本徽章文案，空版本返回空串以隐藏徽章。
func formatVersionPill(version string) string {
	v := strings.TrimSpace(version)
	if v == "" {
		return ""
	}
	if !strings.HasPrefix(v, "v") && !strings.HasPrefix(v, "V") {
		return "v" + v
	}
	return v
}

// computeLayout 根据当前状态计算所有视觉元素与交互区域的逻辑矩形。
func computeLayout(st *uiState) layout {
	l := layout{
		minimizeBtn:  rectF{X: logicalWidth - winCtrlWidth*2, Y: 0, W: winCtrlWidth, H: winCtrlHeight},
		closeBtn:     rectF{X: logicalWidth - winCtrlWidth, Y: 0, W: winCtrlWidth, H: winCtrlHeight},
		iconRect:     rectF{X: contentMarginX, Y: 32, W: iconLogicalW, H: iconLogicalH},
		titleOriginX: contentMarginX + iconLogicalW + 14,
		titleOriginY: 33,
		subtitleY:    62,
	}

	switch st.phase {
	case phaseReady:
		l.dirLabelY = 98
		if st.cfg.Mode == ModeInstall {
			const browseW float32 = 76
			const gap float32 = 8
			l.dirBox = rectF{X: contentMarginX, Y: 120, W: contentWidth - browseW - gap, H: 38}
			l.browseBtn = rectF{X: l.dirBox.X + l.dirBox.W + gap, Y: 120, W: browseW, H: 38}
			l.checkDesktop = rectF{X: contentMarginX, Y: 172, W: contentWidth, H: 26}
			l.checkOpenWith = rectF{X: contentMarginX, Y: 202, W: contentWidth, H: 26}
			l.checkDefaultApp = rectF{X: contentMarginX, Y: 232, W: contentWidth, H: 26}
			if st.warningText != "" {
				l.warningBox = rectF{X: contentMarginX, Y: 268, W: contentWidth, H: 44}
			}
			const primaryW float32 = 112
			l.primaryBtn = rectF{
				X: contentMarginX + contentWidth - primaryW,
				Y: footerButtonY,
				W: primaryW,
				H: footerButtonH,
			}
		} else {
			l.dirBox = rectF{X: contentMarginX, Y: 120, W: contentWidth, H: 38}
			l.checkPurge = rectF{X: contentMarginX, Y: 174, W: contentWidth, H: 42}
			if st.warningText != "" {
				l.warningBox = rectF{X: contentMarginX, Y: 236, W: contentWidth, H: 46}
			}
			const primaryW float32 = 96
			const cancelW float32 = 88
			l.primaryBtn = rectF{
				X: contentMarginX + contentWidth - primaryW,
				Y: footerButtonY,
				W: primaryW,
				H: footerButtonH,
			}
			l.cancelBtn = rectF{
				X: l.primaryBtn.X - footerButtonGap - cancelW,
				Y: footerButtonY,
				W: cancelW,
				H: footerButtonH,
			}
		}

	case phaseProgress:
		l.progressCard = rectF{X: contentMarginX, Y: 122, W: contentWidth, H: 136}
		l.progressLabel = rectF{X: contentMarginX + 20, Y: 150, W: contentWidth - 96, H: 22}
		l.progressPct = rectF{X: contentMarginX + contentWidth - 72, Y: 150, W: 52, H: 22}
		l.progressTrack = rectF{X: contentMarginX + 20, Y: 186, W: contentWidth - 40, H: progressBarH}
		l.progressPath = rectF{X: contentMarginX + 20, Y: 208, W: contentWidth - 40, H: 20}

	case phaseDone:
		showDefaultPrompt := shouldShowDefaultPrompt(st)
		if showDefaultPrompt {
			l.doneCard = rectF{X: contentMarginX, Y: 106, W: contentWidth, H: 192}
			l.doneBadgeY = l.doneCard.Y + 40
			l.doneHeadline = rectF{X: l.doneCard.X + 16, Y: l.doneCard.Y + 70, W: l.doneCard.W - 32, H: 24}
			l.doneDetail = rectF{X: l.doneCard.X + 18, Y: l.doneCard.Y + 98, W: l.doneCard.W - 36, H: 40}
			l.doneDefaultHint = rectF{X: l.doneCard.X + 18, Y: l.doneCard.Y + 144, W: l.doneCard.W - 36, H: 34}
		} else {
			l.doneCard = rectF{X: contentMarginX, Y: 114, W: contentWidth, H: 162}
			l.doneBadgeY = l.doneCard.Y + 44
			l.doneHeadline = rectF{X: l.doneCard.X + 16, Y: l.doneCard.Y + 76, W: l.doneCard.W - 32, H: 24}
			l.doneDetail = rectF{X: l.doneCard.X + 18, Y: l.doneCard.Y + 106, W: l.doneCard.W - 36, H: 40}
		}

		if st.cfg.Mode == ModeInstall {
			const primaryW float32 = 108
			const secondW float32 = 88
			if showDefaultPrompt {
				const defaultBtnW float32 = 136
				l.doneDefaultBtn = rectF{
					X: contentMarginX,
					Y: footerButtonY,
					W: defaultBtnW,
					H: footerButtonH,
				}
			}
			l.donePrimeBtn = rectF{
				X: contentMarginX + contentWidth - primaryW,
				Y: footerButtonY,
				W: primaryW,
				H: footerButtonH,
			}
			l.doneSecondBtn = rectF{
				X: l.donePrimeBtn.X - footerButtonGap - secondW,
				Y: footerButtonY,
				W: secondW,
				H: footerButtonH,
			}
		} else {
			const primaryW float32 = 96
			l.donePrimeBtn = rectF{
				X: contentMarginX + contentWidth - primaryW,
				Y: footerButtonY,
				W: primaryW,
				H: footerButtonH,
			}
		}
	}

	return l
}

// hitTestControl 判断逻辑坐标命中的可交互控件，不含禁用状态的关闭按钮。
func hitTestControl(st *uiState, l layout, lx, ly float32) controlID {
	if l.minimizeBtn.contains(lx, ly) {
		return ctrlMinimize
	}
	if l.closeBtn.contains(lx, ly) {
		if st.phase == phaseProgress {
			return ctrlNone
		}
		return ctrlClose
	}

	switch st.phase {
	case phaseReady:
		if st.cfg.Mode == ModeInstall {
			if l.browseBtn.contains(lx, ly) {
				return ctrlBrowse
			}
			if l.checkDesktop.contains(lx, ly) {
				return ctrlCheckDesktop
			}
			if l.checkOpenWith.contains(lx, ly) {
				return ctrlCheckOpenWith
			}
			if l.checkDefaultApp.contains(lx, ly) {
				return ctrlCheckDefaultApp
			}
			if l.primaryBtn.contains(lx, ly) {
				return ctrlPrimary
			}
		} else {
			if l.checkPurge.contains(lx, ly) {
				return ctrlCheckPurge
			}
			if l.cancelBtn.contains(lx, ly) {
				return ctrlCancel
			}
			if l.primaryBtn.contains(lx, ly) {
				return ctrlPrimary
			}
		}
	case phaseDone:
		if l.doneDefaultBtn.contains(lx, ly) {
			return ctrlDoneDefaultSettings
		}
		if l.doneSecondBtn.contains(lx, ly) {
			return ctrlDoneSecondary
		}
		if l.donePrimeBtn.contains(lx, ly) {
			return ctrlDonePrimary
		}
	}
	return ctrlNone
}

// isDragRegion 判断逻辑坐标是否位于顶部可拖动标题区（排除右上角窗口按钮）。
func isDragRegion(l layout, lx, ly float32) bool {
	if ly < 0 || ly >= dragBarHeight {
		return false
	}
	if l.minimizeBtn.contains(lx, ly) || l.closeBtn.contains(lx, ly) {
		return false
	}
	return true
}

// focusOrder 返回当前界面状态下 Tab 键盘导航的控件顺序。
func focusOrder(st *uiState) []controlID {
	switch st.phase {
	case phaseReady:
		if st.cfg.Mode == ModeInstall {
			return []controlID{ctrlBrowse, ctrlCheckDesktop, ctrlCheckOpenWith, ctrlCheckDefaultApp, ctrlPrimary}
		}
		return []controlID{ctrlCheckPurge, ctrlCancel, ctrlPrimary}
	case phaseDone:
		if st.cfg.Mode == ModeInstall {
			if shouldShowDefaultPrompt(st) {
				return []controlID{ctrlDoneDefaultSettings, ctrlDoneSecondary, ctrlDonePrimary}
			}
			return []controlID{ctrlDoneSecondary, ctrlDonePrimary}
		}
		return []controlID{ctrlDonePrimary}
	default:
		return nil
	}
}

// stepFocus 沿 Tab 或 Shift+Tab 方向推进键盘焦点，并开启焦点环显示。
func stepFocus(st *uiState, delta int) bool {
	order := focusOrder(st)
	if len(order) == 0 {
		st.focusID = ctrlNone
		st.showFocusRing = false
		return false
	}
	idx := -1
	for i, id := range order {
		if id == st.focusID {
			idx = i
			break
		}
	}
	if idx < 0 {
		if delta >= 0 {
			st.focusID = order[0]
		} else {
			st.focusID = order[len(order)-1]
		}
	} else {
		next := (idx + delta) % len(order)
		if next < 0 {
			next += len(order)
		}
		st.focusID = order[next]
	}
	st.showFocusRing = true
	return true
}

// controlRect 返回指定控件在当前布局中的逻辑矩形。
func controlRect(l layout, id controlID) rectF {
	switch id {
	case ctrlMinimize:
		return l.minimizeBtn
	case ctrlClose:
		return l.closeBtn
	case ctrlBrowse:
		return l.browseBtn
	case ctrlCheckDesktop:
		return l.checkDesktop
	case ctrlCheckOpenWith:
		return l.checkOpenWith
	case ctrlCheckDefaultApp:
		return l.checkDefaultApp
	case ctrlCheckPurge:
		return l.checkPurge
	case ctrlCancel:
		return l.cancelBtn
	case ctrlPrimary:
		return l.primaryBtn
	case ctrlDoneDefaultSettings:
		return l.doneDefaultBtn
	case ctrlDoneSecondary:
		return l.doneSecondBtn
	case ctrlDonePrimary:
		return l.donePrimeBtn
	default:
		return rectF{}
	}
}

// scaleSize 将逻辑像素按目标 DPI 换算为整数物理像素。
func scaleSize(logical, dpi int) int {
	if dpi <= 0 {
		dpi = baseDPI
	}
	return int(math.Round(float64(logical) * float64(dpi) / float64(baseDPI)))
}

// truncateMiddlePath 在文本超过宽度上限时对路径做中间省略，保留盘符前缀与末尾目录名。
func truncateMiddlePath(path string, maxWidth float32, measure func(string) float32) string {
	if path == "" || maxWidth <= 0 || measure(path) <= maxWidth {
		return path
	}
	runes := []rune(path)
	if len(runes) <= 5 {
		return path
	}
	// 尽量保留盘符根目录与末尾目录，避免只剩难以辨认的碎片。
	ellipsis := "…"
	if measure(ellipsis) >= maxWidth {
		return ellipsis
	}

	best := ellipsis
	low, high := 2, len(runes)-1
	for low <= high {
		mid := (low + high) / 2
		// 末尾目录信息量更高，优先多分一点字符给后半段。
		headLen := mid * 2 / 5
		if headLen < 3 && len(runes) >= 3 {
			headLen = 3
		}
		tailLen := mid - headLen
		if tailLen < 1 {
			tailLen = 1
			headLen = mid - tailLen
		}
		if headLen < 1 {
			headLen = 1
		}
		if headLen+tailLen >= len(runes) {
			high = mid - 1
			continue
		}
		cand := string(runes[:headLen]) + ellipsis + string(runes[len(runes)-tailLen:])
		if measure(cand) <= maxWidth {
			best = cand
			low = mid + 1
		} else {
			high = mid - 1
		}
	}
	return best
}

// applyPreviewState 将指定名称的静态预览状态注入 uiState，供自动化截图渲染使用。
func applyPreviewState(st *uiState, statePreview string) bool {
	st.forceDefaultPrompt = false
	st.defaultPromptChecked = false
	st.defaultPromptNeeded = false
	st.doneDetailResolved = false
	st.doneDetailOverride = ""
	switch strings.ToLower(strings.TrimSpace(statePreview)) {
	case "", "ready":
		st.phase = phaseReady
		st.warningText = ""
		return true
	case "running-warn":
		st.phase = phaseReady
		st.warningText = runningWarningText(st.cfg.Mode)
		return true
	case "progress":
		st.phase = phaseProgress
		st.warningText = ""
		st.targetProgress = 0.58
		st.displayProgress = 0.58
		st.statusText = defaultProgressText(st.cfg.Mode)
		return true
	case "done":
		st.phase = phaseDone
		st.warningText = ""
		st.targetProgress = 1.0
		st.displayProgress = 1.0
		st.completed = true
		_ = resolveDoneDetail(st)
		return true
	case "done-default-prompt":
		st.phase = phaseDone
		st.warningText = ""
		st.opts.SetDefaultApp = true
		st.forceDefaultPrompt = true
		st.targetProgress = 1.0
		st.displayProgress = 1.0
		st.completed = true
		_ = resolveDoneDetail(st)
		return true
	default:
		return false
	}
}
