//go:build windows

// 本文件封装 Windows 下的原子文件替换：目标已存在时使用带同目录备份文件的 ReplaceFileW 保留 NTFS ACL 与属性，
// 失败时按磁盘实际状态自动恢复或保留临时/备份文件以杜绝原文件与新内容双失；新建或不支持时回退 MoveFileExW。
package desktop

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	replaceFileIgnoreMergeErrors = 0x00000002
	replaceFileIgnoreACLErrors   = 0x00000004
	replaceBackupPrefix          = ".foolscap-bak-"
	replaceBackupSuffix          = ".tmp"
	maxReplaceBackupNameAttempts = 64

	errUnableToRemoveReplaced   = windows.Errno(1175) // ERROR_UNABLE_TO_REMOVE_REPLACED
	errUnableToMoveReplacement  = windows.Errno(1176) // ERROR_UNABLE_TO_MOVE_REPLACEMENT
	errUnableToMoveReplacement2 = windows.Errno(1177) // ERROR_UNABLE_TO_MOVE_REPLACEMENT_2
)

var (
	modKernel32Atomic = windows.NewLazySystemDLL("kernel32.dll")
	procReplaceFileW  = modKernel32Atomic.NewProc("ReplaceFileW")
)

type atomicReplaceDeps struct {
	lstat       func(string) (os.FileInfo, error)
	replaceFile func(dst, src, backup string) error
	moveFile    func(src, dst string) error
	removeFile  func(string) error
	allocBackup func(dst string) (string, error)
}

func defaultAtomicReplaceDeps() atomicReplaceDeps {
	return atomicReplaceDeps{
		lstat:       os.Lstat,
		replaceFile: replaceExistingFileWin32,
		moveFile:    moveFileAtomic,
		removeFile:  removeReplaceBackupFile,
		allocBackup: func(dst string) (string, error) {
			return allocateReplaceBackupPath(dst, os.Lstat)
		},
	}
}

// replaceFileAtomic 将同目录下的临时文件原子替换为目标文件；目标已存在时优先使用带备份的 ReplaceFileW 保留权限与属性。
func replaceFileAtomic(src, dst string) error {
	return replaceFileAtomicWith(src, dst, defaultAtomicReplaceDeps())
}

func replaceFileAtomicWith(src, dst string, deps atomicReplaceDeps) error {
	lstatFn := deps.lstat
	if lstatFn == nil {
		lstatFn = os.Lstat
	}
	replaceFn := deps.replaceFile
	if replaceFn == nil {
		replaceFn = replaceExistingFileWin32
	}
	moveFn := deps.moveFile
	if moveFn == nil {
		moveFn = moveFileAtomic
	}
	removeFn := deps.removeFile
	if removeFn == nil {
		removeFn = removeReplaceBackupFile
	}
	allocBackupFn := deps.allocBackup
	if allocBackupFn == nil {
		allocBackupFn = func(target string) (string, error) {
			return allocateReplaceBackupPath(target, lstatFn)
		}
	}

	_, statErr := lstatFn(dst)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return moveFn(src, dst)
		}
		return statErr
	}

	backupPath, err := allocBackupFn(dst)
	if err != nil {
		return err
	}

	replaceErr := replaceFn(dst, src, backupPath)
	if replaceErr == nil {
		// 替换成功后立即清理同目录备份文件，正常保存不留下备份残留。
		_ = removeFn(backupPath)
		return nil
	}

	// 文件系统不支持 ReplaceFileW 或目标被并发删除时，按既有约定回退 MoveFileExW。
	if shouldFallbackFromReplaceFile(replaceErr) {
		if moveErr := moveFn(src, dst); moveErr == nil {
			_ = removeFn(backupPath)
			return nil
		}
	}

	return recoverAfterReplaceFailure(src, dst, backupPath, replaceErr, lstatFn, moveFn, removeFn)
}

// recoverAfterReplaceFailure 在 ReplaceFileW 失败（含 1175/1176/1177）后核查磁盘实际状态：
// 目标缺失时依次尝试用临时文件完成保存或用备份文件还原原件；若仍无法自动恢复则保留磁盘副本并回报其精确路径。
func recoverAfterReplaceFailure(
	src string,
	dst string,
	backupPath string,
	replaceErr error,
	lstatFn func(string) (os.FileInfo, error),
	moveFn func(src, dst string) error,
	removeFn func(string) error,
) error {
	dstExists, dstUncertain := probePathState(lstatFn, dst)
	srcExists, srcUncertain := probePathState(lstatFn, src)
	backupExists, backupUncertain := probePathState(lstatFn, backupPath)

	// 情况一：确认原目标文件已在磁盘上消失（例如 1176/1177 已把原文件移作备份但未能把临时文件移回目标位）。
	if !dstExists && !dstUncertain {
		// 先尝试把新内容临时文件移动到目标路径，直接完成保存。
		if srcExists {
			if moveErr := moveFn(src, dst); moveErr == nil {
				if backupExists {
					_ = removeFn(backupPath)
				}
				return nil
			}
		}
		// 再尝试把备份文件还原回目标路径，保住原文件。
		if backupExists {
			if restoreErr := moveFn(backupPath, dst); restoreErr == nil {
				if restored, uncertain := probePathState(lstatFn, dst); restored && !uncertain {
					return &atomicReplaceError{
						Err:       replaceErr,
						DstIntact: true,
					}
				}
			}
		}
		// 两次自动恢复均未确认成功：严禁删除临时文件或备份文件，把所有尚存/状态不明的副本路径回报给用户。
		retained := collectRetainedPaths(lstatFn, src, backupPath)
		return &atomicReplaceError{
			Err:           replaceErr,
			DstIntact:     false,
			RetainedPaths: retained,
		}
	}

	// 情况二：无法确认目标文件状态（lstat 返回非不存在错误）：保守保留临时文件与备份文件。
	if dstUncertain {
		retained := make([]string, 0, 2)
		if srcExists || srcUncertain {
			retained = append(retained, src)
		}
		if backupExists || backupUncertain {
			retained = append(retained, backupPath)
		}
		return &atomicReplaceError{
			Err:           replaceErr,
			DstIntact:     false,
			RetainedPaths: retained,
		}
	}

	// 情况三：已确认目标文件完好存在于磁盘上；清理多余备份（如存在）并允许调用方安全删除临时文件。
	var retained []string
	if backupExists {
		if rmErr := removeFn(backupPath); rmErr != nil && !os.IsNotExist(rmErr) {
			if stillThere, uncertain := probePathState(lstatFn, backupPath); stillThere || uncertain {
				retained = append(retained, backupPath)
			}
		}
	} else if backupUncertain {
		retained = append(retained, backupPath)
	}
	return &atomicReplaceError{
		Err:           replaceErr,
		DstIntact:     true,
		RetainedPaths: retained,
	}
}

func probePathState(lstatFn func(string) (os.FileInfo, error), p string) (exists bool, uncertain bool) {
	if p == "" {
		return false, false
	}
	_, err := lstatFn(p)
	if err == nil {
		return true, false
	}
	if os.IsNotExist(err) {
		return false, false
	}
	return false, true
}

func collectRetainedPaths(lstatFn func(string) (os.FileInfo, error), candidates ...string) []string {
	var retained []string
	for _, p := range candidates {
		if p == "" {
			continue
		}
		if exists, uncertain := probePathState(lstatFn, p); exists || uncertain {
			retained = append(retained, p)
		}
	}
	return retained
}

func allocateReplaceBackupPath(dst string, lstatFn func(string) (os.FileInfo, error)) (string, error) {
	dir := filepath.Dir(dst)
	for i := 0; i < maxReplaceBackupNameAttempts; i++ {
		var buf [8]byte
		if _, err := rand.Read(buf[:]); err != nil {
			return "", err
		}
		candidate := filepath.Join(dir, replaceBackupPrefix+hex.EncodeToString(buf[:])+replaceBackupSuffix)
		if _, err := lstatFn(candidate); os.IsNotExist(err) {
			return candidate, nil
		}
	}
	return "", errors.New("无法分配替换备份文件名")
}

func removeReplaceBackupFile(path string) error {
	if path == "" {
		return nil
	}
	err := os.Remove(path)
	if err == nil || os.IsNotExist(err) {
		return nil
	}
	// 备份文件可能继承了原文件的只读属性，清除后再尝试清理一次。
	if ptr, pErr := windows.UTF16PtrFromString(path); pErr == nil {
		if attrs, aErr := windows.GetFileAttributes(ptr); aErr == nil && (attrs&windows.FILE_ATTRIBUTE_READONLY) != 0 {
			_ = windows.SetFileAttributes(ptr, attrs&^windows.FILE_ATTRIBUTE_READONLY)
			err = os.Remove(path)
			if err == nil || os.IsNotExist(err) {
				return nil
			}
		}
	}
	return err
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

// replaceExistingFileWin32 调用 kernel32!ReplaceFileW 并传入同目录备份路径，替换已存在目标同时保留其 NTFS DACL、创建时间与文件属性。
func replaceExistingFileWin32(dst, src, backup string) error {
	dstPtr, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	srcPtr, err := windows.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	var backupArg uintptr
	var backupPtr *uint16
	if backup != "" {
		backupPtr, err = windows.UTF16PtrFromString(backup)
		if err != nil {
			return err
		}
		backupArg = uintptr(unsafe.Pointer(backupPtr))
	}
	flags := uintptr(replaceFileIgnoreMergeErrors | replaceFileIgnoreACLErrors)
	r1, _, callErr := procReplaceFileW.Call(
		uintptr(unsafe.Pointer(dstPtr)),
		uintptr(unsafe.Pointer(srcPtr)),
		backupArg,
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
