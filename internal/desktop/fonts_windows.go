//go:build windows

// 本文件通过 Windows GDI EnumFontFamiliesExW 枚举本机已安装的系统字体名称列表。
package desktop

import (
	"errors"
	"sort"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	lfFaceSize     = 32
	defaultCharset = 1
)

var (
	modGdi32                = windows.NewLazySystemDLL("gdi32.dll")
	procGetDC               = modUser32.NewProc("GetDC")
	procReleaseDC           = modUser32.NewProc("ReleaseDC")
	procEnumFontFamiliesExW = modGdi32.NewProc("EnumFontFamiliesExW")
)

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

var (
	enumFontsMu       sync.Mutex
	enumFontsOnce     sync.Once
	enumFontsCallback uintptr
	enumFontsSeen     map[string]string
)

// listSystemFontsOS 调用 GDI EnumFontFamiliesExW 收集系统已安装字体，过滤空名与竖排 @ 字体并排序去重。
func listSystemFontsOS() ([]string, error) {
	enumFontsOnce.Do(func() {
		enumFontsCallback = syscall.NewCallback(enumFontFamiliesProc)
	})

	enumFontsMu.Lock()
	defer enumFontsMu.Unlock()

	hdc, _, _ := procGetDC.Call(0)
	if hdc == 0 {
		return nil, errors.New("无法读取本机已安装字体列表。")
	}
	defer procReleaseDC.Call(0, hdc)

	enumFontsSeen = make(map[string]string, 256)
	defer func() {
		enumFontsSeen = nil
	}()

	var lf logFontW
	lf.CharSet = defaultCharset
	procEnumFontFamiliesExW.Call(
		hdc,
		uintptr(unsafe.Pointer(&lf)),
		enumFontsCallback,
		0,
		0,
	)

	fonts := make([]string, 0, len(enumFontsSeen))
	for _, name := range enumFontsSeen {
		fonts = append(fonts, name)
	}
	sort.Slice(fonts, func(i, j int) bool {
		li := strings.ToLower(fonts[i])
		lj := strings.ToLower(fonts[j])
		if li != lj {
			return li < lj
		}
		return fonts[i] < fonts[j]
	})
	return fonts, nil
}

func enumFontFamiliesProc(lf *logFontW, _ uintptr, _ uintptr, _ uintptr) uintptr {
	if lf == nil || enumFontsSeen == nil {
		return 1
	}
	// ENUMLOGFONTEXW 的首个字段即为 LOGFONTW，直接按 *logFontW 读取 FaceName。
	name := strings.TrimSpace(syscall.UTF16ToString(lf.FaceName[:]))
	if name == "" || strings.HasPrefix(name, "@") {
		return 1
	}
	key := strings.ToLower(name)
	if _, exists := enumFontsSeen[key]; !exists {
		enumFontsSeen[key] = name
	}
	return 1
}
