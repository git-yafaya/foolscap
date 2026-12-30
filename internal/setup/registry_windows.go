//go:build windows

// 本文件封装 Windows 64 位视图注册表操作，负责写入与清理“打开方式”候选列表、默认程序关联及系统卸载信息。
package setup

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	openWithAppKeyPath     = `Software\Classes\Applications\` + ExeName
	progIDKeyPath          = `Software\Classes\` + ProgID
	progIDDescription      = "稿纸文本文档"
	defaultAppRootKeyPath  = `Software\` + RegisteredAppKey
	registeredAppsKeyPath  = `Software\RegisteredApplications`
	defaultBackupValueName = "Foolscap_Backup"
	shcneAssocChanged      = 0x08000000
	shcnfIDList            = 0x0000
	regKeyWow6464          = 0x0100
)

var userChoiceCheckExtensions = []string{".txt", ".md"}

var (
	modAdvapi32        = windows.NewLazySystemDLL("advapi32.dll")
	procRegDeleteKeyEx = modAdvapi32.NewProc("RegDeleteKeyExW")

	modShell32         = windows.NewLazySystemDLL("shell32.dll")
	procSHChangeNotify = modShell32.NewProc("SHChangeNotify")
)

type regRoot int

const (
	regHKLM regRoot = iota
	regHKCU
)

// regStore 抽象注册表读写接口，便于在单元测试中隔离宿主机真实注册表。
type regStore interface {
	keyExists(root regRoot, path string) (bool, error)
	getString(root regRoot, path, name string) (string, error)
	setString(root regRoot, path, name, value string) error
	setDWORD(root regRoot, path, name string, value uint32) error
	deleteValue(root regRoot, path, name string) error
	deleteTree(root regRoot, path string) error
}

type winRegStore struct {
	overrideRoot registry.Key
	prefix       string
}

// newScopedWinRegStore 构造限定在指定根键与前缀子树下的真实注册表存取器，用于无副作用隔离测试。
func newScopedWinRegStore(root registry.Key, prefix string) winRegStore {
	return winRegStore{
		overrideRoot: root,
		prefix:       strings.Trim(prefix, `\`),
	}
}

func (w winRegStore) resolve(root regRoot, path string) (registry.Key, string) {
	cleaned := strings.Trim(path, `\`)
	if w.prefix != "" {
		base := w.overrideRoot
		if base == 0 {
			base = registry.CURRENT_USER
		}
		hive := "HKLM"
		if root == regHKCU {
			hive = "HKCU"
		}
		if cleaned == "" {
			return base, w.prefix + `\` + hive
		}
		return base, w.prefix + `\` + hive + `\` + cleaned
	}
	if w.overrideRoot != 0 {
		return w.overrideRoot, cleaned
	}
	if root == regHKCU {
		return registry.CURRENT_USER, cleaned
	}
	return registry.LOCAL_MACHINE, cleaned
}

func isRegNotExist(err error) bool {
	return errors.Is(err, registry.ErrNotExist) ||
		errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
		errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
}

func (w winRegStore) keyExists(root regRoot, path string) (bool, error) {
	base, fullPath := w.resolve(root, path)
	k, err := registry.OpenKey(base, fullPath, registry.QUERY_VALUE|registry.WOW64_64KEY)
	if err != nil {
		if isRegNotExist(err) {
			return false, nil
		}
		return false, err
	}
	_ = k.Close()
	return true, nil
}

func (w winRegStore) getString(root regRoot, path, name string) (string, error) {
	base, fullPath := w.resolve(root, path)
	k, err := registry.OpenKey(base, fullPath, registry.QUERY_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return "", err
	}
	defer k.Close()
	val, _, err := k.GetStringValue(name)
	return val, err
}

func (w winRegStore) setString(root regRoot, path, name, value string) error {
	base, fullPath := w.resolve(root, path)
	k, _, err := registry.CreateKey(base, fullPath, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return err
	}
	defer k.Close()
	return k.SetStringValue(name, value)
}

func (w winRegStore) setDWORD(root regRoot, path, name string, value uint32) error {
	base, fullPath := w.resolve(root, path)
	k, _, err := registry.CreateKey(base, fullPath, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return err
	}
	defer k.Close()
	return k.SetDWordValue(name, value)
}

func (w winRegStore) deleteValue(root regRoot, path, name string) error {
	base, fullPath := w.resolve(root, path)
	k, err := registry.OpenKey(base, fullPath, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		if isRegNotExist(err) {
			return nil
		}
		return err
	}
	defer k.Close()
	if err := k.DeleteValue(name); err != nil && !isRegNotExist(err) {
		return err
	}
	return nil
}

func (w winRegStore) deleteTree(root regRoot, path string) error {
	base, fullPath := w.resolve(root, path)
	return deleteRegTree64(base, fullPath)
}

func deleteRegTree64(base registry.Key, path string) error {
	k, err := registry.OpenKey(base, path, registry.ENUMERATE_SUB_KEYS|registry.WOW64_64KEY)
	if err != nil {
		if isRegNotExist(err) {
			return nil
		}
		return err
	}
	subkeys, readErr := k.ReadSubKeyNames(-1)
	_ = k.Close()
	if readErr != nil && !isRegNotExist(readErr) {
		return readErr
	}
	for _, sub := range subkeys {
		if err := deleteRegTree64(base, path+`\`+sub); err != nil {
			return err
		}
	}
	return regDeleteKey64(base, path)
}

// regDeleteKey64 显式通过 RegDeleteKeyExW 在 64 位注册表视图下删除空键。
func regDeleteKey64(root registry.Key, path string) error {
	pathPtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	ret, _, _ := procRegDeleteKeyEx.Call(
		uintptr(root),
		uintptr(unsafePointerUTF16(pathPtr)),
		regKeyWow6464,
		0,
	)
	if ret == 0 || ret == uintptr(windows.ERROR_FILE_NOT_FOUND) || ret == uintptr(windows.ERROR_PATH_NOT_FOUND) {
		return nil
	}
	return windows.Errno(ret)
}

func notifyShellAssocChanged() {
	_, _, _ = procSHChangeNotify.Call(shcneAssocChanged, shcnfIDList, 0, 0)
}

func readExistingInstallLocation(store regStore) string {
	for _, root := range []regRoot{regHKLM, regHKCU} {
		val, err := store.getString(root, UninstallRegKey, "InstallLocation")
		if err == nil {
			if cleaned := cleanInstallDir(val); cleaned != "" {
				return cleaned
			}
		}
	}
	return ""
}

// registerOpenWith 注册 Applications\foolscap.exe 及 33 种后缀的 OpenWithList，不改动默认程序关联。
func registerOpenWith(store regStore, installDir string) error {
	exePath := filepath.Join(installDir, ExeName)
	command := fmt.Sprintf(`"%s" "%%1"`, exePath)

	if err := store.setString(regHKLM, openWithAppKeyPath, "FriendlyAppName", AppName); err != nil {
		return fmt.Errorf("写入打开方式应用名称失败：%w", err)
	}
	if err := store.setString(regHKLM, openWithAppKeyPath+`\DefaultIcon`, "", exePath+",0"); err != nil {
		return fmt.Errorf("写入打开方式图标失败：%w", err)
	}
	if err := store.setString(regHKLM, openWithAppKeyPath+`\shell\open\command`, "", command); err != nil {
		return fmt.Errorf("写入打开方式命令失败：%w", err)
	}

	supportedTypesKey := openWithAppKeyPath + `\SupportedTypes`
	for _, ext := range OpenWithExtensions {
		if err := store.setString(regHKLM, supportedTypesKey, ext, ""); err != nil {
			return fmt.Errorf("写入支持后缀 %s 失败：%w", ext, err)
		}
		openWithKey := fmt.Sprintf(`Software\Classes\%s\OpenWithList\%s`, ext, ExeName)
		if err := store.setString(regHKLM, openWithKey, "", ""); err != nil {
			return fmt.Errorf("写入 %s 打开方式列表失败：%w", ext, err)
		}
	}
	return nil
}

// updateExistingOpenWithTarget 若系统已存在 Applications\foolscap.exe 注册项，则将其图标与打开命令更新到新安装目录。
func updateExistingOpenWithTarget(store regStore, installDir string) (bool, error) {
	exists, err := store.keyExists(regHKLM, openWithAppKeyPath)
	if err != nil {
		return false, fmt.Errorf("检查既有“打开方式”注册项失败：%w", err)
	}
	if !exists {
		return false, nil
	}
	exePath := filepath.Join(installDir, ExeName)
	command := fmt.Sprintf(`"%s" "%%1"`, exePath)
	if err := store.setString(regHKLM, openWithAppKeyPath+`\DefaultIcon`, "", exePath+",0"); err != nil {
		return false, fmt.Errorf("更新打开方式图标失败：%w", err)
	}
	if err := store.setString(regHKLM, openWithAppKeyPath+`\shell\open\command`, "", command); err != nil {
		return false, fmt.Errorf("更新打开方式命令失败：%w", err)
	}
	return true, nil
}

// hasExistingOpenWith 检测系统中是否存在稿纸注册的“打开方式”主项或任意后缀 OpenWithList 项。
func hasExistingOpenWith(store regStore) (bool, error) {
	for _, root := range []regRoot{regHKLM, regHKCU} {
		exists, err := store.keyExists(root, openWithAppKeyPath)
		if err != nil {
			if root == regHKLM {
				return false, fmt.Errorf("检查既有“打开方式”注册项失败：%w", err)
			}
			continue
		}
		if exists {
			return true, nil
		}
		for _, ext := range OpenWithExtensions {
			openWithKey := fmt.Sprintf(`Software\Classes\%s\OpenWithList\%s`, ext, ExeName)
			exists, err := store.keyExists(root, openWithKey)
			if err != nil {
				if root == regHKLM {
					return false, fmt.Errorf("检查 %s 打开方式列表失败：%w", ext, err)
				}
				continue
			}
			if exists {
				return true, nil
			}
		}
	}
	return false, nil
}

// unregisterOpenWith 仅移除稿纸自身注册的 OpenWithList 项与 Applications\foolscap.exe 子树。
func unregisterOpenWith(store regStore) error {
	var firstErr error
	for _, root := range []regRoot{regHKLM, regHKCU} {
		for _, ext := range OpenWithExtensions {
			openWithKey := fmt.Sprintf(`Software\Classes\%s\OpenWithList\%s`, ext, ExeName)
			if err := store.deleteTree(root, openWithKey); err != nil && firstErr == nil && root == regHKLM {
				firstErr = err
			}
		}
		if err := store.deleteTree(root, openWithAppKeyPath); err != nil && firstErr == nil && root == regHKLM {
			firstErr = err
		}
	}
	return firstErr
}

// registerDefaultApp 注册 ProgID、Windows 默认应用 Capabilities 以及安全文本后缀的默认关联与原关联备份。
func registerDefaultApp(store regStore, installDir string) error {
	exePath := filepath.Join(installDir, ExeName)
	command := fmt.Sprintf(`"%s" "%%1"`, exePath)

	if err := store.setString(regHKLM, progIDKeyPath, "", progIDDescription); err != nil {
		return fmt.Errorf("写入默认文档类型描述失败：%w", err)
	}
	if err := store.setString(regHKLM, progIDKeyPath+`\DefaultIcon`, "", exePath+",0"); err != nil {
		return fmt.Errorf("写入默认文档图标失败：%w", err)
	}
	if err := store.setString(regHKLM, progIDKeyPath+`\shell\open\command`, "", command); err != nil {
		return fmt.Errorf("写入默认文档打开命令失败：%w", err)
	}

	if err := store.setString(regHKLM, CapabilitiesRegKey, "ApplicationName", AppName); err != nil {
		return fmt.Errorf("写入默认应用名称失败：%w", err)
	}
	if err := store.setString(regHKLM, CapabilitiesRegKey, "ApplicationDescription", AppDescription); err != nil {
		return fmt.Errorf("写入默认应用描述失败：%w", err)
	}

	fileAssocKey := CapabilitiesRegKey + `\FileAssociations`
	for _, ext := range DefaultAppExtensions {
		if err := store.setString(regHKLM, fileAssocKey, ext, ProgID); err != nil {
			return fmt.Errorf("写入默认应用支持后缀 %s 失败：%w", ext, err)
		}
	}
	if err := store.setString(regHKLM, registeredAppsKeyPath, RegisteredAppKey, CapabilitiesRegKey); err != nil {
		return fmt.Errorf("写入系统已注册应用列表失败：%w", err)
	}

	for _, ext := range DefaultAppExtensions {
		extKey := fmt.Sprintf(`Software\Classes\%s`, ext)
		if err := store.setString(regHKLM, extKey+`\OpenWithProgids`, ProgID, ""); err != nil {
			return fmt.Errorf("写入 %s OpenWithProgids 失败：%w", ext, err)
		}

		curDefault, err := store.getString(regHKLM, extKey, "")
		if err != nil && !isRegNotExist(err) {
			return fmt.Errorf("读取 %s 原默认关联失败：%w", ext, err)
		}
		if !strings.EqualFold(curDefault, ProgID) {
			// 仅在尚未存在备份值时记录原关联，避免重装或覆盖安装时覆盖用户最初的默认程序。
			if _, bErr := store.getString(regHKLM, extKey, defaultBackupValueName); isRegNotExist(bErr) {
				if err := store.setString(regHKLM, extKey, defaultBackupValueName, curDefault); err != nil {
					return fmt.Errorf("备份 %s 原默认关联失败：%w", ext, err)
				}
			} else if bErr != nil {
				return fmt.Errorf("读取 %s 默认关联备份失败：%w", ext, bErr)
			}
			if err := store.setString(regHKLM, extKey, "", ProgID); err != nil {
				return fmt.Errorf("写入 %s 默认关联失败：%w", ext, err)
			}
		}
	}
	return nil
}

// updateExistingDefaultAppTarget 若系统已存在 Foolscap.Document 文档类型，则将其图标与打开命令更新到新安装目录。
func updateExistingDefaultAppTarget(store regStore, installDir string) (bool, error) {
	exists, err := store.keyExists(regHKLM, progIDKeyPath)
	if err != nil {
		return false, fmt.Errorf("检查既有默认程序注册项失败：%w", err)
	}
	if !exists {
		return false, nil
	}
	exePath := filepath.Join(installDir, ExeName)
	command := fmt.Sprintf(`"%s" "%%1"`, exePath)
	if err := store.setString(regHKLM, progIDKeyPath+`\DefaultIcon`, "", exePath+",0"); err != nil {
		return false, fmt.Errorf("更新默认文档图标失败：%w", err)
	}
	if err := store.setString(regHKLM, progIDKeyPath+`\shell\open\command`, "", command); err != nil {
		return false, fmt.Errorf("更新默认文档打开命令失败：%w", err)
	}
	return true, nil
}

// hasExistingDefaultApp 检测系统中是否存在稿纸的默认程序 ProgID、能力声明或任意后缀默认关联/备份。
func hasExistingDefaultApp(store regStore) (bool, error) {
	for _, path := range []string{progIDKeyPath, defaultAppRootKeyPath} {
		exists, err := store.keyExists(regHKLM, path)
		if err != nil {
			return false, fmt.Errorf("检查既有默认程序注册项失败：%w", err)
		}
		if exists {
			return true, nil
		}
	}
	if _, err := store.getString(regHKLM, registeredAppsKeyPath, RegisteredAppKey); err == nil || errors.Is(err, registry.ErrUnexpectedType) {
		return true, nil
	} else if !isRegNotExist(err) {
		return false, fmt.Errorf("检查系统已注册应用列表失败：%w", err)
	}
	for _, ext := range DefaultAppExtensions {
		extKey := fmt.Sprintf(`Software\Classes\%s`, ext)
		if _, err := store.getString(regHKLM, extKey+`\OpenWithProgids`, ProgID); err == nil || errors.Is(err, registry.ErrUnexpectedType) {
			return true, nil
		} else if !isRegNotExist(err) {
			return false, fmt.Errorf("检查 %s OpenWithProgids 失败：%w", ext, err)
		}
		if curDefault, err := store.getString(regHKLM, extKey, ""); err == nil && strings.EqualFold(curDefault, ProgID) {
			return true, nil
		} else if err != nil && !isRegNotExist(err) && !errors.Is(err, registry.ErrUnexpectedType) {
			return false, fmt.Errorf("检查 %s 默认关联失败：%w", ext, err)
		}
		if _, err := store.getString(regHKLM, extKey, defaultBackupValueName); err == nil || errors.Is(err, registry.ErrUnexpectedType) {
			return true, nil
		} else if !isRegNotExist(err) {
			return false, fmt.Errorf("检查 %s 默认关联备份失败：%w", ext, err)
		}
	}
	return false, nil
}

// unregisterDefaultApp 清理稿纸的默认程序注册，并在当前默认关联仍指向稿纸时还原先前备份的关联。
func unregisterDefaultApp(store regStore) error {
	var firstErr error
	recordErr := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}

	for _, ext := range DefaultAppExtensions {
		extKey := fmt.Sprintf(`Software\Classes\%s`, ext)
		recordErr(store.deleteValue(regHKLM, extKey+`\OpenWithProgids`, ProgID))

		curDefault, err := store.getString(regHKLM, extKey, "")
		if err == nil && strings.EqualFold(curDefault, ProgID) {
			backup, bErr := store.getString(regHKLM, extKey, defaultBackupValueName)
			if bErr == nil && backup != "" {
				recordErr(store.setString(regHKLM, extKey, "", backup))
			} else {
				recordErr(store.deleteValue(regHKLM, extKey, ""))
			}
			recordErr(store.deleteValue(regHKLM, extKey, defaultBackupValueName))
		} else if _, bErr := store.getString(regHKLM, extKey, defaultBackupValueName); bErr == nil {
			// 其他程序已接管该后缀的默认关联，保留其设置，仅清除稿纸遗留的备份值。
			recordErr(store.deleteValue(regHKLM, extKey, defaultBackupValueName))
		}
	}

	recordErr(store.deleteValue(regHKLM, registeredAppsKeyPath, RegisteredAppKey))
	recordErr(store.deleteTree(regHKLM, defaultAppRootKeyPath))
	recordErr(store.deleteTree(regHKLM, progIDKeyPath))
	return firstErr
}

// HasConflictingUserChoice 检查发起安装用户的 .txt 或 .md 是否存在指向其他程序的 Windows UserChoice 锁定项。
// 跨账号提权时读取发起用户配置单元，若无法确定发起用户则返回 false，避免误读当前管理员的 HKCU。
func HasConflictingUserChoice() bool {
	return hasConflictingUserChoiceForUser(ResolveInitiatingUser(), OpenInitiatingUserKey)
}

func hasConflictingUserChoiceForUser(
	user InitiatingUser,
	openKeyFn func(user InitiatingUser, relPath string, access uint32) (registry.Key, error),
) bool {
	if !user.SameAccount && strings.TrimSpace(user.SID) == "" {
		return false
	}
	for _, ext := range userChoiceCheckExtensions {
		if progID, ok := readUserChoiceProgIDForUser(user, ext, openKeyFn); ok && !strings.EqualFold(progID, ProgID) {
			return true
		}
	}
	return false
}

func hasConflictingUserChoiceWith(store regStore) bool {
	for _, ext := range userChoiceCheckExtensions {
		if progID, ok := readUserChoiceProgID(store, ext); ok && !strings.EqualFold(progID, ProgID) {
			return true
		}
	}
	return false
}

func userChoicePaths(ext string) []string {
	// Windows 11 24H2 起优先使用 UserChoiceLatest\ProgId，旧版本回退读取 UserChoice。
	return []string{
		fmt.Sprintf(`Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\%s\UserChoiceLatest\ProgId`, ext),
		fmt.Sprintf(`Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\%s\UserChoice`, ext),
	}
}

func readUserChoiceProgIDForUser(
	user InitiatingUser,
	ext string,
	openKeyFn func(user InitiatingUser, relPath string, access uint32) (registry.Key, error),
) (string, bool) {
	for _, path := range userChoicePaths(ext) {
		k, err := openKeyFn(user, path, registry.QUERY_VALUE|registry.WOW64_64KEY)
		if err != nil {
			continue
		}
		progID, _, getErr := k.GetStringValue("ProgId")
		_ = k.Close()
		if getErr != nil {
			continue
		}
		if trimmed := strings.TrimSpace(progID); trimmed != "" {
			return trimmed, true
		}
	}
	return "", false
}

func readUserChoiceProgID(store regStore, ext string) (string, bool) {
	for _, path := range userChoicePaths(ext) {
		progID, err := store.getString(regHKCU, path, "ProgId")
		if err != nil {
			continue
		}
		if trimmed := strings.TrimSpace(progID); trimmed != "" {
			return trimmed, true
		}
	}
	return "", false
}

// ReadInstalledVersion 读取系统中已登记的稿纸安装版本号（不含前导 v），未安装时返回空字符串。
func ReadInstalledVersion() string {
	displayVer, _ := readExistingUninstallVersions(winRegStore{})
	return displayVer
}

// readExistingUninstallVersions 读取 HKLM 卸载注册表项中既有的 DisplayVersion 与 PreviousVersion。
func readExistingUninstallVersions(store regStore) (displayVersion, previousVersion string) {
	if val, err := store.getString(regHKLM, UninstallRegKey, "DisplayVersion"); err == nil {
		displayVersion = normalizeUninstallVersion(val)
	}
	if val, err := store.getString(regHKLM, UninstallRegKey, PreviousVersionValueName); err == nil {
		previousVersion = normalizeUninstallVersion(val)
	}
	return displayVersion, previousVersion
}

// resolvePreviousVersion 根据既有版本与目标版本计算应保留或写入的 PreviousVersion；首次安装返回空字符串。
func resolvePreviousVersion(existingDisplay, existingPrevious, targetVersion string) string {
	prevDisplay := normalizeUninstallVersion(existingDisplay)
	prevRecorded := normalizeUninstallVersion(existingPrevious)
	target := normalizeUninstallVersion(targetVersion)

	if prevDisplay != "" && !strings.EqualFold(prevDisplay, target) {
		return prevDisplay
	}
	if prevDisplay != "" && prevRecorded != "" {
		return prevRecorded
	}
	return ""
}

func normalizeUninstallVersion(raw string) string {
	s := strings.TrimSpace(raw)
	if strings.HasPrefix(s, "v") || strings.HasPrefix(s, "V") {
		s = strings.TrimSpace(s[1:])
	}
	return s
}

// writeUninstallRegistry 写入 Windows“已安装的应用”卸载条目与安装位置元数据，并在升级时记录上一版本号。
func writeUninstallRegistry(store regStore, installDir string, estimatedKB uint32) error {
	return writeUninstallRegistryForVersion(store, installDir, estimatedKB, Version)
}

func writeUninstallRegistryForVersion(store regStore, installDir string, estimatedKB uint32, targetVersion string) error {
	existingDisplay, existingPrevious := readExistingUninstallVersions(store)
	prevVer := resolvePreviousVersion(existingDisplay, existingPrevious, targetVersion)
	return writeUninstallRegistryWithPrev(store, installDir, estimatedKB, targetVersion, prevVer)
}

func writeUninstallRegistryWithPrev(store regStore, installDir string, estimatedKB uint32, targetVersion string, previousVersion string) error {
	if estimatedKB == 0 {
		estimatedKB = 1
	}
	exePath := filepath.Join(installDir, ExeName)
	uninstPath := filepath.Join(installDir, UninstallExeName)

	strValues := [][2]string{
		{"DisplayName", AppName},
		{"Publisher", Publisher},
		{"DisplayVersion", targetVersion},
		{"DisplayIcon", exePath},
		{"InstallLocation", installDir},
		{"UninstallString", fmt.Sprintf(`"%s"`, uninstPath)},
		{"QuietUninstallString", fmt.Sprintf(`"%s" /S`, uninstPath)},
	}
	if normalizedPrev := normalizeUninstallVersion(previousVersion); normalizedPrev != "" {
		strValues = append(strValues, [2]string{PreviousVersionValueName, normalizedPrev})
	}
	for _, kv := range strValues {
		if err := store.setString(regHKLM, UninstallRegKey, kv[0], kv[1]); err != nil {
			return fmt.Errorf("写入卸载注册表项 %s 失败：%w", kv[0], err)
		}
	}

	dwordValues := []struct {
		name  string
		value uint32
	}{
		{"EstimatedSize", estimatedKB},
		{"NoModify", 1},
		{"NoRepair", 1},
	}
	for _, kv := range dwordValues {
		if err := store.setDWORD(regHKLM, UninstallRegKey, kv.name, kv.value); err != nil {
			return fmt.Errorf("写入卸载注册表项 %s 失败：%w", kv.name, err)
		}
	}
	return nil
}

func deleteUninstallRegistry(store regStore) error {
	errLM := store.deleteTree(regHKLM, UninstallRegKey)
	_ = store.deleteTree(regHKCU, UninstallRegKey)
	return errLM
}
