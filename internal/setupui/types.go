// 本文件定义安装与卸载界面的公开接口、配色常量、界面状态与逻辑布局计算。
package setupui

import (
	"fmt"
	"math"
	"strings"
)

// Mode 指定向导运行在安装还是卸载模式。
type Mode int

const (
	ModeInstall Mode = iota
	ModeUninstall
)

// ThemeMode 控制向导配色主题：跟随系统、强制浅色或强制深色。
type ThemeMode int

const (
	ThemeAuto ThemeMode = iota
	ThemeLight
	ThemeDark
)

// SpaceInfo 描述目标安装目录所在磁盘卷的预计占用、可用空间与内联警告。
type SpaceInfo struct {
	RequiredBytes uint64
	FreeBytes     uint64
	HasFreeInfo   bool
	Warning       string
}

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
	Theme                    ThemeMode
	Version                  string
	ExistingVersion          string
	InitialDir               string
	HasInitialPrefs          bool
	InitialDesktop           bool
	InitialOpenWith          bool
	InitialDefaultApp        bool
	PurgeSubLabel            string
	QueryDirSpace            func(dir string) SpaceInfo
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
	baseDPI               = 96
	logicalWidth          = 480
	logicalHeight         = 388
	dragBarHeight         = 40
	winCtrlWidth          = 42
	winCtrlHeight         = 34
	contentMarginX        = 28
	contentWidth          = logicalWidth - contentMarginX*2
	iconLogicalW          = 42
	iconLogicalH          = 48
	checkboxBoxSize       = 16
	controlRadius         = 7
	cardRadius            = 10
	checkboxRadius        = 4
	progressBarH          = 6
	focusRingOutset       = 2.5
	focusRingWidth        = 1.5
	footerButtonH         = 36
	footerButtonY         = 328
	footerButtonGap       = 10
	minWarningFooterGap   = 16
	installWarnMinH       = 44
	uninstallWarnMinH     = 46
	maxWarningBoxH        = 180
	warningTextPadX       = 31
	warningTextPadY       = 16
	warningFontSize       = 12
	minProgressShown      = 0.04
	defaultPurgeSubLabel  = `个人偏好、草稿、下载字体与红笔标注（%AppData%\Foolscap）`
)

// palette 汇总向导浅色或深色主题所需的全部 ARGB 颜色及 DWM 边框 RGB。
type palette struct {
	paper              uint32
	raised             uint32
	line               uint32
	lineFocus          uint32
	chrome             uint32
	chromeHover        uint32
	chromePress        uint32
	ink                uint32
	muted              uint32
	disabledInk        uint32
	accent             uint32
	accentHover        uint32
	accentPress        uint32
	accentBright       uint32
	danger             uint32
	dangerHover        uint32
	dangerPress        uint32
	warnFill           uint32
	warnBorder         uint32
	warnInk            uint32
	warnAccent         uint32
	track              uint32
	winHover           uint32
	winPress           uint32
	closeHoverFill     uint32
	closePressFill     uint32
	closeHoverInk      uint32
	iconSheet          uint32
	iconBorder         uint32
	iconFlap           uint32
	checkboxUncheckedB uint32
	onPrimary          uint32
	pillFill           uint32
	pillBorder         uint32
	badgeHalo          uint32
	borderR            byte
	borderG            byte
	borderB            byte
}

// 浅色纸墨色板（与 frontend/src/styles/tokens.css 绿格稿纸主题对齐）。
var lightPalette = palette{
	paper:              0xFFF3F6F1,
	raised:             0xFFF8FAF7,
	line:               0xFFD8DFD8,
	lineFocus:          0xFF8FA59B,
	chrome:             0xFFE7ECE5,
	chromeHover:        0xFFDCE3DA,
	chromePress:        0xFFCFD8CD,
	ink:                0xFF1D2B2A,
	muted:              0xFF5C6D68,
	disabledInk:        0xFFAAB5B0,
	accent:             0xFF2F7A5C,
	accentHover:        0xFF27684E,
	accentPress:        0xFF205640,
	accentBright:       0xFF2F7A5C,
	danger:             0xFFA2493B,
	dangerHover:        0xFF8E3E31,
	dangerPress:        0xFF7A3429,
	warnFill:           0xFFF8ECE9,
	warnBorder:         0xFFE5C5BE,
	warnInk:            0xFF8E3E31,
	warnAccent:         0xFFA2493B,
	track:              0xFFDFE6DD,
	winHover:           0xFFE3E9E1,
	winPress:           0xFFD6DFD4,
	closeHoverFill:     0xFFF1DDD8,
	closePressFill:     0xFFE6C8C0,
	closeHoverInk:      0xFF8E3E31,
	iconSheet:          0xFFF3F6F1,
	iconBorder:         0x521D2B2A,
	iconFlap:           0xFFD7E5DD,
	checkboxUncheckedB: 0xFFB6C2BC,
	onPrimary:          0xFFF8FAF7,
	pillFill:           0xFFE7ECE5,
	pillBorder:         0xFFD5DDD4,
	badgeHalo:          0xFFE2EEE8,
	borderR:            0xD8,
	borderG:            0xDF,
	borderB:            0xD8,
}

// 深色纸墨色板（与 frontend/src/styles/tokens.css 深色种子 #171D1C / #DBE4DF / #56BB8E 对齐，并保证按钮与警示条达到 WCAG AA 对比度）。
var darkPalette = palette{
	paper:              0xFF171D1C,
	raised:             0xFF1E2624,
	line:               0xFF2E3A37,
	lineFocus:          0xFF65887A,
	chrome:             0xFF26302E,
	chromeHover:        0xFF2E3A37,
	chromePress:        0xFF374541,
	ink:                0xFFDBE4DF,
	muted:              0xFF8EA099,
	disabledInk:        0xFF54635E,
	accent:             0xFF2E7D5B,
	accentHover:        0xFF378F69,
	accentPress:        0xFF25684B,
	accentBright:       0xFF56BB8E,
	danger:             0xFFB54F40,
	dangerHover:        0xFFC45949,
	dangerPress:        0xFF9C4134,
	warnFill:           0xFF2A1D1B,
	warnBorder:         0xFF5C3631,
	warnInk:            0xFFF0B6AC,
	warnAccent:         0xFFD66858,
	track:              0xFF2A3532,
	winHover:           0xFF26302E,
	winPress:           0xFF303C39,
	closeHoverFill:     0xFF4A231E,
	closePressFill:     0xFF5C2A24,
	closeHoverInk:      0xFFF3BDB4,
	iconSheet:          0xFF232D2A,
	iconBorder:         0x52DBE4DF,
	iconFlap:           0xFF2B4239,
	checkboxUncheckedB: 0xFF4A5A55,
	onPrimary:          0xFFF5FAF7,
	pillFill:           0xFF242E2C,
	pillBorder:         0xFF34423E,
	badgeHalo:          0xFF21392F,
	borderR:            0x2E,
	borderG:            0x3A,
	borderB:            0x37,
}

// systemDarkThemeFn 允许单元测试覆盖系统深浅色检测，默认读取 Windows 个性化注册表。
var systemDarkThemeFn = isSystemDarkMode

// resolveDarkMode 根据 ThemeMode 配置与当前系统偏好决定是否启用深色主题。
func resolveDarkMode(mode ThemeMode) bool {
	switch mode {
	case ThemeLight:
		return false
	case ThemeDark:
		return true
	default:
		if systemDarkThemeFn != nil {
			return systemDarkThemeFn()
		}
		return false
	}
}

// activePalette 返回当前界面状态应使用的色板。
func activePalette(st *uiState) palette {
	if st != nil && st.darkMode {
		return darkPalette
	}
	return lightPalette
}

// installKind 区分安装向导的全新安装、版本升级与同版本覆盖重装三种场景。
type installKind int

const (
	installFresh installKind = iota
	installUpgrade
	installReinstall
)

// detectInstallKind 根据已安装版本与目标版本判定当前安装动作类型。
func detectInstallKind(cfg Config) installKind {
	if cfg.Mode != ModeInstall {
		return installFresh
	}
	existing := normalizeVersionTag(cfg.ExistingVersion)
	if existing == "" {
		return installFresh
	}
	target := normalizeVersionTag(cfg.Version)
	if target != "" && strings.EqualFold(existing, target) {
		return installReinstall
	}
	return installUpgrade
}

// normalizeVersionTag 去除版本号前后空白与前导 v/V，便于跨来源比较。
func normalizeVersionTag(raw string) string {
	s := strings.TrimSpace(raw)
	if strings.HasPrefix(s, "v") || strings.HasPrefix(s, "V") {
		s = strings.TrimSpace(s[1:])
	}
	return s
}

// installPrimaryButtonLabel 返回安装向导主操作按钮文案。
func installPrimaryButtonLabel(cfg Config) string {
	switch detectInstallKind(cfg) {
	case installUpgrade:
		return "立即升级"
	case installReinstall:
		return "重新安装"
	default:
		return "立即安装"
	}
}

// installDoneHeadline 返回完成页主标题文案。
func installDoneHeadline(cfg Config) string {
	if cfg.Mode == ModeUninstall {
		return "卸载完成"
	}
	if detectInstallKind(cfg) == installUpgrade {
		return "升级完成"
	}
	return "安装完成"
}

// formatByteSizeUI 将字节数格式化为简洁易读的容量文本，保持 setupui 与 setup 解耦。
func formatByteSizeUI(bytes uint64) string {
	const (
		kb = 1024
		mb = 1024 * kb
		gb = 1024 * mb
	)
	switch {
	case bytes >= gb:
		return fmt.Sprintf("%.1f GB", float64(bytes)/float64(gb))
	case bytes >= 10*mb:
		return fmt.Sprintf("%.0f MB", float64(bytes)/float64(mb))
	case bytes >= mb:
		return fmt.Sprintf("%.1f MB", float64(bytes)/float64(mb))
	case bytes >= kb:
		return fmt.Sprintf("%.0f KB", float64(bytes)/float64(kb))
	default:
		return fmt.Sprintf("%d B", bytes)
	}
}

// formatSpaceCaption 拼接“预计占用 X · 可用 Y”轻量元数据文案。
func formatSpaceCaption(info SpaceInfo) string {
	switch {
	case info.RequiredBytes > 0 && info.HasFreeInfo:
		return fmt.Sprintf("预计占用 %s · 可用 %s", formatByteSizeUI(info.RequiredBytes), formatByteSizeUI(info.FreeBytes))
	case info.HasFreeInfo:
		return fmt.Sprintf("可用 %s", formatByteSizeUI(info.FreeBytes))
	case info.RequiredBytes > 0:
		return fmt.Sprintf("预计占用 %s", formatByteSizeUI(info.RequiredBytes))
	default:
		return ""
	}
}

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
	darkMode             bool
	phase                uiPhase
	opts                 Options
	spaceInfo            SpaceInfo
	warningText          string
	isRunningWarning     bool
	statusText           string
	targetProgress       float64
	displayProgress      float64
	hoverID              controlID
	pressID              controlID
	focusID              controlID
	showFocusRing        bool
	pathBoxFocused       bool
	pathCopied           bool
	hadExecError         bool
	completed            bool
	drawOuterBorder      bool
	forceDefaultPrompt   bool
	defaultPromptChecked bool
	defaultPromptNeeded  bool
	doneDetailResolved   bool
	doneDetailOverride   string
	warningMeasureFn     func(text string, maxW float32) float32
}

// layout 保存当前界面状态对应的所有区域坐标，渲染与命中检测共用同一套布局。
type layout struct {
	windowHeight    float32
	minimizeBtn     rectF
	closeBtn        rectF
	iconRect        rectF
	titleOriginX    float32
	titleOriginY    float32
	subtitleY       float32
	dirLabelY       float32
	dirMetaRect     rectF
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

// newUIState 根据配置初始化界面状态，并立即检查磁盘空间与主程序运行状态。
func newUIState(cfg Config) *uiState {
	opts := Options{
		InstallDir:       strings.TrimSpace(cfg.InitialDir),
		DesktopShortcut:  true,
		RegisterOpenWith: true,
		SetDefaultApp:    false,
		PurgeUserData:    false,
	}
	if cfg.Mode == ModeInstall && cfg.HasInitialPrefs {
		opts.DesktopShortcut = cfg.InitialDesktop
		opts.RegisterOpenWith = cfg.InitialOpenWith
		opts.SetDefaultApp = cfg.InitialDefaultApp
	}

	st := &uiState{
		cfg:      cfg,
		darkMode: resolveDarkMode(cfg.Theme),
		phase:    phaseReady,
		opts:     opts,
	}
	if cfg.Mode == ModeInstall && cfg.QueryDirSpace != nil {
		st.spaceInfo = cfg.QueryDirSpace(st.opts.InstallDir)
	}
	if cfg.CheckAppRunning != nil && cfg.CheckAppRunning() {
		st.isRunningWarning = true
		st.warningText = runningWarningText(cfg.Mode)
	} else if st.spaceInfo.Warning != "" {
		st.warningText = st.spaceInfo.Warning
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
func defaultProgressText(cfg Config) string {
	if cfg.Mode == ModeUninstall {
		return "正在移除程序文件与注册信息…"
	}
	switch detectInstallKind(cfg) {
	case installUpgrade:
		return "正在升级…"
	case installReinstall:
		return "正在重新安装…"
	default:
		return "正在写入程序文件…"
	}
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

// estimateWrappedTextHeight 在无 GDI+ 画布时按字符宽度估算多行折行逻辑高度，保证布局与单测确定性。
func estimateWrappedTextHeight(text string, maxWidth, fontSize float32) float32 {
	if text == "" || maxWidth <= 0 || fontSize <= 0 {
		return 0
	}
	totalLines := 0
	paragraphs := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	for _, para := range paragraphs {
		if para == "" {
			totalLines++
			continue
		}
		lines := 1
		var lineW float32
		for _, r := range para {
			rw := fontSize * 1.02
			if r < 0x80 {
				rw = fontSize * 0.56
			}
			if lineW > 0 && lineW+rw > maxWidth {
				lines++
				lineW = rw
			} else {
				lineW += rw
			}
		}
		totalLines += lines
	}
	if totalLines < 1 {
		totalLines = 1
	}
	return float32(totalLines) * fontSize * 1.42
}

// measureWarningBoxHeight 根据折行文本高度动态计算警示条所需逻辑高度，防止多行错误文案裁切或覆盖底部按钮。
func measureWarningBoxHeight(st *uiState, boxWidth float32, minH float32) float32 {
	if st == nil || st.warningText == "" {
		return 0
	}
	textW := boxWidth - warningTextPadX
	if textW <= 0 {
		return minH
	}
	var textH float32
	if st.warningMeasureFn != nil {
		textH = st.warningMeasureFn(st.warningText, textW)
	}
	if textH <= 0 {
		textH = estimateWrappedTextHeight(st.warningText, textW, warningFontSize)
	}
	needed := float32(math.Ceil(float64(textH))) + warningTextPadY
	if needed < minH {
		needed = minH
	}
	if needed > maxWarningBoxH {
		needed = maxWarningBoxH
	}
	return needed
}

// computeLayout 根据当前状态计算所有视觉元素与交互区域的逻辑矩形。
func computeLayout(st *uiState) layout {
	l := layout{
		windowHeight: logicalHeight,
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
		l.dirMetaRect = rectF{X: contentMarginX + 96, Y: l.dirLabelY, W: contentWidth - 96, H: 18}
		footerY := float32(footerButtonY)
		if st.cfg.Mode == ModeInstall {
			const browseW float32 = 76
			const gap float32 = 8
			l.dirBox = rectF{X: contentMarginX, Y: 120, W: contentWidth - browseW - gap, H: 38}
			l.browseBtn = rectF{X: l.dirBox.X + l.dirBox.W + gap, Y: 120, W: browseW, H: 38}
			l.checkDesktop = rectF{X: contentMarginX, Y: 172, W: contentWidth, H: 26}
			l.checkOpenWith = rectF{X: contentMarginX, Y: 202, W: contentWidth, H: 26}
			l.checkDefaultApp = rectF{X: contentMarginX, Y: 232, W: contentWidth, H: 26}
			if st.warningText != "" {
				warnH := measureWarningBoxHeight(st, contentWidth, installWarnMinH)
				l.warningBox = rectF{X: contentMarginX, Y: 268, W: contentWidth, H: warnH}
				if overflow := l.warningBox.Y + l.warningBox.H + minWarningFooterGap - footerY; overflow > 0 {
					footerY += overflow
					l.windowHeight = logicalHeight + overflow
				}
			}
			const primaryW float32 = 112
			l.primaryBtn = rectF{
				X: contentMarginX + contentWidth - primaryW,
				Y: footerY,
				W: primaryW,
				H: footerButtonH,
			}
		} else {
			l.dirBox = rectF{X: contentMarginX, Y: 120, W: contentWidth, H: 38}
			l.checkPurge = rectF{X: contentMarginX, Y: 174, W: contentWidth, H: 42}
			if st.warningText != "" {
				warnH := measureWarningBoxHeight(st, contentWidth, uninstallWarnMinH)
				l.warningBox = rectF{X: contentMarginX, Y: 236, W: contentWidth, H: warnH}
				if overflow := l.warningBox.Y + l.warningBox.H + minWarningFooterGap - footerY; overflow > 0 {
					footerY += overflow
					l.windowHeight = logicalHeight + overflow
				}
			}
			const primaryW float32 = 96
			const cancelW float32 = 88
			l.primaryBtn = rectF{
				X: contentMarginX + contentWidth - primaryW,
				Y: footerY,
				W: primaryW,
				H: footerButtonH,
			}
			l.cancelBtn = rectF{
				X: l.primaryBtn.X - footerButtonGap - cancelW,
				Y: footerY,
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
	st.isRunningWarning = false
	switch strings.ToLower(strings.TrimSpace(statePreview)) {
	case "", "ready":
		st.phase = phaseReady
		if st.cfg.Mode == ModeInstall && st.spaceInfo.Warning != "" {
			st.warningText = st.spaceInfo.Warning
		} else {
			st.warningText = ""
		}
		return true
	case "running-warn":
		st.phase = phaseReady
		st.isRunningWarning = true
		st.warningText = runningWarningText(st.cfg.Mode)
		return true
	case "long-error":
		st.phase = phaseReady
		if st.cfg.Mode == ModeUninstall {
			st.warningText = "无法移除程序文件：检测到 D:\\Foolscap\\foolscap.exe 仍被外部进程占用（错误码 32），且卸载注册表写入返回访问被拒绝。\n请关闭所有稿纸窗口或终端占用后，再次点击“卸载”重试。"
		} else {
			st.warningText = "无法写入目标目录 D:\\Foolscap\\foolscap.exe：文件正被其他程序占用（错误码 32），或当前磁盘剩余空间不足 32 MB。\n请关闭运行中的稿纸窗口、检查防病毒拦截设置或更换安装路径后重试。"
		}
		return true
	case "progress":
		st.phase = phaseProgress
		st.warningText = ""
		st.targetProgress = 0.58
		st.displayProgress = 0.58
		st.statusText = defaultProgressText(st.cfg)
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
