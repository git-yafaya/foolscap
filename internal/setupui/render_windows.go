// 本文件负责将界面状态绘制到离屏 GDI+ 画布，并提供无窗口静态预览 PNG 渲染接口。
package setupui

import (
	"fmt"
	"math"
	"strings"
	"unsafe"
)

// RenderPreviewPNG 以指定 DPI 和状态名离屏渲染界面截图到 PNG 文件，无需创建真实窗口。
func RenderPreviewPNG(cfg Config, statePreview string, dpi int, outPath string) error {
	if dpi <= 0 {
		dpi = baseDPI
	}
	if err := acquireGdiplus(); err != nil {
		return err
	}
	defer releaseGdiplus()

	st := newUIState(cfg)
	st.drawOuterBorder = true
	if !applyPreviewState(st, statePreview) {
		return fmt.Errorf("不支持的预览状态 %q（仅支持 ready、running-warn、long-error、progress、done、done-default-prompt）", statePreview)
	}

	var l layout
	if st.warningText != "" {
		scratch, err := newOffscreenCanvas(16, 16, dpi)
		if err != nil {
			return err
		}
		st.warningMeasureFn = func(text string, maxW float32) float32 {
			return scratch.measureWrappedTextHeight(text, maxW, warningFontSize, fwRegular)
		}
		l = computeLayout(st)
		st.warningMeasureFn = nil
		scratch.close()
	} else {
		l = computeLayout(st)
	}

	w := scaleSize(logicalWidth, dpi)
	h := scaleSize(int(math.Ceil(float64(l.windowHeight))), dpi)
	canvas, err := newOffscreenCanvas(w, h, dpi)
	if err != nil {
		return err
	}
	defer canvas.close()

	st.warningMeasureFn = func(text string, maxW float32) float32 {
		return canvas.measureWrappedTextHeight(text, maxW, warningFontSize, fwRegular)
	}
	renderUI(canvas, st)
	st.warningMeasureFn = nil
	return canvas.savePNG(outPath)
}

// renderUI 将完整的一帧向导卡片绘制到离屏画布。
func renderUI(c *offscreenCanvas, st *uiState) {
	if st.warningMeasureFn == nil && st.warningText != "" {
		st.warningMeasureFn = func(text string, maxW float32) float32 {
			return c.measureWrappedTextHeight(text, maxW, warningFontSize, fwRegular)
		}
		defer func() { st.warningMeasureFn = nil }()
	}

	l := computeLayout(st)
	pal := activePalette(st)

	c.clear(pal.paper)
	drawWindowControls(c, st, l, pal)
	drawHeader(c, st, l, pal)

	switch st.phase {
	case phaseReady:
		drawReadyBody(c, st, l, pal)
	case phaseProgress:
		drawProgressBody(c, st, l, pal)
	case phaseDone:
		drawDoneBody(c, st, l, pal)
	}

	drawFocusRing(c, st, l, pal)

	if st.drawOuterBorder {
		c.strokeRoundedRectInset(rectF{X: 0, Y: 0, W: logicalWidth, H: l.windowHeight}, 0, 1, pal.line)
	}
}

// drawWindowControls 绘制右上角最小化与关闭按钮，执行中禁用关闭按钮。
func drawWindowControls(c *offscreenCanvas, st *uiState, l layout, pal palette) {
	// 最小化按钮。
	minBg := uint32(0)
	minInk := pal.muted
	if st.pressID == ctrlMinimize {
		minBg = pal.winPress
		minInk = pal.ink
	} else if st.hoverID == ctrlMinimize {
		minBg = pal.winHover
		minInk = pal.ink
	}
	if minBg != 0 {
		c.fillRoundedRect(l.minimizeBtn, 0, minBg)
	}
	mcx := c.s(l.minimizeBtn.X + l.minimizeBtn.W/2)
	mcy := c.s(l.minimizeBtn.Y + l.minimizeBtn.H/2)
	halfLine := c.s(5)
	c.drawRoundLinePx(mcx-halfLine, mcy, mcx+halfLine, mcy, c.s(1.25), minInk)

	// 关闭按钮（写入或移除文件期间禁用，防止半途中断）。
	closeDisabled := st.phase == phaseProgress
	closeBg := uint32(0)
	closeInk := pal.muted
	if closeDisabled {
		closeInk = pal.disabledInk
	} else if st.pressID == ctrlClose {
		closeBg = pal.closePressFill
		closeInk = pal.closeHoverInk
	} else if st.hoverID == ctrlClose {
		closeBg = pal.closeHoverFill
		closeInk = pal.closeHoverInk
	}
	if closeBg != 0 {
		c.fillRoundedRect(l.closeBtn, 0, closeBg)
	}
	ccx := c.s(l.closeBtn.X + l.closeBtn.W/2)
	ccy := c.s(l.closeBtn.Y + l.closeBtn.H/2)
	crossHalf := c.s(4.2)
	stroke := c.s(1.3)
	c.drawRoundLinePx(ccx-crossHalf, ccy-crossHalf, ccx+crossHalf, ccy+crossHalf, stroke, closeInk)
	c.drawRoundLinePx(ccx+crossHalf, ccy-crossHalf, ccx-crossHalf, ccy+crossHalf, stroke, closeInk)
}

// addArcCapsuleFigures 用多段圆头胶囊细分逼近圆弧描边，保证与直线胶囊具有一致的绕向以供单次 Winding 填充。
func addArcCapsuleFigures(path uintptr, cx, cy, radius, startRad, endRad, width float32) {
	const steps = 16
	prevX := cx + radius*float32(math.Cos(float64(startRad)))
	prevY := cy + radius*float32(math.Sin(float64(startRad)))
	for i := 1; i <= steps; i++ {
		t := startRad + (endRad-startRad)*float32(i)/steps
		curX := cx + radius*float32(math.Cos(float64(t)))
		curY := cy + radius*float32(math.Sin(float64(t)))
		addCapsuleFigure(path, prevX, prevY, curX, curY, width)
		prevX, prevY = curX, curY
	}
}

// drawFoolscapIcon 按 frontend/public/icon.svg 的几何比例矢量绘制现代折角稿纸图标。
func drawFoolscapIcon(c *offscreenCanvas, rc rectF, pal palette) {
	// icon.svg 纸张外框位于 viewBox(0..64) 的 (9, 5) 尺寸 46×54，右上角 (42, 5)->(55, 18) 折角。
	const (
		sheetX = 9.0
		sheetY = 5.0
		sheetW = 46.0
		sheetH = 54.0
	)
	pr := c.sr(rc)
	ux := pr.W / sheetW
	uy := pr.H / sheetH
	u := ux
	if uy < u {
		u = uy
	}
	ox := pr.X + (pr.W-sheetW*u)/2
	oy := pr.Y + (pr.H-sheetH*u)/2

	mx := func(v float32) float32 { return ox + (v-sheetX)*u }
	my := func(v float32) float32 { return oy + (v-sheetY)*u }
	ms := func(v float32) float32 { return v * u }

	// 1. 折角纸张底色：三圆角 (r=8) + 右上 45° 裁切折线 (42,5)->(55,18)。
	var sheetPath uintptr
	if st, _, _ := procGdipCreatePath.Call(fillModeWinding, uintptr(unsafe.Pointer(&sheetPath))); st == 0 && sheetPath != 0 {
		defer procGdipDeletePath.Call(sheetPath)
		kSheet := ms(8) * bezierCircleKappa
		procGdipStartPathFigure.Call(sheetPath)
		topAndRight := [4]gpPointF{
			{X: mx(17), Y: my(5)},
			{X: mx(42), Y: my(5)},
			{X: mx(55), Y: my(18)},
			{X: mx(55), Y: my(51)},
		}
		brArc := [4]gpPointF{
			{X: mx(55), Y: my(51)},
			{X: mx(55), Y: my(51) + kSheet},
			{X: mx(47) + kSheet, Y: my(59)},
			{X: mx(47), Y: my(59)},
		}
		blArc := [4]gpPointF{
			{X: mx(17), Y: my(59)},
			{X: mx(17) - kSheet, Y: my(59)},
			{X: mx(9), Y: my(51) + kSheet},
			{X: mx(9), Y: my(51)},
		}
		tlArc := [4]gpPointF{
			{X: mx(9), Y: my(13)},
			{X: mx(9), Y: my(13) - kSheet},
			{X: mx(17) - kSheet, Y: my(5)},
			{X: mx(17), Y: my(5)},
		}
		procGdipAddPathLine2.Call(sheetPath, uintptr(unsafe.Pointer(&topAndRight[0])), 4)
		procGdipAddPathBeziers.Call(sheetPath, uintptr(unsafe.Pointer(&brArc[0])), 4)
		procGdipAddPathBeziers.Call(sheetPath, uintptr(unsafe.Pointer(&blArc[0])), 4)
		procGdipAddPathBeziers.Call(sheetPath, uintptr(unsafe.Pointer(&tlArc[0])), 4)
		procGdipClosePathFigure.Call(sheetPath)
		c.fillPath(sheetPath, pal.iconSheet)
	}

	// 2. 右上折角页耳：带 r=3.31 圆角内折弯。
	var flapPath uintptr
	if st, _, _ := procGdipCreatePath.Call(fillModeWinding, uintptr(unsafe.Pointer(&flapPath))); st == 0 && flapPath != 0 {
		defer procGdipDeletePath.Call(flapPath)
		kFlap := ms(3.31) * bezierCircleKappa
		procGdipStartPathFigure.Call(flapPath)
		flapOuter := [4]gpPointF{
			{X: mx(42), Y: my(5)},
			{X: mx(55), Y: my(18)},
			{X: mx(54.25), Y: my(18.31)},
			{X: mx(45), Y: my(18.31)},
		}
		flapArc := [4]gpPointF{
			{X: mx(45), Y: my(18.31)},
			{X: mx(45) - kFlap, Y: my(18.31)},
			{X: mx(41.69), Y: my(15) + kFlap},
			{X: mx(41.69), Y: my(15)},
		}
		flapLeft := [2]gpPointF{
			{X: mx(41.69), Y: my(15)},
			{X: mx(41.69), Y: my(5.75)},
		}
		procGdipAddPathLine2.Call(flapPath, uintptr(unsafe.Pointer(&flapOuter[0])), 4)
		procGdipAddPathBeziers.Call(flapPath, uintptr(unsafe.Pointer(&flapArc[0])), 4)
		procGdipAddPathLine2.Call(flapPath, uintptr(unsafe.Pointer(&flapLeft[0])), 2)
		procGdipClosePathFigure.Call(flapPath)
		c.fillPath(flapPath, pal.iconFlap)
	}

	// 3. 半透明墨色外框与折角内折痕：合并进同一 Winding 路径单次填充，避免半透明交汇处叠色变深。
	var borderPath uintptr
	if st, _, _ := procGdipCreatePath.Call(fillModeWinding, uintptr(unsafe.Pointer(&borderPath))); st == 0 && borderPath != 0 {
		defer procGdipDeletePath.Call(borderPath)
		borderW := ms(1.5)
		addCapsuleFigure(borderPath, mx(17), my(5.75), mx(41.69), my(5.75), borderW)
		addCapsuleFigure(borderPath, mx(41.69), my(5.75), mx(54.25), my(18.31), borderW)
		addCapsuleFigure(borderPath, mx(54.25), my(18.31), mx(54.25), my(51), borderW)
		addArcCapsuleFigures(borderPath, mx(47), my(51), ms(7.25), 0, 0.5*math.Pi, borderW)
		addCapsuleFigure(borderPath, mx(47), my(58.25), mx(17), my(58.25), borderW)
		addArcCapsuleFigures(borderPath, mx(17), my(51), ms(7.25), 0.5*math.Pi, math.Pi, borderW)
		addCapsuleFigure(borderPath, mx(9.75), my(51), mx(9.75), my(13), borderW)
		addArcCapsuleFigures(borderPath, mx(17), my(13), ms(7.25), math.Pi, 1.5*math.Pi, borderW)

		addCapsuleFigure(borderPath, mx(41.69), my(5.75), mx(41.69), my(15), borderW)
		addArcCapsuleFigures(borderPath, mx(45), my(15), ms(3.31), math.Pi, 0.5*math.Pi, borderW)
		addCapsuleFigure(borderPath, mx(45), my(18.31), mx(54.25), my(18.31), borderW)
		c.fillPath(borderPath, pal.iconBorder)
	}

	// 4. 墨绿标题引导短横、三段正文墨迹线与右下墨绿竖直光标。
	c.drawRoundLinePx(mx(18.6), my(22.3), mx(20.9), my(22.3), ms(4.2), pal.accentBright)
	c.drawRoundLinePx(mx(29.6), my(22.3), mx(37.7), my(22.3), ms(4.2), pal.ink)
	c.drawRoundLinePx(mx(18.4), my(34), mx(45.1), my(34), ms(3.8), pal.ink)
	c.drawRoundLinePx(mx(18.4), my(45.5), mx(30.3), my(45.5), ms(3.8), pal.ink)
	c.drawRoundLinePx(mx(39), my(42.3), mx(39), my(48.7), ms(3.6), pal.accentBright)
}

// headerSubtitle 返回顶部副标题文案，安装模式下按全新安装、升级与覆盖重装动态呈现。
func headerSubtitle(cfg Config) string {
	if cfg.Mode == ModeUninstall {
		return "将移除程序文件、快捷方式与“打开方式”菜单项。"
	}
	existingPill := formatVersionPill(cfg.ExistingVersion)
	targetPill := formatVersionPill(cfg.Version)
	switch detectInstallKind(cfg) {
	case installUpgrade:
		if targetPill != "" {
			return fmt.Sprintf("已安装 %s → 升级至 %s", existingPill, targetPill)
		}
		return fmt.Sprintf("已安装 %s，准备升级", existingPill)
	case installReinstall:
		return fmt.Sprintf("已安装当前版本 %s，可覆盖修复", existingPill)
	default:
		return "面向 Windows 的简洁文本编辑器。"
	}
}

// drawHeader 绘制顶部图标、主标题、版本徽章与副标题。
func drawHeader(c *offscreenCanvas, st *uiState, l layout, pal palette) {
	drawFoolscapIcon(c, l.iconRect, pal)

	title := "稿纸"
	showPill := true
	if st.cfg.Mode == ModeUninstall {
		title = "卸载稿纸"
		showPill = false
	}
	subtitle := headerSubtitle(st.cfg)

	const titleSize float32 = 20
	titleW := c.measureTextWidth(title, titleSize, fwBold)
	titleRect := rectF{X: l.titleOriginX, Y: l.titleOriginY, W: titleW + 6, H: 28}
	c.drawText(title, titleRect, textOpts{
		size:   titleSize,
		weight: fwBold,
		color:  pal.ink,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
	})

	if showPill {
		if pillText := formatVersionPill(st.cfg.Version); pillText != "" {
			const pillFontSize float32 = 11
			textW := c.measureTextWidth(pillText, pillFontSize, fwRegular)
			pillW := textW + 14
			const pillH float32 = 20
			pillRect := rectF{
				X: l.titleOriginX + titleW + 10,
				Y: l.titleOriginY + (28-pillH)/2 + 1,
				W: pillW,
				H: pillH,
			}
			c.fillRoundedRect(pillRect, pillH/2, pal.pillFill)
			c.strokeRoundedRectInset(pillRect, pillH/2, 1, pal.pillBorder)
			c.drawText(pillText, pillRect, textOpts{
				size:   pillFontSize,
				weight: fwRegular,
				color:  pal.muted,
				hAlign: stringAlignmentCenter,
				vAlign: stringAlignmentCenter,
			})
		}
	}

	subRect := rectF{
		X: l.titleOriginX,
		Y: l.subtitleY,
		W: logicalWidth - l.titleOriginX - contentMarginX,
		H: 20,
	}
	c.drawText(subtitle, subRect, textOpts{
		size:     12.5,
		weight:   fwRegular,
		color:    pal.muted,
		hAlign:   stringAlignmentNear,
		vAlign:   stringAlignmentCenter,
		ellipsis: true,
	})
}

// drawReadyBody 绘制安装或卸载确认页的路径卡片、磁盘空间元数据、选项复选框、警告条与页脚按钮。
func drawReadyBody(c *offscreenCanvas, st *uiState, l layout, pal palette) {
	// 安装位置标题。
	c.drawText("安装位置", rectF{X: contentMarginX, Y: l.dirLabelY, W: 96, H: 18}, textOpts{
		size:   12,
		weight: fwRegular,
		color:  pal.muted,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
	})

	// 安装模式下在“安装位置”同行右侧静默展示预计占用与磁盘可用空间。
	if st.cfg.Mode == ModeInstall && st.cfg.QueryDirSpace != nil {
		if caption := formatSpaceCaption(st.spaceInfo); caption != "" {
			metaColor := pal.muted
			if st.spaceInfo.Warning != "" {
				metaColor = pal.warnInk
			}
			c.drawText(caption, l.dirMetaRect, textOpts{
				size:     11.5,
				weight:   fwRegular,
				color:    metaColor,
				hAlign:   stringAlignmentFar,
				vAlign:   stringAlignmentCenter,
				ellipsis: true,
			})
		}
	}

	// 安装路径卡片框（只读聚焦时支持 Ctrl+C 复制并显示轻量反馈）。
	dirBorder := pal.line
	dirStroke := float32(1)
	if st.pathBoxFocused {
		dirBorder = pal.lineFocus
		dirStroke = 1.25
	}
	c.fillRoundedRect(l.dirBox, controlRadius, pal.raised)
	c.strokeRoundedRectInset(l.dirBox, controlRadius, dirStroke, dirBorder)

	const pathPadX float32 = 12
	pathMaxW := l.dirBox.W - pathPadX*2
	if st.pathBoxFocused && st.opts.InstallDir != "" {
		hintText := "Ctrl+C 复制"
		hintColor := pal.muted
		hintWeight := int32(fwRegular)
		if st.pathCopied {
			hintText = "已复制"
			hintColor = pal.accentBright
			hintWeight = fwMedium
		}
		hintW := c.measureTextWidth(hintText, 11, hintWeight) + 4
		hintRect := rectF{
			X: l.dirBox.X + l.dirBox.W - pathPadX - hintW,
			Y: l.dirBox.Y,
			W: hintW,
			H: l.dirBox.H,
		}
		c.drawText(hintText, hintRect, textOpts{
			size:   11,
			weight: hintWeight,
			color:  hintColor,
			hAlign: stringAlignmentFar,
			vAlign: stringAlignmentCenter,
		})
		pathMaxW -= hintW + 8
		if pathMaxW < 40 {
			pathMaxW = 40
		}
	}
	pathText := truncateMiddlePath(st.opts.InstallDir, pathMaxW, func(s string) float32 {
		return c.measureTextWidth(s, 13, fwRegular)
	})
	c.drawText(pathText, rectF{
		X: l.dirBox.X + pathPadX,
		Y: l.dirBox.Y,
		W: pathMaxW,
		H: l.dirBox.H,
	}, textOpts{
		size:   13,
		weight: fwRegular,
		color:  pal.ink,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
	})

	if st.cfg.Mode == ModeInstall {
		drawButton(c, st, l.browseBtn, ctrlBrowse, "更改…", btnSecondary, pal)
		drawCheckbox(c, st, l.checkDesktop, ctrlCheckDesktop, st.opts.DesktopShortcut, "创建桌面快捷方式", "", pal)
		drawCheckbox(c, st, l.checkOpenWith, ctrlCheckOpenWith, st.opts.RegisterOpenWith, "添加到右键“打开方式”菜单", "", pal)
		drawCheckbox(c, st, l.checkDefaultApp, ctrlCheckDefaultApp, st.opts.SetDefaultApp, "设为文本与 Markdown 文件的默认程序（.txt、.md 等）", "", pal)
		if st.warningText != "" {
			drawWarningBanner(c, l.warningBox, st.warningText, pal)
		}
		drawButton(c, st, l.primaryBtn, ctrlPrimary, installPrimaryButtonLabel(st.cfg), btnAccent, pal)
		return
	}

	purgeSub := strings.TrimSpace(st.cfg.PurgeSubLabel)
	if purgeSub == "" {
		purgeSub = defaultPurgeSubLabel
	}
	drawCheckbox(
		c,
		st,
		l.checkPurge,
		ctrlCheckPurge,
		st.opts.PurgeUserData,
		"同时删除个人数据与缓存",
		purgeSub,
		pal,
	)
	if st.warningText != "" {
		drawWarningBanner(c, l.warningBox, st.warningText, pal)
	}
	drawButton(c, st, l.cancelBtn, ctrlCancel, "取消", btnSecondary, pal)
	drawButton(c, st, l.primaryBtn, ctrlPrimary, "卸载", btnDanger, pal)
}

// drawProgressBody 绘制执行期间的圆角进度卡片与平滑进度条。
func drawProgressBody(c *offscreenCanvas, st *uiState, l layout, pal palette) {
	c.fillRoundedRect(l.progressCard, cardRadius, pal.raised)
	c.strokeRoundedRectInset(l.progressCard, cardRadius, 1, pal.line)

	status := strings.TrimSpace(st.statusText)
	if status == "" {
		status = defaultProgressText(st.cfg)
	}
	c.drawText(status, l.progressLabel, textOpts{
		size:     13,
		weight:   fwRegular,
		color:    pal.ink,
		hAlign:   stringAlignmentNear,
		vAlign:   stringAlignmentCenter,
		ellipsis: true,
	})

	clamped := st.displayProgress
	if clamped < 0 {
		clamped = 0
	}
	if clamped > 1 {
		clamped = 1
	}
	pctText := fmt.Sprintf("%d%%", int(math.Round(clamped*100)))
	c.drawText(pctText, l.progressPct, textOpts{
		size:   12.5,
		weight: fwRegular,
		color:  pal.muted,
		hAlign: stringAlignmentFar,
		vAlign: stringAlignmentCenter,
	})

	// 进度条轨道与当前进度填充。
	trackRadius := l.progressTrack.H / 2
	c.fillRoundedRect(l.progressTrack, trackRadius, pal.track)
	shown := clamped
	if shown < minProgressShown {
		shown = minProgressShown
	}
	fillW := l.progressTrack.W * float32(shown)
	if fillW < l.progressTrack.H {
		fillW = l.progressTrack.H
	}
	fillRect := rectF{X: l.progressTrack.X, Y: l.progressTrack.Y, W: fillW, H: l.progressTrack.H}
	c.fillRoundedRect(fillRect, trackRadius, pal.accentBright)

	if st.opts.InstallDir != "" {
		pathShown := truncateMiddlePath(st.opts.InstallDir, l.progressPath.W, func(s string) float32 {
			return c.measureTextWidth(s, 12, fwRegular)
		})
		c.drawText(pathShown, l.progressPath, textOpts{
			size:   12,
			weight: fwRegular,
			color:  pal.muted,
			hAlign: stringAlignmentNear,
			vAlign: stringAlignmentCenter,
		})
	}
}

// doneDetailString 返回完成页副标题文案；若配置提供了非空自定义文案则优先使用。
func doneDetailString(c *offscreenCanvas, st *uiState, maxWidth float32) string {
	if custom := resolveDoneDetail(st); custom != "" {
		return custom
	}
	if st.cfg.Mode == ModeInstall {
		prefix := "已安装至 "
		if detectInstallKind(st.cfg) == installUpgrade {
			prefix = "已升级至 "
		}
		prefixW := c.measureTextWidth(prefix, 13, fwRegular)
		trimmedDir := truncateMiddlePath(st.opts.InstallDir, maxWidth-prefixW, func(s string) float32 {
			return c.measureTextWidth(s, 13, fwRegular)
		})
		return prefix + trimmedDir
	}
	if st.opts.PurgeUserData {
		return "已从本机移除稿纸及个人数据。"
	}
	return "已从本机移除稿纸。"
}

// drawDoneBody 绘制完成页的墨绿对勾徽章、结果说明与页脚操作按钮。
func drawDoneBody(c *offscreenCanvas, st *uiState, l layout, pal palette) {
	c.fillRoundedRect(l.doneCard, cardRadius, pal.raised)
	c.strokeRoundedRectInset(l.doneCard, cardRadius, 1, pal.line)

	showDefaultPrompt := shouldShowDefaultPrompt(st)

	// 居中墨绿圆形对勾徽章。
	cx := c.s(l.doneCard.X + l.doneCard.W/2)
	cy := c.s(l.doneBadgeY)
	c.fillCirclePx(cx, cy, c.s(22), pal.badgeHalo)
	c.fillCirclePx(cx, cy, c.s(16), pal.accent)
	checkPts := []gpPointF{
		{X: cx - c.s(6.2), Y: cy + c.s(0.4)},
		{X: cx - c.s(1.6), Y: cy + c.s(5.0)},
		{X: cx + c.s(6.8), Y: cy - c.s(4.6)},
	}
	c.drawRoundPolylinePx(checkPts, c.s(2.4), pal.onPrimary)

	headline := installDoneHeadline(st.cfg)
	detail := doneDetailString(c, st, l.doneDetail.W)

	c.drawText(headline, l.doneHeadline, textOpts{
		size:   15.5,
		weight: fwBold,
		color:  pal.ink,
		hAlign: stringAlignmentCenter,
		vAlign: stringAlignmentCenter,
	})

	c.drawText(detail, l.doneDetail, textOpts{
		size:     13,
		weight:   fwRegular,
		color:    pal.muted,
		hAlign:   stringAlignmentCenter,
		vAlign:   stringAlignmentCenter,
		wrap:     true,
		ellipsis: true,
	})

	if showDefaultPrompt {
		c.drawText("部分后缀受系统保护，可在系统设置中一键确认默认关联。", l.doneDefaultHint, textOpts{
			size:   12,
			weight: fwRegular,
			color:  pal.muted,
			hAlign: stringAlignmentCenter,
			vAlign: stringAlignmentCenter,
			wrap:   true,
		})
	}

	if st.cfg.Mode == ModeInstall {
		if showDefaultPrompt {
			drawButton(c, st, l.doneDefaultBtn, ctrlDoneDefaultSettings, "默认应用设置…", btnSecondary, pal)
		}
		drawButton(c, st, l.doneSecondBtn, ctrlDoneSecondary, "完成", btnSecondary, pal)
		drawButton(c, st, l.donePrimeBtn, ctrlDonePrimary, "打开稿纸", btnAccent, pal)
		return
	}
	drawButton(c, st, l.donePrimeBtn, ctrlDonePrimary, "完成", btnAccent, pal)
}

// drawCheckbox 绘制自绘圆角复选框与文案；当存在 subLabel 时分行绘制，避免路径在斜杠处折断。
func drawCheckbox(c *offscreenCanvas, st *uiState, rc rectF, id controlID, checked bool, label, subLabel string, pal palette) {
	hasSub := subLabel != ""
	boxY := rc.Y + (rc.H-checkboxBoxSize)/2
	if hasSub {
		boxY = rc.Y + 2
	}
	boxRect := rectF{X: rc.X, Y: boxY, W: checkboxBoxSize, H: checkboxBoxSize}

	hovered := st.hoverID == id
	pressed := st.pressID == id

	if checked {
		fill := pal.accent
		if pressed {
			fill = pal.accentPress
		} else if hovered {
			fill = pal.accentHover
		}
		c.fillRoundedRect(boxRect, checkboxRadius, fill)

		p := c.sr(boxRect)
		pts := []gpPointF{
			{X: p.X + p.W*0.24, Y: p.Y + p.H*0.52},
			{X: p.X + p.W*0.43, Y: p.Y + p.H*0.72},
			{X: p.X + p.W*0.77, Y: p.Y + p.H*0.30},
		}
		c.drawRoundPolylinePx(pts, c.s(1.9), pal.onPrimary)
	} else {
		fill := pal.raised
		border := pal.checkboxUncheckedB
		if pressed {
			fill = pal.chrome
			border = pal.lineFocus
		} else if hovered {
			border = pal.lineFocus
		}
		c.fillRoundedRect(boxRect, checkboxRadius, fill)
		c.strokeRoundedRectInset(boxRect, checkboxRadius, 1.2, border)
	}

	textX := rc.X + checkboxBoxSize + 10
	textW := rc.W - checkboxBoxSize - 10
	if !hasSub {
		c.drawText(label, rectF{X: textX, Y: rc.Y, W: textW, H: rc.H}, textOpts{
			size:   13,
			weight: fwRegular,
			color:  pal.ink,
			hAlign: stringAlignmentNear,
			vAlign: stringAlignmentCenter,
		})
		return
	}

	c.drawText(label, rectF{X: textX, Y: rc.Y, W: textW, H: 20}, textOpts{
		size:   13,
		weight: fwRegular,
		color:  pal.ink,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
	})
	c.drawText(subLabel, rectF{X: textX, Y: rc.Y + 21, W: textW, H: 18}, textOpts{
		size:     12,
		weight:   fwRegular,
		color:    pal.muted,
		hAlign:   stringAlignmentNear,
		vAlign:   stringAlignmentCenter,
		ellipsis: true,
	})
}

// drawWarningBanner 绘制柔陶红内联警示条，自适应多行高度，用于运行冲突提示或执行报错。
func drawWarningBanner(c *offscreenCanvas, rc rectF, msg string, pal palette) {
	c.fillRoundedRect(rc, controlRadius, pal.warnFill)
	c.strokeRoundedRectInset(rc, controlRadius, 1, pal.warnBorder)

	// 左侧细圆角提示标记，提供清晰而不刺眼的视觉锚点。
	accentBar := rectF{X: rc.X + 10, Y: rc.Y + 10, W: 3, H: rc.H - 20}
	c.fillRoundedRect(accentBar, 1.5, pal.warnAccent)

	vAlign := uintptr(stringAlignmentCenter)
	padY := float32(6)
	if rc.H > 50 {
		vAlign = stringAlignmentNear
		padY = 8
	}
	textRect := rectF{
		X: rc.X + 21,
		Y: rc.Y + padY,
		W: rc.W - warningTextPadX,
		H: rc.H - padY*2,
	}
	c.drawText(msg, textRect, textOpts{
		size:     warningFontSize,
		weight:   fwRegular,
		color:    pal.warnInk,
		hAlign:   stringAlignmentNear,
		vAlign:   vAlign,
		wrap:     true,
		ellipsis: true,
	})
}

type buttonKind int

const (
	btnSecondary buttonKind = iota
	btnAccent
	btnDanger
)

// drawButton 绘制次要按钮、墨绿主按钮或陶红卸载按钮。
func drawButton(c *offscreenCanvas, st *uiState, rc rectF, id controlID, label string, kind buttonKind, pal palette) {
	hovered := st.hoverID == id
	pressed := st.pressID == id

	var fill, border, ink uint32
	weight := int32(fwRegular)

	switch kind {
	case btnAccent:
		fill = pal.accent
		ink = pal.onPrimary
		weight = fwBold
		if pressed {
			fill = pal.accentPress
		} else if hovered {
			fill = pal.accentHover
		}
	case btnDanger:
		fill = pal.danger
		ink = pal.onPrimary
		weight = fwBold
		if pressed {
			fill = pal.dangerPress
		} else if hovered {
			fill = pal.dangerHover
		}
	default:
		fill = pal.chrome
		border = pal.line
		ink = pal.ink
		if pressed {
			fill = pal.chromePress
		} else if hovered {
			fill = pal.chromeHover
		}
	}

	c.fillRoundedRect(rc, controlRadius, fill)
	if border != 0 {
		c.strokeRoundedRectInset(rc, controlRadius, 1, border)
	}

	c.drawText(label, rc, textOpts{
		size:   13,
		weight: weight,
		color:  ink,
		hAlign: stringAlignmentCenter,
		vAlign: stringAlignmentCenter,
	})
}

// drawFocusRing 在键盘导航激活时围绕当前聚焦控件绘制中性细焦点环。
func drawFocusRing(c *offscreenCanvas, st *uiState, l layout, pal palette) {
	if !st.showFocusRing || st.focusID == ctrlNone {
		return
	}
	rc := controlRect(l, st.focusID)
	if rc.W <= 0 || rc.H <= 0 {
		return
	}
	ring := rectF{
		X: rc.X - focusRingOutset,
		Y: rc.Y - focusRingOutset,
		W: rc.W + focusRingOutset*2,
		H: rc.H + focusRingOutset*2,
	}
	p := c.sr(ring)
	c.strokeRoundedRectPx(p.X, p.Y, p.W, p.H, c.s(controlRadius+1.5), c.s(focusRingWidth), pal.lineFocus)
}
