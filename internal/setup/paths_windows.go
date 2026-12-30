//go:build windows

// 本文件负责按“命令行参数 → 已有安装位置 → 非系统可用固定磁盘 → 系统 Program Files”解析默认安装与卸载目录。
package setup

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

const (
	// minInstallFreeBytes 要求候选非系统固定磁盘至少具备 30 MB 可用空间。
	minInstallFreeBytes uint64 = 30 * 1024 * 1024
	// MinInstallRequiredBytes 为交互安装界面空间预检的安全可用空间下限（32 MiB）。
	MinInstallRequiredBytes uint64 = 32 * 1024 * 1024
	fallbackProgramDir             = `C:\Program Files`
)

// DriveSpaceInfo 描述目标安装目录所在磁盘卷的可用空间、只读状态与内联提示信息。
type DriveSpaceInfo struct {
	FreeBytes   uint64
	HasFreeInfo bool
	ReadOnly    bool
	Warning     string
}

type pathProbeDeps struct {
	readInstalledDir func() string
	systemDriveRoot  func() string
	getDriveType     func(root string) uint32
	getVolumeFlags   func(root string) (uint32, bool)
	getFreeBytes     func(root string) (uint64, bool)
	programFilesDir  func() string
}

// DefaultInstallDir 按约定顺序确定默认安装目录，优先选用首个可用非系统固定磁盘的纯英文 Foolscap 目录。
func DefaultInstallDir(cliDir string) string {
	return defaultInstallDirWith(cliDir, defaultPathProbeDeps())
}

// ResolveUninstallDir 根据卸载命令行参数、当前可执行文件位置与注册表记录确定待卸载目录。
func ResolveUninstallDir(cli UninstallCLIArgs) string {
	if cli.OrigInstallDir != "" {
		return cleanInstallDir(cli.OrigInstallDir)
	}
	exeDir := ""
	if exePath, err := os.Executable(); err == nil {
		exeDir = cleanInstallDir(filepath.Dir(exePath))
	}
	if exeDir != "" && !isInsideOrEqualDir(exeDir, os.TempDir()) {
		return exeDir
	}
	if regDir := readExistingInstallLocation(winRegStore{}); regDir != "" {
		return regDir
	}
	return exeDir
}

func defaultInstallDirWith(cliDir string, deps pathProbeDeps) string {
	existing := cleanInstallDir(deps.readInstalledDir())
	if isVolumeRoot(existing) {
		existing = ""
	}
	if cleaned := cleanInstallDir(cliDir); cleaned != "" {
		// 若命令行 /D= 与已登记的既有安装目录完全一致，则原地覆盖升级，避免迁移用户自定义目录。
		if existing != "" && strings.EqualFold(cleaned, existing) {
			return existing
		}
		// 否则与图形界面目录选择器一致，自动补齐 \Foolscap 子目录，避免污染共享目录或盘符根目录。
		return NormalizeSelectedFolder(cleaned)
	}
	if existing != "" {
		return existing
	}

	sysDrive := normalizeDriveRoot(deps.systemDriveRoot())
	for letter := byte('A'); letter <= byte('Z'); letter++ {
		root := fmt.Sprintf("%c:\\", letter)
		if sysDrive != "" && strings.EqualFold(root, sysDrive) {
			continue
		}
		if deps.getDriveType(root) != windows.DRIVE_FIXED {
			continue
		}
		flags, ok := deps.getVolumeFlags(root)
		if !ok || (flags&windows.FILE_READ_ONLY_VOLUME) != 0 {
			continue
		}
		freeBytes, ok := deps.getFreeBytes(root)
		if !ok || freeBytes < minInstallFreeBytes {
			continue
		}
		return filepath.Join(root, CompanyName)
	}

	progFiles := cleanInstallDir(deps.programFilesDir())
	if progFiles == "" {
		progFiles = fallbackProgramDir
	}
	return filepath.Join(progFiles, CompanyName)
}

func defaultPathProbeDeps() pathProbeDeps {
	return pathProbeDeps{
		readInstalledDir: func() string {
			return readExistingInstallLocation(winRegStore{})
		},
		systemDriveRoot: detectSystemDriveRoot,
		getDriveType:    queryDriveType,
		getVolumeFlags:  queryVolumeFlags,
		getFreeBytes:    queryDiskFreeBytes,
		programFilesDir: detectProgramFilesDir,
	}
}

func detectSystemDriveRoot() string {
	sysRoot := strings.TrimSpace(os.Getenv("SystemRoot"))
	if sysRoot == "" {
		if winDir, err := windows.GetWindowsDirectory(); err == nil {
			sysRoot = winDir
		}
	}
	return normalizeDriveRoot(sysRoot)
}

func normalizeDriveRoot(path string) string {
	vol := filepath.VolumeName(strings.TrimSpace(path))
	if len(vol) == 2 && isASCIIAlpha(vol[0]) && vol[1] == ':' {
		return strings.ToUpper(vol) + `\`
	}
	return ""
}

func queryDriveType(root string) uint32 {
	ptr, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return windows.DRIVE_UNKNOWN
	}
	return windows.GetDriveType(ptr)
}

func queryVolumeFlags(root string) (uint32, bool) {
	ptr, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return 0, false
	}
	var flags uint32
	if err := windows.GetVolumeInformation(ptr, nil, 0, nil, nil, &flags, nil, 0); err != nil {
		return 0, false
	}
	return flags, true
}

func queryDiskFreeBytes(root string) (uint64, bool) {
	ptr, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return 0, false
	}
	var freeAvail uint64
	if err := windows.GetDiskFreeSpaceEx(ptr, &freeAvail, nil, nil); err != nil {
		return 0, false
	}
	return freeAvail, true
}

func detectProgramFilesDir() string {
	if pf := strings.TrimSpace(os.Getenv("ProgramFiles")); pf != "" {
		return pf
	}
	if pf, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0); err == nil && pf != "" {
		return pf
	}
	return fallbackProgramDir
}

func samePath(a, b string) bool {
	ca := cleanInstallDir(a)
	cb := cleanInstallDir(b)
	return ca != "" && cb != "" && strings.EqualFold(ca, cb)
}

func isInsideOrEqualDir(target, base string) bool {
	ct := cleanInstallDir(target)
	cb := cleanInstallDir(base)
	if ct == "" || cb == "" {
		return false
	}
	if strings.EqualFold(ct, cb) {
		return true
	}
	prefix := cb
	if !strings.HasSuffix(prefix, `\`) {
		prefix += `\`
	}
	return len(ct) > len(prefix) && strings.EqualFold(ct[:len(prefix)], prefix)
}

// QueryInstallDirSpace 校验安装目录并查询所在磁盘卷的只读标志与可用空间，不足 32 MiB 或路径异常时返回内联警告。
func QueryInstallDirSpace(rawDir string) DriveSpaceInfo {
	return queryInstallDirSpaceWith(rawDir, MinInstallRequiredBytes, queryVolumeFlags, queryDiskFreeBytes)
}

func queryInstallDirSpaceWith(
	rawDir string,
	minRequired uint64,
	getVolumeFlags func(root string) (uint32, bool),
	getFreeBytes func(root string) (uint64, bool),
) DriveSpaceInfo {
	if err := ValidateInstallDir(rawDir); err != nil {
		return DriveSpaceInfo{Warning: err.Error()}
	}
	root := normalizeDriveRoot(cleanInstallDir(rawDir))
	if root == "" {
		return DriveSpaceInfo{Warning: "安装位置无效，请选择完整的本地目录路径。"}
	}
	if getVolumeFlags != nil {
		if flags, ok := getVolumeFlags(root); ok && (flags&windows.FILE_READ_ONLY_VOLUME) != 0 {
			return DriveSpaceInfo{
				ReadOnly: true,
				Warning:  fmt.Sprintf("目标磁盘 %s 为只读卷，无法写入安装文件。", root),
			}
		}
	}
	if getFreeBytes == nil {
		return DriveSpaceInfo{}
	}
	freeBytes, ok := getFreeBytes(root)
	if !ok {
		return DriveSpaceInfo{
			Warning: fmt.Sprintf("无法读取目标磁盘 %s 的可用空间，请检查路径或重新选择目录。", root),
		}
	}
	info := DriveSpaceInfo{
		FreeBytes:   freeBytes,
		HasFreeInfo: true,
	}
	if minRequired > 0 && freeBytes < minRequired {
		info.Warning = fmt.Sprintf("目标磁盘 %s 可用空间不足（仅剩 %s，至少需要 %s）。", root, FormatByteSize(freeBytes), FormatByteSize(minRequired))
	}
	return info
}

// FormatByteSize 将字节数格式化为简洁易读的容量文本（如 15 MB、128.4 GB）。
func FormatByteSize(bytes uint64) string {
	const (
		kb = 1024
		mb = 1024 * kb
		gb = 1024 * mb
	)
	switch {
	case bytes >= gb:
		return fmt.Sprintf("%.1f GB", float64(bytes)/float64(gb))
	case bytes >= 10*mb:
		return fmt.Sprintf("%.0f MB", float64(bytes)/float64(mb))
	case bytes >= mb:
		return fmt.Sprintf("%.1f MB", float64(bytes)/float64(mb))
	case bytes >= kb:
		return fmt.Sprintf("%.0f KB", float64(bytes)/float64(kb))
	default:
		return fmt.Sprintf("%d B", bytes)
	}
}

// ValidateInstallDir 校验目标安装目录为合法的本地绝对子目录，禁止空路径、相对路径、设备/UNC 路径与卷根目录。
func ValidateInstallDir(rawDir string) error {
	if strings.ContainsRune(rawDir, 0) {
		return fmt.Errorf("安装位置无效，请选择完整的本地目录路径。")
	}
	dir := cleanInstallDir(rawDir)
	if dir == "" || !filepath.IsAbs(dir) {
		return fmt.Errorf("安装位置无效，请选择完整的本地目录路径。")
	}
	if isVolumeRoot(dir) {
		return fmt.Errorf("不能直接安装到磁盘或网络共享根目录“%s”，请选择子目录（例如 %s）。", dir, NormalizeSelectedFolder(dir))
	}
	if strings.HasPrefix(dir, `\\`) {
		return fmt.Errorf("安装位置无效，请选择本地磁盘上的完整目录路径。")
	}
	vol := filepath.VolumeName(dir)
	if len(vol) != 2 || !isASCIIAlpha(vol[0]) || vol[1] != ':' {
		return fmt.Errorf("安装位置无效，请选择完整的本地目录路径。")
	}
	return nil
}

// isVolumeRoot 判断路径是否为盘符根目录（如 D:\、\\?\D:\、\\.\D:\）或 UNC 共享根目录（如 \\server\share）。
func isVolumeRoot(raw string) bool {
	cleaned := cleanInstallDir(raw)
	if cleaned == "" {
		return false
	}
	trimmed := cleaned
	if hasFoldPrefix(trimmed, `\\?\UNC\`) || hasFoldPrefix(trimmed, `\\.\UNC\`) {
		rest := strings.Trim(trimmed[len(`\\?\UNC\`):], `\`)
		return len(strings.Split(rest, `\`)) <= 2
	}
	if strings.HasPrefix(trimmed, `\\?\`) || strings.HasPrefix(trimmed, `\\.\`) {
		trimmed = trimmed[4:]
	}
	vol := filepath.VolumeName(trimmed)
	if vol == "" {
		return false
	}
	rest := strings.Trim(trimmed[len(vol):], `\`)
	return rest == ""
}
