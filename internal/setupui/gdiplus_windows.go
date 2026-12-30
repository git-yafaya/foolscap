// 本文件封装 Win32 GDI 离屏 DIB 画布与 GDI+ 矢量抗锯齿绘制原语，确保所有原生句柄及时释放。
package setupui

import (
	"fmt"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modGdi32   = windows.NewLazySystemDLL("gdi32.dll")
	modGdiplus = windows.NewLazySystemDLL("gdiplus.dll")

	procCreateCompatibleDC = modGdi32.NewProc("CreateCompatibleDC")
	procDeleteDC           = modGdi32.NewProc("DeleteDC")
	procCreateDIBSection   = modGdi32.NewProc("CreateDIBSection")
	procSelectObject       = modGdi32.NewProc("SelectObject")
	procDeleteObject       = modGdi32.NewProc("DeleteObject")
	procBitBlt             = modGdi32.NewProc("BitBlt")
	procGetDeviceCaps      = modGdi32.NewProc("GetDeviceCaps")

	procGdiplusStartup             = modGdiplus.NewProc("GdiplusStartup")
	procGdiplusShutdown            = modGdiplus.NewProc("GdiplusShutdown")
	procGdipCreateFromHDC          = modGdiplus.NewProc("GdipCreateFromHDC")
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
	procGdipMeasureString          = modGdiplus.NewProc("GdipMeasureString")
)

const (
	biRGB            = 0
	dibRGBColors     = 0
	srccopy          = 0x00CC0020
	logPixelsX       = 88
	lfFaceSize       = 32
	fwRegular        = 400
	fwMedium         = 500
	fwSemiBold       = 600
	fwBold           = 700
	defaultCharset   = 1
	outTTOnlyPrecis  = 7
	clipDefaultPrec  = 0
	cleartypeQuality = 5
	defaultPitch     = 0

	// GDI+ 枚举常量。
	smoothingModeAntiAlias        = 4
	textRenderingHintClearTypeFit = 5
	pixelOffsetModeHighQuality    = 2
	fillModeAlternate             = 0
	fillModeWinding               = 1
	stringAlignmentNear           = 0
	stringAlignmentCenter         = 1
	stringAlignmentFar            = 2
	stringTrimmingNone            = 0
	stringTrimmingEllipsisChar    = 3
	stringFormatFlagsNoWrap       = 0x00001000
	stringFormatFlagsMeasureTrail = 0x00000800

	// 三次贝塞尔逼近 90° 圆弧的切线控制系数。
	bezierCircleKappa = 0.552284749831
)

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

type logFontW struct {
	Height         int32
	Width          int32
	Escapement     int32
	Orientation    int32
	Weight         int32
	Italic         byte
	Underline      byte
	StrikeOut      byte
	CharSet        byte
	OutPrecision   byte
	ClipPrecision  byte
	Quality        byte
	PitchAndFamily byte
	FaceName       [lfFaceSize]uint16
}

type gpPointF struct {
	X, Y float32
}

type gpRectF struct {
	X, Y, W, H float32
}

// gdiplusSession 用引用计数管理进程级 GDI+ 初始化，避免重复启动或提前关闭。
var (
	gdiplusMu    sync.Mutex
	gdiplusRefs  int
	gdiplusToken uintptr
)

// acquireGdiplus 启动或复用 GDI+ 运行时。
func acquireGdiplus() error {
	gdiplusMu.Lock()
	defer gdiplusMu.Unlock()
	if gdiplusRefs > 0 {
		gdiplusRefs++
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
	gdiplusToken = token
	gdiplusRefs = 1
	return nil
}

// releaseGdiplus 减少 GDI+ 引用计数并在归零时关闭运行时。
func releaseGdiplus() {
	gdiplusMu.Lock()
	defer gdiplusMu.Unlock()
	if gdiplusRefs <= 0 {
		return
	}
	gdiplusRefs--
	if gdiplusRefs == 0 && gdiplusToken != 0 {
		procGdiplusShutdown.Call(gdiplusToken)
		gdiplusToken = 0
	}
}

// offscreenCanvas 封装 32 位自顶向下 DIB 离屏画布与绑定的 GDI+ Graphics 上下文。
type offscreenCanvas struct {
	width    int
	height   int
	dpi      int
	scale    float32
	memDC    uintptr
	dib      uintptr
	oldBmp   uintptr
	pixels   []byte
	graphics uintptr
	fonts    map[fontKey]uintptr
}

type fontKey struct {
	family string
	sizePx int32
	weight int32
}

// newOffscreenCanvas 创建物理尺寸为 width×height 的抗锯齿离屏画布。
func newOffscreenCanvas(width, height, dpi int) (*offscreenCanvas, error) {
	if width <= 0 || height <= 0 {
		return nil, fmt.Errorf("无效画布尺寸: %dx%d", width, height)
	}
	if dpi <= 0 {
		dpi = baseDPI
	}

	memDC, _, err := procCreateCompatibleDC.Call(0)
	if memDC == 0 {
		return nil, fmt.Errorf("创建离屏内存 DC 失败: %w", err)
	}

	bi := bitmapInfo{
		Header: bitmapInfoHeader{
			Size:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
			Width:       int32(width),
			Height:      -int32(height), // 负高度表示自顶向下像素排列，方便直接导出 PNG。
			Planes:      1,
			BitCount:    32,
			Compression: biRGB,
		},
	}

	var bits unsafe.Pointer
	dib, _, err := procCreateDIBSection.Call(
		memDC,
		uintptr(unsafe.Pointer(&bi)),
		dibRGBColors,
		uintptr(unsafe.Pointer(&bits)),
		0,
		0,
	)
	if dib == 0 || bits == nil {
		procDeleteDC.Call(memDC)
		return nil, fmt.Errorf("创建离屏 DIB 失败: %w", err)
	}

	oldBmp, _, _ := procSelectObject.Call(memDC, dib)

	var graphics uintptr
	st, _, _ := procGdipCreateFromHDC.Call(memDC, uintptr(unsafe.Pointer(&graphics)))
	if st != 0 || graphics == 0 {
		procSelectObject.Call(memDC, oldBmp)
		procDeleteObject.Call(dib)
		procDeleteDC.Call(memDC)
		return nil, fmt.Errorf("创建 GDI+ Graphics 失败 (status=%d)", st)
	}

	procGdipSetSmoothingMode.Call(graphics, smoothingModeAntiAlias)
	procGdipSetTextRenderingHint.Call(graphics, textRenderingHintClearTypeFit)
	procGdipSetPixelOffsetMode.Call(graphics, pixelOffsetModeHighQuality)

	byteLen := width * height * 4
	pixels := unsafe.Slice((*byte)(bits), byteLen)

	return &offscreenCanvas{
		width:    width,
		height:   height,
		dpi:      dpi,
		scale:    float32(dpi) / float32(baseDPI),
		memDC:    memDC,
		dib:      dib,
		oldBmp:   oldBmp,
		pixels:   pixels,
		graphics: graphics,
		fonts:    make(map[fontKey]uintptr),
	}, nil
}

// close 释放画布持有的全部 GDI+ 字体、Graphics、HBITMAP 与内存 DC。
func (c *offscreenCanvas) close() {
	if c == nil {
		return
	}
	for k, f := range c.fonts {
		if f != 0 {
			procGdipDeleteFont.Call(f)
		}
		delete(c.fonts, k)
	}
	if c.graphics != 0 {
		procGdipDeleteGraphics.Call(c.graphics)
		c.graphics = 0
	}
	if c.memDC != 0 {
		if c.oldBmp != 0 {
			procSelectObject.Call(c.memDC, c.oldBmp)
			c.oldBmp = 0
		}
		if c.dib != 0 {
			procDeleteObject.Call(c.dib)
			c.dib = 0
		}
		procDeleteDC.Call(c.memDC)
		c.memDC = 0
	}
	c.pixels = nil
}

// finalizeOpaqueAlpha 将 32 位 DIB 的所有 Alpha 字节补全为不透明，防止 ClearType 或 DWM 扩展边框出现透底。
func (c *offscreenCanvas) finalizeOpaqueAlpha() {
	buf := c.pixels
	for i := 3; i < len(buf); i += 4 {
		buf[i] = 0xFF
	}
}

// blitTo 将离屏画布整帧复制到目标窗口 HDC，避免闪烁。
func (c *offscreenCanvas) blitTo(dstHDC uintptr) {
	c.finalizeOpaqueAlpha()
	procBitBlt.Call(
		dstHDC,
		0, 0,
		uintptr(c.width), uintptr(c.height),
		c.memDC,
		0, 0,
		srccopy,
	)
}

// savePNG 将离屏画布像素编码为不透明 RGBA PNG 文件。
func (c *offscreenCanvas) savePNG(outPath string) error {
	c.finalizeOpaqueAlpha()
	img := image.NewRGBA(image.Rect(0, 0, c.width, c.height))
	src := c.pixels
	dst := img.Pix
	// DIB 为 BGRA 字节序，导出 PNG 时转换为 RGBA。
	for i := 0; i < len(src); i += 4 {
		dst[i] = src[i+2]
		dst[i+1] = src[i+1]
		dst[i+2] = src[i]
		dst[i+3] = 0xFF
	}
	if dir := filepath.Dir(outPath); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("创建截图目录失败: %w", err)
		}
	}
	f, err := os.Create(outPath)
	if err != nil {
		return fmt.Errorf("创建 PNG 文件失败: %w", err)
	}
	if err := png.Encode(f, img); err != nil {
		_ = f.Close()
		return fmt.Errorf("编码 PNG 失败: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("写入 PNG 失败: %w", err)
	}
	return nil
}

// s 将逻辑尺寸按当前画布 DPI 换算为物理浮点坐标。
func (c *offscreenCanvas) s(v float32) float32 {
	return v * c.scale
}

// sr 将逻辑矩形换算为物理像素矩形。
func (c *offscreenCanvas) sr(r rectF) gpRectF {
	return gpRectF{
		X: r.X * c.scale,
		Y: r.Y * c.scale,
		W: r.W * c.scale,
		H: r.H * c.scale,
	}
}

// clear 用纯色填充整个画布。
func (c *offscreenCanvas) clear(argb uint32) {
	procGdipGraphicsClear.Call(c.graphics, uintptr(argb))
}

// fillPath 用纯色画刷填充 GDI+ 路径，并在调用结束后立即释放画刷。
func (c *offscreenCanvas) fillPath(path uintptr, argb uint32) {
	if path == 0 {
		return
	}
	var brush uintptr
	st, _, _ := procGdipCreateSolidFill.Call(uintptr(argb), uintptr(unsafe.Pointer(&brush)))
	if st != 0 || brush == 0 {
		return
	}
	defer procGdipDeleteBrush.Call(brush)
	procGdipFillPath.Call(c.graphics, brush, path)
}

// addRoundedRectFigure 向 GDI+ 路径追加一个由三次贝塞尔圆角构成的闭合圆角矩形（像素坐标）。
// 全程使用指针传参的 GdipAddPathBeziers，规避 Go amd64 syscall 不装载 XMM 浮点寄存器的限制。
func addRoundedRectFigure(path uintptr, x, y, w, h, r float32) {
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

	// 顺时针依次添加上边、右上角、右边、右下角、下边、左下角、左边、左上角。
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

// fillRoundedRectPx 用物理像素坐标填充圆角矩形。
func (c *offscreenCanvas) fillRoundedRectPx(x, y, w, h, r float32, argb uint32) {
	var path uintptr
	st, _, _ := procGdipCreatePath.Call(fillModeWinding, uintptr(unsafe.Pointer(&path)))
	if st != 0 || path == 0 {
		return
	}
	defer procGdipDeletePath.Call(path)
	addRoundedRectFigure(path, x, y, w, h, r)
	c.fillPath(path, argb)
}

// fillRoundedRect 用逻辑坐标填充圆角矩形。
func (c *offscreenCanvas) fillRoundedRect(rc rectF, radius float32, argb uint32) {
	p := c.sr(rc)
	c.fillRoundedRectPx(p.X, p.Y, p.W, p.H, c.s(radius), argb)
}

// strokeRoundedRectPx 用物理像素坐标绘制圆角矩形边框（采用内外双轮廓 Alternate 填充，支持任意浮点线宽）。
func (c *offscreenCanvas) strokeRoundedRectPx(x, y, w, h, r, strokeW float32, argb uint32) {
	if strokeW <= 0 || w <= 0 || h <= 0 {
		return
	}
	var path uintptr
	st, _, _ := procGdipCreatePath.Call(fillModeAlternate, uintptr(unsafe.Pointer(&path)))
	if st != 0 || path == 0 {
		return
	}
	defer procGdipDeletePath.Call(path)

	half := strokeW / 2
	// 外轮廓向外扩半线宽，内轮廓向内缩半线宽，使描边精准骑在给定边界上。
	addRoundedRectFigure(path, x-half, y-half, w+strokeW, h+strokeW, r+half)
	innerW := w - strokeW
	innerH := h - strokeW
	if innerW > 0 && innerH > 0 {
		innerR := r - half
		if innerR < 0 {
			innerR = 0
		}
		addRoundedRectFigure(path, x+half, y+half, innerW, innerH, innerR)
	}
	c.fillPath(path, argb)
}

// strokeRoundedRectInset 用逻辑坐标在矩形内侧绘制圆角边框，不超出外边界。
func (c *offscreenCanvas) strokeRoundedRectInset(rc rectF, radius, strokeW float32, argb uint32) {
	sw := c.s(strokeW)
	if sw < 1 {
		sw = 1
	}
	p := c.sr(rc)
	half := sw / 2
	r := c.s(radius) - half
	if r < 0 {
		r = 0
	}
	c.strokeRoundedRectPx(p.X+half, p.Y+half, p.W-sw, p.H-sw, r, sw, argb)
}

// fillCirclePx 用物理像素坐标填充实心圆。
func (c *offscreenCanvas) fillCirclePx(cx, cy, radius float32, argb uint32) {
	c.fillRoundedRectPx(cx-radius, cy-radius, radius*2, radius*2, radius, argb)
}

// addCapsuleFigure 向路径追加一条圆头线段（胶囊几何体），等价于 stroke-linecap="round"。
func addCapsuleFigure(path uintptr, x1, y1, x2, y2, width float32) {
	if width <= 0 {
		return
	}
	r := width / 2
	dx := float64(x2 - x1)
	dy := float64(y2 - y1)
	length := math.Hypot(dx, dy)
	if length < 1e-4 {
		addRoundedRectFigure(path, x1-r, y1-r, width, width, r)
		return
	}

	// 单位方向向量 (ux, uy) 与左侧法向量 (nx, ny)。
	ux := float32(dx / length)
	uy := float32(dy / length)
	nx := -uy
	ny := ux
	k := r * bezierCircleKappa

	// P1 端外侧两点与端顶点，P2 端外侧两点与端顶点。
	a1 := gpPointF{X: x1 + nx*r, Y: y1 + ny*r}
	a2 := gpPointF{X: x2 + nx*r, Y: y2 + ny*r}
	tip2 := gpPointF{X: x2 + ux*r, Y: y2 + uy*r}
	b2 := gpPointF{X: x2 - nx*r, Y: y2 - ny*r}
	b1 := gpPointF{X: x1 - nx*r, Y: y1 - ny*r}
	tip1 := gpPointF{X: x1 - ux*r, Y: y1 - uy*r}

	procGdipStartPathFigure.Call(path)
	// 从 P1 上侧连到 P2 上侧，再绘制 P2 半圆端帽。
	topEdge := [2]gpPointF{a1, a2}
	procGdipAddPathLine2.Call(path, uintptr(unsafe.Pointer(&topEdge[0])), 2)

	cap2First := [4]gpPointF{
		a2,
		{X: a2.X + ux*k, Y: a2.Y + uy*k},
		{X: tip2.X + nx*k, Y: tip2.Y + ny*k},
		tip2,
	}
	cap2Second := [4]gpPointF{
		tip2,
		{X: tip2.X - nx*k, Y: tip2.Y - ny*k},
		{X: b2.X + ux*k, Y: b2.Y + uy*k},
		b2,
	}
	procGdipAddPathBeziers.Call(path, uintptr(unsafe.Pointer(&cap2First[0])), 4)
	procGdipAddPathBeziers.Call(path, uintptr(unsafe.Pointer(&cap2Second[0])), 4)

	// 从 P2 下侧连回 P1 下侧，再绘制 P1 半圆端帽。
	botEdge := [2]gpPointF{b2, b1}
	procGdipAddPathLine2.Call(path, uintptr(unsafe.Pointer(&botEdge[0])), 2)

	cap1First := [4]gpPointF{
		b1,
		{X: b1.X - ux*k, Y: b1.Y - uy*k},
		{X: tip1.X - nx*k, Y: tip1.Y - ny*k},
		tip1,
	}
	cap1Second := [4]gpPointF{
		tip1,
		{X: tip1.X + nx*k, Y: tip1.Y + ny*k},
		{X: a1.X - ux*k, Y: a1.Y - uy*k},
		a1,
	}
	procGdipAddPathBeziers.Call(path, uintptr(unsafe.Pointer(&cap1First[0])), 4)
	procGdipAddPathBeziers.Call(path, uintptr(unsafe.Pointer(&cap1Second[0])), 4)
	procGdipClosePathFigure.Call(path)
}

// drawRoundLinePx 用物理像素坐标绘制圆头抗锯齿线段。
func (c *offscreenCanvas) drawRoundLinePx(x1, y1, x2, y2, width float32, argb uint32) {
	var path uintptr
	st, _, _ := procGdipCreatePath.Call(fillModeWinding, uintptr(unsafe.Pointer(&path)))
	if st != 0 || path == 0 {
		return
	}
	defer procGdipDeletePath.Call(path)
	addCapsuleFigure(path, x1, y1, x2, y2, width)
	c.fillPath(path, argb)
}

// drawRoundPolylinePx 用物理像素坐标绘制圆头圆角折线，使用单次 Winding 填充避免拐角重影。
func (c *offscreenCanvas) drawRoundPolylinePx(pts []gpPointF, width float32, argb uint32) {
	if len(pts) < 2 {
		return
	}
	var path uintptr
	st, _, _ := procGdipCreatePath.Call(fillModeWinding, uintptr(unsafe.Pointer(&path)))
	if st != 0 || path == 0 {
		return
	}
	defer procGdipDeletePath.Call(path)
	for i := 0; i+1 < len(pts); i++ {
		addCapsuleFigure(path, pts[i].X, pts[i].Y, pts[i+1].X, pts[i+1].Y, width)
	}
	c.fillPath(path, argb)
}

// getFont 创建并缓存指定字号与字重的 GDI+ 字体，优先使用 Microsoft YaHei UI，缺失时回退 Segoe UI。
func (c *offscreenCanvas) getFont(logicalSize float32, weight int32) uintptr {
	sizePx := int32(math.Round(float64(logicalSize) * float64(c.scale)))
	if sizePx < 8 {
		sizePx = 8
	}
	for _, family := range []string{"Microsoft YaHei UI", "Segoe UI"} {
		key := fontKey{family: family, sizePx: sizePx, weight: weight}
		if f, ok := c.fonts[key]; ok {
			return f
		}
		var lf logFontW
		lf.Height = -sizePx
		lf.Weight = weight
		lf.CharSet = defaultCharset
		lf.OutPrecision = outTTOnlyPrecis
		lf.ClipPrecision = clipDefaultPrec
		lf.Quality = cleartypeQuality
		lf.PitchAndFamily = defaultPitch
		if nameU16, err := windows.UTF16FromString(family); err == nil {
			copy(lf.FaceName[:], nameU16)
		}
		var f uintptr
		st, _, _ := procGdipCreateFontFromLogfontW.Call(
			c.memDC,
			uintptr(unsafe.Pointer(&lf)),
			uintptr(unsafe.Pointer(&f)),
		)
		if st == 0 && f != 0 {
			c.fonts[key] = f
			return f
		}
	}
	return 0
}

// textOpts 控制文本绘制的对齐与换行行为。
type textOpts struct {
	size     float32
	weight   int32
	color    uint32
	hAlign   uintptr
	vAlign   uintptr
	wrap     bool
	ellipsis bool
}

// createTypographicFormat 克隆去除了 GDI+ 默认左右留白的排版字符串格式，避免修改全局单例污染后续换行设置。
func createTypographicFormat(extraFlags uintptr) uintptr {
	var base uintptr
	st, _, _ := procGdipStringFormatTypo.Call(uintptr(unsafe.Pointer(&base)))
	if st == 0 && base != 0 {
		var cloned uintptr
		st, _, _ = procGdipCloneStringFormat.Call(base, uintptr(unsafe.Pointer(&cloned)))
		if st == 0 && cloned != 0 {
			if extraFlags != 0 {
				var cur uint32
				procGdipGetStringFormatFlags.Call(cloned, uintptr(unsafe.Pointer(&cur)))
				procGdipSetStringFormatFlags.Call(cloned, uintptr(cur)|extraFlags)
			}
			return cloned
		}
	}
	var sf uintptr
	st, _, _ = procGdipCreateStringFormat.Call(extraFlags, 0, uintptr(unsafe.Pointer(&sf)))
	if st != 0 || sf == 0 {
		return 0
	}
	return sf
}

// drawText 在逻辑矩形内绘制抗锯齿文本。
func (c *offscreenCanvas) drawText(text string, rc rectF, opts textOpts) {
	if text == "" {
		return
	}
	font := c.getFont(opts.size, opts.weight)
	if font == 0 {
		return
	}

	var flags uintptr
	if !opts.wrap {
		flags |= stringFormatFlagsNoWrap
	}
	sf := createTypographicFormat(flags)
	if sf == 0 {
		return
	}
	defer procGdipDeleteStringFormat.Call(sf)

	procGdipSetStringFormatAlign.Call(sf, opts.hAlign)
	procGdipSetStringFormatLineAlg.Call(sf, opts.vAlign)
	if opts.ellipsis {
		procGdipSetStringFormatTrim.Call(sf, stringTrimmingEllipsisChar)
	} else {
		procGdipSetStringFormatTrim.Call(sf, stringTrimmingNone)
	}

	var brush uintptr
	st, _, _ := procGdipCreateSolidFill.Call(uintptr(opts.color), uintptr(unsafe.Pointer(&brush)))
	if st != 0 || brush == 0 {
		return
	}
	defer procGdipDeleteBrush.Call(brush)

	u16 := windows.StringToUTF16(text)
	// 去除末尾 NUL 计数，避免测量与渲染末尾异常。
	charLen := len(u16) - 1
	if charLen <= 0 {
		return
	}
	physRect := c.sr(rc)
	procGdipDrawString.Call(
		c.graphics,
		uintptr(unsafe.Pointer(&u16[0])),
		uintptr(int32(charLen)),
		font,
		uintptr(unsafe.Pointer(&physRect)),
		sf,
		brush,
	)
}

// measureTextWidth 测量单行文本所需的逻辑宽度。
func (c *offscreenCanvas) measureTextWidth(text string, logicalSize float32, weight int32) float32 {
	if text == "" {
		return 0
	}
	font := c.getFont(logicalSize, weight)
	if font == 0 {
		return 0
	}

	sf := createTypographicFormat(stringFormatFlagsNoWrap | stringFormatFlagsMeasureTrail)
	if sf == 0 {
		return 0
	}
	defer procGdipDeleteStringFormat.Call(sf)

	u16 := windows.StringToUTF16(text)
	charLen := len(u16) - 1
	if charLen <= 0 {
		return 0
	}
	layoutRect := gpRectF{X: 0, Y: 0, W: 10000, H: 1000}
	var bounds gpRectF
	procGdipMeasureString.Call(
		c.graphics,
		uintptr(unsafe.Pointer(&u16[0])),
		uintptr(int32(charLen)),
		font,
		uintptr(unsafe.Pointer(&layoutRect)),
		sf,
		uintptr(unsafe.Pointer(&bounds)),
		0,
		0,
	)
	return bounds.W / c.scale
}

// measureWrappedTextHeight 测量文本在给定逻辑宽度上限内自动换行后的逻辑高度。
func (c *offscreenCanvas) measureWrappedTextHeight(text string, maxWidth float32, logicalSize float32, weight int32) float32 {
	if text == "" || maxWidth <= 0 {
		return 0
	}
	font := c.getFont(logicalSize, weight)
	if font == 0 {
		return 0
	}

	sf := createTypographicFormat(0)
	if sf == 0 {
		return 0
	}
	defer procGdipDeleteStringFormat.Call(sf)

	u16 := windows.StringToUTF16(text)
	charLen := len(u16) - 1
	if charLen <= 0 {
		return 0
	}
	layoutRect := gpRectF{X: 0, Y: 0, W: maxWidth * c.scale, H: 4000 * c.scale}
	var bounds gpRectF
	procGdipMeasureString.Call(
		c.graphics,
		uintptr(unsafe.Pointer(&u16[0])),
		uintptr(int32(charLen)),
		font,
		uintptr(unsafe.Pointer(&layoutRect)),
		sf,
		uintptr(unsafe.Pointer(&bounds)),
		0,
		0,
	)
	return bounds.H / c.scale
}
