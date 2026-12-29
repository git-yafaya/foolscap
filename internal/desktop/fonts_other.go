//go:build !windows

// 本文件为非 Windows 平台提供系统字体枚举的占位实现。
package desktop

// listSystemFontsOS 在非 Windows 平台上返回空切片。
func listSystemFontsOS() ([]string, error) {
	return []string{}, nil
}
