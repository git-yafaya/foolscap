//go:build windows

// 本文件封装 Windows 下的原子文件替换：目标已存在时优先调用 ReplaceFileW 保留 NTFS ACL 与属性，新建或不支持时使用 MoveFileExW。
package desktop

import (
	"errors"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	replaceFileIgnoreMergeErrors = 0x00000002
	replaceFileIgnoreACLErrors   = 0x00000004
)

var (
	modKernel32Atomic = windows.NewLazySystemDLL("kernel32.dll")
	procReplaceFileW  = modKernel32Atomic.NewProc("ReplaceFileW")
)

// replaceFileAtomic 将同目录下的临时文件原子替换为目标文件；目标已存在时优先使用 ReplaceFileW 保留权限与属性。
func replaceFileAtomic(src, dst string) error {
	if _, statErr := os.Lstat(dst); statErr == nil {
		if err := replaceExistingFileWin32(src, dst); err == nil {
			return nil
		} else if !shouldFallbackFromReplaceFile(err) {
			return err
		}
	} else if !os.IsNotExist(statErr) {
		return statErr
	}
	return moveFileAtomic(src, dst)
}

// moveFileAtomic 通过 MoveFileExW 将源文件原子移动或重命名为目标路径并落盘（适用于新建文件与仅改大小写重命名）。
func moveFileAtomic(src, dst string) error {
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

// replaceExistingFileWin32 调用 kernel32!ReplaceFileW 用临时文件替换已存在目标，保留其 NTFS DACL、创建时间与文件属性。
func replaceExistingFileWin32(src, dst string) error {
	dstPtr, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	srcPtr, err := windows.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	flags := uintptr(replaceFileIgnoreMergeErrors | replaceFileIgnoreACLErrors)
	r1, _, callErr := procReplaceFileW.Call(
		uintptr(unsafe.Pointer(dstPtr)),
		uintptr(unsafe.Pointer(srcPtr)),
		0,
		flags,
		0,
		0,
	)
	if r1 != 0 {
		return nil
	}
	if callErr != nil && callErr != windows.ERROR_SUCCESS {
		return callErr
	}
	return windows.ERROR_GEN_FAILURE
}

// shouldFallbackFromReplaceFile 判定 ReplaceFileW 错误是否属于目标缺失或文件系统不支持，可安全回退 MoveFileExW。
func shouldFallbackFromReplaceFile(err error) bool {
	return errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
		errors.Is(err, windows.ERROR_NOT_SUPPORTED) ||
		errors.Is(err, windows.ERROR_INVALID_FUNCTION) ||
		errors.Is(err, windows.ERROR_CALL_NOT_IMPLEMENTED) ||
		errors.Is(err, windows.ERROR_EAS_NOT_SUPPORTED)
}
