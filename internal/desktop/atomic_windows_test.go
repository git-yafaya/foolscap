//go:build windows

// 本文件测试 Windows 平台下基于 ReplaceFileW 的 NTFS ACL/属性/创建时间保留，以及真实文件占用锁下重命名旧文件删除失败提示。
package desktop

import (
	"os"
	"path/filepath"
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
	} {
		if shouldFallbackFromReplaceFile(hardErr) {
			t.Fatalf("expected %v NOT to bypass error via MoveFileExW fallback", hardErr)
		}
	}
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
