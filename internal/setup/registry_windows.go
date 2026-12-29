//go:build windows

// 本文件封装 Windows 64 位视图注册表操作，负责写入与清理“打开方式”候选列表及系统卸载信息。
package setup

import (
	"errors"
	"fmt"
	"path/filepath"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	openWithAppKeyPath = `Software\Classes\Applications\` + ExeName
	shcneAssocChanged  = 0x08000000
	shcnfIDList        = 0x0000
	regKeyWow6464      = 0x0100
)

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
	getString(root regRoot, path, name string) (string, error)
	setString(root regRoot, path, name, value string) error
	setDWORD(root regRoot, path, name string, value uint32) error
	deleteTree(root regRoot, path string) error
}

type winRegStore struct{}

func (winRegStore) rootKey(root regRoot) registry.Key {
	if root == regHKCU {
		return registry.CURRENT_USER
	}
	return registry.LOCAL_MACHINE
}

func (w winRegStore) getString(root regRoot, path, name string) (string, error) {
	k, err := registry.OpenKey(w.rootKey(root), path, registry.QUERY_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return "", err
	}
	defer k.Close()
	val, _, err := k.GetStringValue(name)
	return val, err
}

func (w winRegStore) setString(root regRoot, path, name, value string) error {
	k, _, err := registry.CreateKey(w.rootKey(root), path, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return err
	}
	defer k.Close()
	return k.SetStringValue(name, value)
}

func (w winRegStore) setDWORD(root regRoot, path, name string, value uint32) error {
	k, _, err := registry.CreateKey(w.rootKey(root), path, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return err
	}
	defer k.Close()
	return k.SetDWordValue(name, value)
}

func (w winRegStore) deleteTree(root regRoot, path string) error {
	base := w.rootKey(root)
	k, err := registry.OpenKey(base, path, registry.ENUMERATE_SUB_KEYS|registry.WOW64_64KEY)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return nil
		}
		return err
	}
	subkeys, readErr := k.ReadSubKeyNames(-1)
	_ = k.Close()
	if readErr != nil && !errors.Is(readErr, registry.ErrNotExist) {
		return readErr
	}
	for _, sub := range subkeys {
		if err := w.deleteTree(root, path+`\`+sub); err != nil {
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

// writeUninstallRegistry 写入 Windows“已安装的应用”卸载条目与安装位置元数据。
func writeUninstallRegistry(store regStore, installDir string, estimatedKB uint32) error {
	if estimatedKB == 0 {
		estimatedKB = 1
	}
	exePath := filepath.Join(installDir, ExeName)
	uninstPath := filepath.Join(installDir, UninstallExeName)

	strValues := [][2]string{
		{"DisplayName", AppName},
		{"Publisher", CompanyName},
		{"DisplayVersion", Version},
		{"DisplayIcon", exePath},
		{"InstallLocation", installDir},
		{"UninstallString", fmt.Sprintf(`"%s"`, uninstPath)},
		{"QuietUninstallString", fmt.Sprintf(`"%s" /S`, uninstPath)},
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
