//go:build windows

// 本文件封装基于 Windows 命名互斥体的运行实例检测，避免安装或卸载时损坏正在运行的稿纸与未保存草稿。
package setup

import (
	"errors"

	"golang.org/x/sys/windows"
)

// IsAppRunning 检测稿纸主程序（含多标签主窗口、单标签窗口与拖出副窗口）当前是否正在运行。
func IsAppRunning() bool {
	return isAnyMutexHeld(SingleInstanceMutex, RunningInstanceMutex, PrimaryWindowMutex)
}

func isAnyMutexHeld(names ...string) bool {
	for _, name := range names {
		if isMutexHeld(name) {
			return true
		}
	}
	return false
}

// isMutexHeld 尝试以最小权限打开指定命名互斥体并立即释放句柄，防止检测逻辑自身占用互斥体。
func isMutexHeld(name string) bool {
	if name == "" {
		return false
	}
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return false
	}
	handle, err := windows.OpenMutex(windows.SYNCHRONIZE, false, namePtr)
	if err == nil && handle != 0 {
		_ = windows.CloseHandle(handle)
		return true
	}
	return errors.Is(err, windows.ERROR_ACCESS_DENIED)
}
