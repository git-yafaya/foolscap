//go:build windows

// 本文件封装 Windows 下基于 MoveFileEx 的原子文件替换。
package desktop

import "golang.org/x/sys/windows"

// replaceFileAtomic 将同目录下的临时文件原子替换为目标文件，并确保落盘。
func replaceFileAtomic(src, dst string) error {
	srcPtr, err := windows.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	dstPtr, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(
		srcPtr,
		dstPtr,
		windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH,
	)
}
