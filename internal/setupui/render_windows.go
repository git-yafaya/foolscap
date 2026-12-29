// 本文件负责将界面状态绘制到离屏 GDI+ 画布，并提供无窗口静态预览 PNG 渲染接口。
package setupui

import (
	"fmt"
	"math"
	"strings"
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
		return fmt.Errorf("不支持的预览状态 %q（仅支持 ready、running-warn、progress、done、done-default-prompt）", statePreview)
	}

	w := scaleSize(logicalWidth, dpi)
	h := scaleSize(logicalHeight, dpi)
	canvas, err := newOffscreenCanvas(w, h, dpi)
	if err != nil {
		return err
	}
	defer canvas.close()

	renderUI(canvas, st)
	return canvas.savePNG(outPath)
}

// renderUI 将完整的一帧向导卡片绘制到离屏画布。
func renderUI(c *offscreenCanvas, st *uiState) {
	l := computeLayout(st)

	c.clear(colPaper)
	drawWindowControls(c, st, l)
	drawHeader(c, st, l)

	switch st.phase {
	case phaseReady:
		drawReadyBody(c, st, l)
	case phaseProgress:
		drawProgressBody(c, st, l)
	case phaseDone:
		drawDoneBody(c, st, l)
	}

	drawFocusRing(c, st, l)

	if st.drawOuterBorder {
		c.strokeRoundedRectInset(rectF{X: 0, Y: 0, W: logicalWidth, H: logicalHeight}, 0, 1, colLine)
	}
}

// drawWindowControls 绘制右上角最小化与关闭按钮，执行中禁用关闭按钮。
func drawWindowControls(c *offscreenCanvas, st *uiState, l layout) {
	// 最小化按钮。
	minBg := uint32(0)
	minInk := colMuted
	if st.pressID == ctrlMinimize {
		minBg = colWinPress
		minInk = colInk
	} else if st.hoverID == ctrlMinimize {
		minBg = colWinHover
		minInk = colInk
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
	closeInk := colMuted
	if closeDisabled {
		closeInk = colDisabledInk
	} else if st.pressID == ctrlClose {
		closeBg = colClosePressFill
		closeInk = colDangerPress
	} else if st.hoverID == ctrlClose {
		closeBg = colCloseHoverFill
		closeInk = colCloseHoverInk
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

// drawFoolscapIcon 按 frontend/public/icon.svg 的几何比例矢量绘制绿格稿纸图标。
func drawFoolscapIcon(c *offscreenCanvas, rc rectF) {
	// icon.svg 纸张外框位于 viewBox(0..64) 的 (9, 5) 尺寸 46×54。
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

	// 纸张底色与柔和描边。
	c.fillRoundedRectPx(mx(9), my(5), ms(46), ms(54), ms(8), colIconSheet)
	c.strokeRoundedRectPx(mx(9.75), my(5.75), ms(44.5), ms(52.5), ms(7.25), ms(1.5), colIconBorder)

	// 三条淡墨绿稿纸格线。
	gridW := ms(2)
	c.drawRoundLinePx(mx(18), my(20), mx(46), my(20), gridW, colIconGrid)
	c.drawRoundLinePx(mx(18), my(30), mx(46), my(30), gridW, colIconGrid)
	c.drawRoundLinePx(mx(18), my(40), mx(46), my(40), gridW, colIconGrid)

	// 两段蓝黑墨水文字线。
	inkW := ms(4)
	c.drawRoundLinePx(mx(18), my(20), mx(38), my(20), inkW, colInk)
	c.drawRoundLinePx(mx(18), my(30), mx(30), my(30), inkW, colInk)

	// 墨绿竖直光标。
	c.drawRoundLinePx(mx(36), my(25), mx(36), my(35), ms(3.5), colAccent)
}

// drawHeader 绘制顶部图标、主标题、版本徽章与副标题。
func drawHeader(c *offscreenCanvas, st *uiState, l layout) {
	drawFoolscapIcon(c, l.iconRect)

	title := "稿纸"
	subtitle := "面向 Windows 的简洁文本编辑器。"
	showPill := true
	if st.cfg.Mode == ModeUninstall {
		title = "卸载稿纸"
		subtitle = "将移除程序文件、快捷方式与“打开方式”菜单项。"
		showPill = false
	}

	const titleSize float32 = 20
	titleW := c.measureTextWidth(title, titleSize, fwBold)
	titleRect := rectF{X: l.titleOriginX, Y: l.titleOriginY, W: titleW + 6, H: 28}
	c.drawText(title, titleRect, textOpts{
		size:   titleSize,
		weight: fwBold,
		color:  colInk,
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
			c.fillRoundedRect(pillRect, pillH/2, colPillFill)
			c.strokeRoundedRectInset(pillRect, pillH/2, 1, colPillBorder)
			c.drawText(pillText, pillRect, textOpts{
				size:   pillFontSize,
				weight: fwRegular,
				color:  colMuted,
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
		color:    colMuted,
		hAlign:   stringAlignmentNear,
		vAlign:   stringAlignmentCenter,
		ellipsis: true,
	})
}

// drawReadyBody 绘制安装或卸载确认页的路径卡片、选项复选框、警告条与页脚按钮。
func drawReadyBody(c *offscreenCanvas, st *uiState, l layout) {
	// 安装位置标题。
	c.drawText("安装位置", rectF{X: contentMarginX, Y: l.dirLabelY, W: 140, H: 18}, textOpts{
		size:   12,
		weight: fwRegular,
		color:  colMuted,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
	})

	// 安装路径卡片框。
	dirBorder := colLine
	if st.pathBoxFocused {
		dirBorder = colLineFocus
	}
	c.fillRoundedRect(l.dirBox, controlRadius, colRaised)
	c.strokeRoundedRectInset(l.dirBox, controlRadius, 1, dirBorder)

	const pathPadX float32 = 12
	pathMaxW := l.dirBox.W - pathPadX*2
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
		color:  colInk,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
	})

	if st.cfg.Mode == ModeInstall {
		drawButton(c, st, l.browseBtn, ctrlBrowse, "更改…", btnSecondary)
		drawCheckbox(c, st, l.checkDesktop, ctrlCheckDesktop, st.opts.DesktopShortcut, "创建桌面快捷方式", "")
		drawCheckbox(c, st, l.checkOpenWith, ctrlCheckOpenWith, st.opts.RegisterOpenWith, "添加到右键“打开方式”菜单", "")
		drawCheckbox(c, st, l.checkDefaultApp, ctrlCheckDefaultApp, st.opts.SetDefaultApp, "设为文本与 Markdown 文件的默认程序（.txt、.md 等）", "")
		if st.warningText != "" {
			drawWarningBanner(c, l.warningBox, st.warningText)
		}
		drawButton(c, st, l.primaryBtn, ctrlPrimary, "立即安装", btnAccent)
		return
	}

	drawCheckbox(
		c,
		st,
		l.checkPurge,
		ctrlCheckPurge,
		st.opts.PurgeUserData,
		"同时删除未保存草稿、个人偏好与缓存数据",
		"（%AppData%\\Foolscap）",
	)
	if st.warningText != "" {
		drawWarningBanner(c, l.warningBox, st.warningText)
	}
	drawButton(c, st, l.cancelBtn, ctrlCancel, "取消", btnSecondary)
	drawButton(c, st, l.primaryBtn, ctrlPrimary, "卸载", btnDanger)
}

// drawProgressBody 绘制执行期间的圆角进度卡片与平滑进度条。
func drawProgressBody(c *offscreenCanvas, st *uiState, l layout) {
	c.fillRoundedRect(l.progressCard, cardRadius, colRaised)
	c.strokeRoundedRectInset(l.progressCard, cardRadius, 1, colLine)

	status := strings.TrimSpace(st.statusText)
	if status == "" {
		status = defaultProgressText(st.cfg.Mode)
	}
	c.drawText(status, l.progressLabel, textOpts{
		size:     13,
		weight:   fwRegular,
		color:    colInk,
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
		color:  colMuted,
		hAlign: stringAlignmentFar,
		vAlign: stringAlignmentCenter,
	})

	// 进度条轨道与当前进度填充。
	trackRadius := l.progressTrack.H / 2
	c.fillRoundedRect(l.progressTrack, trackRadius, colTrack)
	shown := clamped
	if shown < minProgressShown {
		shown = minProgressShown
	}
	fillW := l.progressTrack.W * float32(shown)
	if fillW < l.progressTrack.H {
		fillW = l.progressTrack.H
	}
	fillRect := rectF{X: l.progressTrack.X, Y: l.progressTrack.Y, W: fillW, H: l.progressTrack.H}
	c.fillRoundedRect(fillRect, trackRadius, colAccent)

	if st.opts.InstallDir != "" {
		pathShown := truncateMiddlePath(st.opts.InstallDir, l.progressPath.W, func(s string) float32 {
			return c.measureTextWidth(s, 12, fwRegular)
		})
		c.drawText(pathShown, l.progressPath, textOpts{
			size:   12,
			weight: fwRegular,
			color:  colMuted,
			hAlign: stringAlignmentNear,
			vAlign: stringAlignmentCenter,
		})
	}
}

// drawDoneBody 绘制完成页的墨绿对勾徽章、结果说明与页脚操作按钮。
func drawDoneBody(c *offscreenCanvas, st *uiState, l layout) {
	c.fillRoundedRect(l.doneCard, cardRadius, colRaised)
	c.strokeRoundedRectInset(l.doneCard, cardRadius, 1, colLine)

	showDefaultPrompt := shouldShowDefaultPrompt(st)

	badgeOffsetY := float32(48)
	headlineOffsetY := float32(82)
	detailOffsetY := float32(112)
	if showDefaultPrompt {
		badgeOffsetY = 44
		headlineOffsetY = 74
		detailOffsetY = 102
	}

	// 居中墨绿圆形对勾徽章。
	cx := c.s(l.doneCard.X + l.doneCard.W/2)
	cy := c.s(l.doneCard.Y + badgeOffsetY)
	c.fillCirclePx(cx, cy, c.s(22), colBadgeHalo)
	c.fillCirclePx(cx, cy, c.s(16), colAccent)
	checkPts := []gpPointF{
		{X: cx - c.s(6.2), Y: cy + c.s(0.4)},
		{X: cx - c.s(1.6), Y: cy + c.s(5.0)},
		{X: cx + c.s(6.8), Y: cy - c.s(4.6)},
	}
	c.drawRoundPolylinePx(checkPts, c.s(2.4), colOnPrimary)

	headline := "安装完成"
	detail := ""
	if st.cfg.Mode == ModeInstall {
		const prefix = "已安装至 "
		detailMaxW := l.doneCard.W - 36
		prefixW := c.measureTextWidth(prefix, 13, fwRegular)
		trimmedDir := truncateMiddlePath(st.opts.InstallDir, detailMaxW-prefixW, func(s string) float32 {
			return c.measureTextWidth(s, 13, fwRegular)
		})
		detail = prefix + trimmedDir
	} else {
		headline = "卸载完成"
		if st.opts.PurgeUserData {
			detail = "已从本机移除稿纸及个人数据。"
		} else {
			detail = "已从本机移除稿纸。"
		}
	}

	c.drawText(headline, rectF{
		X: l.doneCard.X + 16,
		Y: l.doneCard.Y + headlineOffsetY,
		W: l.doneCard.W - 32,
		H: 24,
	}, textOpts{
		size:   15.5,
		weight: fwBold,
		color:  colInk,
		hAlign: stringAlignmentCenter,
		vAlign: stringAlignmentCenter,
	})

	c.drawText(detail, rectF{
		X: l.doneCard.X + 18,
		Y: l.doneCard.Y + detailOffsetY,
		W: l.doneCard.W - 36,
		H: 22,
	}, textOpts{
		size:   13,
		weight: fwRegular,
		color:  colMuted,
		hAlign: stringAlignmentCenter,
		vAlign: stringAlignmentCenter,
	})

	if showDefaultPrompt {
		c.drawText("部分后缀受系统保护，可在系统设置中一键确认默认关联。", rectF{
			X: l.doneCard.X + 18,
			Y: l.doneCard.Y + 132,
			W: l.doneCard.W - 36,
			H: 30,
		}, textOpts{
			size:   12,
			weight: fwRegular,
			color:  colMuted,
			hAlign: stringAlignmentCenter,
			vAlign: stringAlignmentCenter,
			wrap:   true,
		})
	}

	if st.cfg.Mode == ModeInstall {
		if showDefaultPrompt {
			drawButton(c, st, l.doneDefaultBtn, ctrlDoneDefaultSettings, "默认应用设置…", btnSecondary)
		}
		drawButton(c, st, l.doneSecondBtn, ctrlDoneSecondary, "完成", btnSecondary)
		drawButton(c, st, l.donePrimeBtn, ctrlDonePrimary, "打开稿纸", btnAccent)
		return
	}
	drawButton(c, st, l.donePrimeBtn, ctrlDonePrimary, "完成", btnAccent)
}

// drawCheckbox 绘制自绘圆角复选框与文案；当存在 subLabel 时分行绘制，避免路径在斜杠处折断。
func drawCheckbox(c *offscreenCanvas, st *uiState, rc rectF, id controlID, checked bool, label, subLabel string) {
	hasSub := subLabel != ""
	boxY := rc.Y + (rc.H-checkboxBoxSize)/2
	if hasSub {
		boxY = rc.Y + 2
	}
	boxRect := rectF{X: rc.X, Y: boxY, W: checkboxBoxSize, H: checkboxBoxSize}

	hovered := st.hoverID == id
	pressed := st.pressID == id

	if checked {
		fill := colAccent
		if pressed {
			fill = colAccentPress
		} else if hovered {
			fill = colAccentHover
		}
		c.fillRoundedRect(boxRect, checkboxRadius, fill)

		p := c.sr(boxRect)
		pts := []gpPointF{
			{X: p.X + p.W*0.24, Y: p.Y + p.H*0.52},
			{X: p.X + p.W*0.43, Y: p.Y + p.H*0.72},
			{X: p.X + p.W*0.77, Y: p.Y + p.H*0.30},
		}
		c.drawRoundPolylinePx(pts, c.s(1.9), colOnPrimary)
	} else {
		fill := colRaised
		border := colCheckboxUncheckedB
		if pressed {
			fill = colChrome
			border = colLineFocus
		} else if hovered {
			border = colLineFocus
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
			color:  colInk,
			hAlign: stringAlignmentNear,
			vAlign: stringAlignmentCenter,
		})
		return
	}

	c.drawText(label, rectF{X: textX, Y: rc.Y, W: textW, H: 20}, textOpts{
		size:   13,
		weight: fwRegular,
		color:  colInk,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
	})
	c.drawText(subLabel, rectF{X: textX - 4, Y: rc.Y + 21, W: textW + 4, H: 18}, textOpts{
		size:   12,
		weight: fwRegular,
		color:  colMuted,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
	})
}

// drawWarningBanner 绘制柔陶红内联警示条，用于运行冲突提示或执行报错。
func drawWarningBanner(c *offscreenCanvas, rc rectF, msg string) {
	c.fillRoundedRect(rc, controlRadius, colWarnFill)
	c.strokeRoundedRectInset(rc, controlRadius, 1, colWarnBorder)

	// 左侧细圆角提示标记，提供清晰而不刺眼的视觉锚点。
	accentBar := rectF{X: rc.X + 10, Y: rc.Y + 10, W: 3, H: rc.H - 20}
	c.fillRoundedRect(accentBar, 1.5, colDanger)

	textRect := rectF{
		X: rc.X + 21,
		Y: rc.Y + 4,
		W: rc.W - 31,
		H: rc.H - 8,
	}
	c.drawText(msg, textRect, textOpts{
		size:   12,
		weight: fwRegular,
		color:  colWarnInk,
		hAlign: stringAlignmentNear,
		vAlign: stringAlignmentCenter,
		wrap:   true,
	})
}

type buttonKind int

const (
	btnSecondary buttonKind = iota
	btnAccent
	btnDanger
)

// drawButton 绘制次要按钮、墨绿主按钮或陶红卸载按钮。
func drawButton(c *offscreenCanvas, st *uiState, rc rectF, id controlID, label string, kind buttonKind) {
	hovered := st.hoverID == id
	pressed := st.pressID == id

	var fill, border, ink uint32
	weight := int32(fwRegular)

	switch kind {
	case btnAccent:
		fill = colAccent
		ink = colOnPrimary
		weight = fwBold
		if pressed {
			fill = colAccentPress
		} else if hovered {
			fill = colAccentHover
		}
	case btnDanger:
		fill = colDanger
		ink = colOnPrimary
		weight = fwBold
		if pressed {
			fill = colDangerPress
		} else if hovered {
			fill = colDangerHover
		}
	default:
		fill = colChrome
		border = colLine
		ink = colInk
		if pressed {
			fill = colChromePress
		} else if hovered {
			fill = colChromeHover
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
func drawFocusRing(c *offscreenCanvas, st *uiState, l layout) {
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
	c.strokeRoundedRectPx(p.X, p.Y, p.W, p.H, c.s(controlRadius+1.5), c.s(focusRingWidth), colLineFocus)
}
