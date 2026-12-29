//go:build windows

// 本文件实现安装目录与程序文件的 NTFS 受保护 DACL 权限加固，并在加固前固化已有非稿纸条目的原始权限。
package setup

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"golang.org/x/sys/windows"
)

const (
	// installDirSDDL 为安装目录设置受保护 DACL：SYSTEM 与 Administrators 完全控制，Users 仅读取和执行（0x1200a9），可向下继承。
	installDirSDDL = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)"
	// installFileSDDL 为主程序与卸载程序设置受保护 DACL：SYSTEM 与 Administrators 完全控制，Users 仅读取和执行（0x1200a9）。
	installFileSDDL = "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;BU)"

	// setupTempFilePrefix 与 writeFileAtomic 使用的同目录临时文件前缀保持一致。
	setupTempFilePrefix = ".foolscap-setup-"
	setupTempFileSuffix = ".tmp"
)

// MaterializeExistingNonAppACLs 将已存在安装目录中非稿纸文件/子目录的继承权限固化为显式受保护 DACL，
// 防止随后对安装目录启用受保护 DACL 时意外收窄用户自行放置文件的原有访问权限。
func MaterializeExistingNonAppACLs(dir string) error {
	cleanDir := cleanInstallDir(dir)
	if cleanDir == "" {
		return fmt.Errorf("安装目录路径为空，无法固化已有条目权限。")
	}
	if isVolumeRoot(cleanDir) {
		return fmt.Errorf("禁止修改磁盘或网络共享根目录“%s”的权限。", cleanDir)
	}

	entries, err := os.ReadDir(cleanDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("读取安装目录“%s”已有条目失败：%w", cleanDir, err)
	}

	for _, entry := range entries {
		name := entry.Name()
		if isAppManagedEntryName(name) {
			continue
		}
		entryPath := filepath.Join(cleanDir, name)
		// 跳过符号链接与目录联接等重解析点，避免提权状态下沿链接修改目录外对象的 ACL。
		if (entry.Type()&os.ModeSymlink) != 0 || isReparsePoint(entryPath) {
			continue
		}
		if err := materializeSingleEntryACL(entryPath); err != nil {
			return fmt.Errorf("保留已有条目“%s”原有权限失败：%w", entryPath, err)
		}
	}
	return nil
}

// HardenInstallPermissions 为安装目录及指定可执行文件应用受保护的 NTFS DACL，禁止普通用户写入、删除或替换程序文件。
func HardenInstallPermissions(dir string, binaryPaths ...string) error {
	cleanDir := cleanInstallDir(dir)
	if cleanDir == "" {
		return fmt.Errorf("安装目录路径为空，无法加固目录权限。")
	}
	if isVolumeRoot(cleanDir) {
		return fmt.Errorf("禁止修改磁盘或网络共享根目录“%s”的权限。", cleanDir)
	}

	dirSD, err := windows.SecurityDescriptorFromString(installDirSDDL)
	if err != nil {
		return fmt.Errorf("解析安装目录安全描述符失败：%w", err)
	}
	dirDACL, _, err := dirSD.DACL()
	if err != nil {
		return fmt.Errorf("提取安装目录 DACL 失败：%w", err)
	}

	ownerSID, secInfo := hardenedSecurityInfoAndOwner()
	if err := windows.SetNamedSecurityInfo(
		cleanDir,
		windows.SE_FILE_OBJECT,
		secInfo,
		ownerSID,
		nil,
		dirDACL,
		nil,
	); err != nil {
		return fmt.Errorf("设置安装目录“%s”受保护权限失败：%w", cleanDir, err)
	}
	runtime.KeepAlive(dirSD)

	if len(binaryPaths) == 0 {
		return nil
	}

	fileSD, err := windows.SecurityDescriptorFromString(installFileSDDL)
	if err != nil {
		return fmt.Errorf("解析程序文件安全描述符失败：%w", err)
	}
	fileDACL, _, err := fileSD.DACL()
	if err != nil {
		return fmt.Errorf("提取程序文件 DACL 失败：%w", err)
	}

	for _, rawPath := range binaryPaths {
		cleanPath := cleanInstallDir(rawPath)
		if cleanPath == "" {
			return fmt.Errorf("程序文件路径为空，无法加固文件权限。")
		}
		if err := windows.SetNamedSecurityInfo(
			cleanPath,
			windows.SE_FILE_OBJECT,
			secInfo,
			ownerSID,
			nil,
			fileDACL,
			nil,
		); err != nil {
			return fmt.Errorf("设置程序文件“%s”受保护权限失败：%w", cleanPath, err)
		}
	}
	runtime.KeepAlive(fileSD)
	return nil
}

// materializeSingleEntryACL 读取单个条目的有效 DACL，剥离继承标记后以受保护 DACL 显式回写。
func materializeSingleEntryACL(entryPath string) error {
	sd, err := windows.GetNamedSecurityInfo(
		entryPath,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		return err
	}
	if sd == nil {
		return nil
	}

	control, _, err := sd.Control()
	if err != nil {
		return err
	}
	// 条目已禁用继承时无需重复改写，避免影响用户自定义权限或重复安装时做无谓写入。
	if (control & windows.SE_DACL_PROTECTED) != 0 {
		return nil
	}

	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	if dacl != nil {
		// SetNamedSecurityInfo 配合 PROTECTED_DACL 时可能忽略仍带 INHERITED_ACE 标记的项，
		// 因此需先清除每条 ACE 的 INHERITED_ACE 位，将继承权限转换为显式权限。
		for i := uint32(0); i < uint32(dacl.AceCount); i++ {
			var ace *windows.ACCESS_ALLOWED_ACE
			if err := windows.GetAce(dacl, i, &ace); err != nil {
				return err
			}
			ace.Header.AceFlags &^= windows.INHERITED_ACE
		}
	}

	err = windows.SetNamedSecurityInfo(
		entryPath,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		dacl,
		nil,
	)
	runtime.KeepAlive(sd)
	return err
}

// hardenedSecurityInfoAndOwner 返回加固时使用的安全信息标志；在管理员提权进程中同步将所有者设为 BUILTIN\Administrators，
// 防止普通用户预先创建目标目录后仍凭借所有者隐式 WRITE_DAC 权限还原可写访问。
func hardenedSecurityInfoAndOwner() (*windows.SID, windows.SECURITY_INFORMATION) {
	secInfo := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION)
	token := windows.GetCurrentProcessToken()
	if !token.IsElevated() {
		return nil, secInfo
	}
	adminSID, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return nil, secInfo
	}
	isAdmin, err := token.IsMember(adminSID)
	if err != nil || !isAdmin {
		return nil, secInfo
	}
	return adminSID, secInfo | windows.OWNER_SECURITY_INFORMATION
}

func isAppManagedEntryName(name string) bool {
	if strings.EqualFold(name, ExeName) || strings.EqualFold(name, UninstallExeName) {
		return true
	}
	lower := strings.ToLower(name)
	return strings.HasPrefix(lower, setupTempFilePrefix) || strings.HasSuffix(lower, setupTempFileSuffix)
}

func isReparsePoint(path string) bool {
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	attrs, err := windows.GetFileAttributes(ptr)
	if err != nil {
		return false
	}
	return (attrs & windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0
}
