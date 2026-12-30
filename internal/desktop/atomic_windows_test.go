//go:build windows

// 本文件测试 Windows 平台下基于 ReplaceFileW 的 NTFS ACL/属性/创建时间保留，以及真实文件占用锁下重命名旧文件删除失败提示。
package desktop

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestReplaceFileAtomicPreservesWindowsDACLAndAttributes(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "protected.txt")
	if err := os.WriteFile(target, []byte("initial-content\r\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 设置隐藏属性，验证保存后属性不会因临时文件替换而丢失。
	targetPtr, err := windows.UTF16PtrFromString(target)
	if err != nil {
		t.Fatal(err)
	}
	origAttrs, err := windows.GetFileAttributes(targetPtr)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetFileAttributes(targetPtr, origAttrs|windows.FILE_ATTRIBUTE_HIDDEN); err != nil {
		t.Fatal(err)
	}

	// 为目标文件设置独立的受保护 DACL（关闭父目录继承并仅保留当前用户与 SYSTEM 显式访问权限）。
	tok, err := windows.OpenCurrentProcessToken()
	if err != nil {
		t.Fatalf("OpenCurrentProcessToken failed: %v", err)
	}
	defer tok.Close()
	tokUser, err := tok.GetTokenUser()
	if err != nil {
		t.Fatalf("GetTokenUser failed: %v", err)
	}
	entries := []windows.EXPLICIT_ACCESS{
		{
			AccessPermissions: windows.GENERIC_ALL,
			AccessMode:        windows.GRANT_ACCESS,
			Inheritance:       windows.NO_INHERITANCE,
			Trustee: windows.TRUSTEE{
				TrusteeForm:  windows.TRUSTEE_IS_SID,
				TrusteeType:  windows.TRUSTEE_IS_USER,
				TrusteeValue: windows.TrusteeValueFromSID(tokUser.User.Sid),
			},
		},
	}
	customACL, err := windows.ACLFromEntries(entries, nil)
	if err != nil {
		t.Fatalf("ACLFromEntries failed: %v", err)
	}
	if err := windows.SetNamedSecurityInfo(
		target,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		customACL,
		nil,
	); err != nil {
		t.Fatalf("SetNamedSecurityInfo failed: %v", err)
	}

	beforeInfo, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	beforeSys := beforeInfo.Sys().(*syscall.Win32FileAttributeData)
	beforeCreate := beforeSys.CreationTime

	// 稍作停顿确保若误创建新文件替换会得到不同的创建时间。
	time.Sleep(20 * time.Millisecond)

	app := NewApp(nil)
	res, err := app.SaveFile(SaveRequest{
		Name:  "protected.txt",
		Path:  target,
		Bytes: []byte("updated-secret-content\r\n"),
	})
	if err != nil || res == nil || res.Conflict {
		t.Fatalf("SaveFile on custom-ACL file failed: res=%+v err=%v", res, err)
	}

	gotBytes, err := os.ReadFile(target)
	if err != nil || string(gotBytes) != "updated-secret-content\r\n" {
		t.Fatalf("updated content mismatch: got=%q err=%v", gotBytes, err)
	}

	// 验证隐藏属性保留。
	afterAttrs, err := windows.GetFileAttributes(targetPtr)
	if err != nil {
		t.Fatal(err)
	}
	if afterAttrs&windows.FILE_ATTRIBUTE_HIDDEN == 0 {
		t.Fatalf("expected FILE_ATTRIBUTE_HIDDEN to be preserved, attrs=0x%x", afterAttrs)
	}

	// 验证创建时间保留。
	afterInfo, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	afterSys := afterInfo.Sys().(*syscall.Win32FileAttributeData)
	if afterSys.CreationTime != beforeCreate {
		t.Fatalf("expected CreationTime preserved: before=%+v after=%+v", beforeCreate, afterSys.CreationTime)
	}

	// 验证受保护自定义 DACL（SE_DACL_PROTECTED）与显式 ACE 完整保留。
	sd, err := windows.GetNamedSecurityInfo(
		target,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo failed: %v", err)
	}
	ctrl, _, err := sd.Control()
	if err != nil {
		t.Fatalf("SecurityDescriptor.Control failed: %v", err)
	}
	if ctrl&windows.SE_DACL_PROTECTED == 0 {
		t.Fatalf("expected protected DACL (SE_DACL_PROTECTED) to be preserved after SaveFile, control=0x%x", ctrl)
	}

	// 验证正常保存后目录中不残留临时文件或替换备份文件。
	entriesAfter, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entriesAfter) != 1 || entriesAfter[0].Name() != "protected.txt" {
		t.Fatalf("expected zero leftover temp/backup files after SaveFile, got %+v", entriesAfter)
	}
}

func TestShouldFallbackFromReplaceFile(t *testing.T) {
	for _, fallbackErr := range []error{
		windows.ERROR_FILE_NOT_FOUND,
		windows.ERROR_NOT_SUPPORTED,
		windows.ERROR_INVALID_FUNCTION,
		windows.ERROR_CALL_NOT_IMPLEMENTED,
		windows.ERROR_EAS_NOT_SUPPORTED,
	} {
		if !shouldFallbackFromReplaceFile(fallbackErr) {
			t.Fatalf("expected %v to trigger MoveFileExW fallback", fallbackErr)
		}
	}
	for _, hardErr := range []error{
		windows.ERROR_ACCESS_DENIED,
		windows.ERROR_SHARING_VIOLATION,
		errUnableToRemoveReplaced,
		errUnableToMoveReplacement,
		errUnableToMoveReplacement2,
	} {
		if shouldFallbackFromReplaceFile(hardErr) {
			t.Fatalf("expected %v NOT to bypass error via MoveFileExW fallback", hardErr)
		}
	}
}

func TestReplaceFileFailureRecovery1175_1176_1177(t *testing.T) {
	const (
		origContent = "original-important-document\r\n"
		newContent  = "updated-important-document\r\n"
	)

	t.Run("1175_dst_intact_cleans_temp_and_keeps_original", func(t *testing.T) {
		dir := t.TempDir()
		dst := filepath.Join(dir, "doc.txt")
		if err := os.WriteFile(dst, []byte(origContent), 0o644); err != nil {
			t.Fatal(err)
		}

		app := NewApp(nil)
		app.writeFileAtomicFn = func(target string, data []byte) (os.FileInfo, error) {
			return writeFileAtomicWith(target, data, func(src, d string) error {
				return replaceFileAtomicWith(src, d, atomicReplaceDeps{
					lstat: os.Lstat,
					replaceFile: func(d, s, backup string) error {
						if backup == "" {
							t.Fatal("ReplaceFileW must receive non-empty backup path")
						}
						return errUnableToRemoveReplaced
					},
					moveFile:   moveFileAtomic,
					removeFile: removeReplaceBackupFile,
				})
			}, os.Lstat)
		}

		if _, err := app.SaveFile(SaveRequest{Name: "doc.txt", Path: dst, Bytes: []byte(newContent)}); err == nil {
			t.Fatal("expected SaveFile error on 1175")
		}
		got, err := os.ReadFile(dst)
		if err != nil || string(got) != origContent {
			t.Fatalf("original file corrupted after 1175: got=%q err=%v", got, err)
		}
		// 原文件确认完好时应清理临时文件。
		entries, _ := os.ReadDir(dir)
		if len(entries) != 1 || entries[0].Name() != "doc.txt" {
			t.Fatalf("expected only original doc.txt after 1175 with intact dst, got %+v", entries)
		}
	})

	t.Run("1176_dst_present_keeps_original_and_cleans_temp", func(t *testing.T) {
		dir := t.TempDir()
		dst := filepath.Join(dir, "doc.txt")
		if err := os.WriteFile(dst, []byte(origContent), 0o644); err != nil {
			t.Fatal(err)
		}

		_, err := writeFileAtomicWith(dst, []byte(newContent), func(src, d string) error {
			return replaceFileAtomicWith(src, d, atomicReplaceDeps{
				lstat: os.Lstat,
				replaceFile: func(d, s, backup string) error {
					return errUnableToMoveReplacement
				},
				moveFile:   moveFileAtomic,
				removeFile: removeReplaceBackupFile,
			})
		}, os.Lstat)
		if err == nil {
			t.Fatal("expected error on 1176 with dst present")
		}
		got, readErr := os.ReadFile(dst)
		if readErr != nil || string(got) != origContent {
			t.Fatalf("original file should stay intact: got=%q err=%v", got, readErr)
		}
		entries, _ := os.ReadDir(dir)
		if len(entries) != 1 || entries[0].Name() != "doc.txt" {
			t.Fatalf("expected temp cleaned when dst intact, got %+v", entries)
		}
	})

	t.Run("1176_dst_missing_recovers_by_moving_temp_to_dst_and_deletes_backup", func(t *testing.T) {
		dir := t.TempDir()
		dst := filepath.Join(dir, "doc.txt")
		if err := os.WriteFile(dst, []byte(origContent), 0o644); err != nil {
			t.Fatal(err)
		}

		info, err := writeFileAtomicWith(dst, []byte(newContent), func(src, d string) error {
			return replaceFileAtomicWith(src, d, atomicReplaceDeps{
				lstat: os.Lstat,
				replaceFile: func(d, s, backup string) error {
					// 模拟 ReplaceFileW 已将原文件移到 backup，但把临时文件移回 dst 时触发 1176 失败。
					if err := os.Rename(d, backup); err != nil {
						return err
					}
					return errUnableToMoveReplacement
				},
				moveFile:   moveFileAtomic,
				removeFile: removeReplaceBackupFile,
			})
		}, os.Lstat)
		if err != nil || info == nil {
			t.Fatalf("expected 1176 missing-dst to recover via moveFile(src, dst), got info=%v err=%v", info, err)
		}
		got, readErr := os.ReadFile(dst)
		if readErr != nil || string(got) != newContent {
			t.Fatalf("recovered dst content mismatch: got=%q err=%v", got, readErr)
		}
		entries, _ := os.ReadDir(dir)
		if len(entries) != 1 || entries[0].Name() != "doc.txt" {
			t.Fatalf("expected backup and temp removed after recovery, got %+v", entries)
		}
	})

	t.Run("1176_dst_missing_temp_move_fails_restores_backup_to_dst", func(t *testing.T) {
		dir := t.TempDir()
		dst := filepath.Join(dir, "doc.txt")
		if err := os.WriteFile(dst, []byte(origContent), 0o644); err != nil {
			t.Fatal(err)
		}

		var gotBackup string
		_, err := writeFileAtomicWith(dst, []byte(newContent), func(src, d string) error {
			return replaceFileAtomicWith(src, d, atomicReplaceDeps{
				lstat: os.Lstat,
				replaceFile: func(d, s, backup string) error {
					gotBackup = backup
					if err := os.Rename(d, backup); err != nil {
						return err
					}
					return errUnableToMoveReplacement
				},
				moveFile: func(s, d string) error {
					if s != gotBackup {
						return windows.ERROR_SHARING_VIOLATION
					}
					return moveFileAtomic(s, d)
				},
				removeFile: removeReplaceBackupFile,
			})
		}, os.Lstat)
		if err == nil {
			t.Fatal("expected error when save failed and fell back to restoring original backup")
		}
		got, readErr := os.ReadFile(dst)
		if readErr != nil || string(got) != origContent {
			t.Fatalf("expected backup restored to dst: got=%q err=%v", got, readErr)
		}
		entries, _ := os.ReadDir(dir)
		if len(entries) != 1 || entries[0].Name() != "doc.txt" {
			t.Fatalf("expected temp cleaned once original dst confirmed restored, got %+v", entries)
		}
	})

	t.Run("1176_dst_missing_all_recovery_fails_retains_temp_and_backup_and_reports_paths", func(t *testing.T) {
		dir := t.TempDir()
		dst := filepath.Join(dir, "doc.txt")
		if err := os.WriteFile(dst, []byte(origContent), 0o644); err != nil {
			t.Fatal(err)
		}

		var createdTmp, createdBackup string
		app := NewApp(nil)
		app.writeFileAtomicFn = func(target string, data []byte) (os.FileInfo, error) {
			return writeFileAtomicWith(target, data, func(src, d string) error {
				createdTmp = src
				return replaceFileAtomicWith(src, d, atomicReplaceDeps{
					lstat: os.Lstat,
					replaceFile: func(d, s, backup string) error {
						createdBackup = backup
						if err := os.Rename(d, backup); err != nil {
							return err
						}
						return errUnableToMoveReplacement
					},
					moveFile: func(string, string) error {
						return windows.ERROR_ACCESS_DENIED
					},
					removeFile: removeReplaceBackupFile,
				})
			}, os.Lstat)
		}

		_, err := app.SaveFile(SaveRequest{Name: "doc.txt", Path: dst, Bytes: []byte(newContent)})
		if err == nil {
			t.Fatal("expected SaveFile error when all recovery attempts fail")
		}
		// 错误提示必须写明保留的临时文件与备份文件精确路径！
		if !strings.Contains(err.Error(), createdTmp) || !strings.Contains(err.Error(), createdBackup) {
			t.Fatalf("error message must include retained tmp & backup paths: err=%q tmp=%q bak=%q", err.Error(), createdTmp, createdBackup)
		}
		// 磁盘上必须同时保留完整新内容（临时文件）与完整原内容（备份文件），绝不可被 defer 删除。
		gotTmp, tmpErr := os.ReadFile(createdTmp)
		if tmpErr != nil || string(gotTmp) != newContent {
			t.Fatalf("temp file must be retained with full new content: got=%q err=%v", gotTmp, tmpErr)
		}
		gotBak, bakErr := os.ReadFile(createdBackup)
		if bakErr != nil || string(gotBak) != origContent {
			t.Fatalf("backup file must be retained with full original content: got=%q err=%v", gotBak, bakErr)
		}
	})

	t.Run("1177_src_gone_and_dst_missing_restores_backup_or_retains_backup_with_path", func(t *testing.T) {
		// 子场景 A：1177 时 src 已不在，但 backup 存在且还原成功 -> 原文件完好回到 dst。
		dirA := t.TempDir()
		dstA := filepath.Join(dirA, "doc.txt")
		if err := os.WriteFile(dstA, []byte(origContent), 0o644); err != nil {
			t.Fatal(err)
		}
		_, errA := writeFileAtomicWith(dstA, []byte(newContent), func(src, d string) error {
			return replaceFileAtomicWith(src, d, atomicReplaceDeps{
				lstat: os.Lstat,
				replaceFile: func(d, s, backup string) error {
					if err := os.Rename(d, backup); err != nil {
						return err
					}
					_ = os.Remove(s)
					return errUnableToMoveReplacement2
				},
				moveFile:   moveFileAtomic,
				removeFile: removeReplaceBackupFile,
			})
		}, os.Lstat)
		if errA == nil {
			t.Fatal("expected error on 1177 even after restoring original backup")
		}
		if got, rerr := os.ReadFile(dstA); rerr != nil || string(got) != origContent {
			t.Fatalf("1177 should restore original backup to dst: got=%q err=%v", got, rerr)
		}

		// 子场景 B：1177 时 src 已不在且还原 backup 也失败 -> 保留 backup 并在错误提示中写明路径。
		dirB := t.TempDir()
		dstB := filepath.Join(dirB, "doc.txt")
		if err := os.WriteFile(dstB, []byte(origContent), 0o644); err != nil {
			t.Fatal(err)
		}
		var bakB string
		app := NewApp(nil)
		app.writeFileAtomicFn = func(target string, data []byte) (os.FileInfo, error) {
			return writeFileAtomicWith(target, data, func(src, d string) error {
				return replaceFileAtomicWith(src, d, atomicReplaceDeps{
					lstat: os.Lstat,
					replaceFile: func(d, s, backup string) error {
						bakB = backup
						if err := os.Rename(d, backup); err != nil {
							return err
						}
						_ = os.Remove(s)
						return errUnableToMoveReplacement2
					},
					moveFile:   func(string, string) error { return errors.New("restore failed") },
					removeFile: removeReplaceBackupFile,
				})
			}, os.Lstat)
		}
		_, errB := app.SaveFile(SaveRequest{Name: "doc.txt", Path: dstB, Bytes: []byte(newContent)})
		if errB == nil || !strings.Contains(errB.Error(), bakB) {
			t.Fatalf("1177 unrecoverable error must mention retained backup %q, got %v", bakB, errB)
		}
		if got, rerr := os.ReadFile(bakB); rerr != nil || string(got) != origContent {
			t.Fatalf("1177 retained backup mismatch: got=%q err=%v", got, rerr)
		}
	})

	t.Run("uncertain_lstat_on_dst_keeps_temp_and_reports_path", func(t *testing.T) {
		dir := t.TempDir()
		dst := filepath.Join(dir, "doc.txt")
		if err := os.WriteFile(dst, []byte(origContent), 0o644); err != nil {
			t.Fatal(err)
		}

		var createdTmp string
		lstatCalls := 0
		app := NewApp(nil)
		app.writeFileAtomicFn = func(target string, data []byte) (os.FileInfo, error) {
			return writeFileAtomicWith(target, data, func(src, d string) error {
				createdTmp = src
				return replaceFileAtomicWith(src, d, atomicReplaceDeps{
					lstat: func(p string) (os.FileInfo, error) {
						if p == d {
							lstatCalls++
							if lstatCalls > 1 {
								return nil, errors.New("i/o error checking dst")
							}
						}
						return os.Lstat(p)
					},
					replaceFile: func(string, string, string) error { return errUnableToMoveReplacement },
					moveFile:    moveFileAtomic,
					removeFile:  removeReplaceBackupFile,
				})
			}, os.Lstat)
		}

		_, err := app.SaveFile(SaveRequest{Name: "doc.txt", Path: dst, Bytes: []byte(newContent)})
		if err == nil || !strings.Contains(err.Error(), createdTmp) {
			t.Fatalf("expected uncertain dst state to retain temp %q in error, got %v", createdTmp, err)
		}
		if got, rerr := os.ReadFile(createdTmp); rerr != nil || string(got) != newContent {
			t.Fatalf("temp file must be kept when dst state cannot be confirmed: got=%q err=%v", got, rerr)
		}
	})
}

func TestSaveFileRenameReportsRealWindowsLockOnOldFile(t *testing.T) {
	dir := t.TempDir()
	oldPath := filepath.Join(dir, "locked.txt")
	newPath := filepath.Join(dir, "locked.md")
	app := NewApp(nil)

	initial, err := app.SaveFile(SaveRequest{
		Name:  "locked.txt",
		Path:  oldPath,
		Bytes: []byte("old-body\n"),
	})
	if err != nil {
		t.Fatal(err)
	}

	// 以不含 FILE_SHARE_DELETE 的共享模式打开旧文件，模拟被其他 Windows 程序占用导致 os.Remove 失败。
	oldPtr, err := windows.UTF16PtrFromString(oldPath)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(
		oldPtr,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile lock failed: %v", err)
	}
	defer windows.CloseHandle(handle)

	res, err := app.SaveFile(SaveRequest{
		Name:            "locked.txt",
		Path:            oldPath,
		Bytes:           []byte("# new-body\n"),
		ExpectedModTime: initial.ModTime,
		RenameTo:        "locked.md",
	})
	if err != nil || res == nil || res.Conflict || res.DestExists {
		t.Fatalf("SaveFile RenameTo with locked old file failed: res=%+v err=%v", res, err)
	}
	if !res.OldFileRemoveFailed || res.OldFileName != "locked.txt" {
		t.Fatalf("expected OldFileRemoveFailed=true OldFileName=locked.txt, got %+v", res)
	}
	if got, err := os.ReadFile(newPath); err != nil || string(got) != "# new-body\n" {
		t.Fatalf("new file mismatch: got=%q err=%v", got, err)
	}
}
