//go:build windows

// 本文件通过 Windows COM 接口 IShellLinkW 与 IPersistFile 创建开始菜单及桌面 .lnk 快捷方式。
package setup

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	coInitApartmentThreaded = 0x2
	clsCtxInprocServer      = 0x1
	hresultSOk              = 0x00000000
	hresultSFalse           = 0x00000001
	rpcEChangedMode         = 0x80010106
	shortcutFileName        = AppName + ".lnk"
)

var (
	modOle32             = windows.NewLazySystemDLL("ole32.dll")
	procCoInitializeEx   = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize   = modOle32.NewProc("CoUninitialize")
	procCoCreateInstance = modOle32.NewProc("CoCreateInstance")

	clsidShellLink = windows.GUID{
		Data1: 0x00021401,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
	iidIShellLinkW = windows.GUID{
		Data1: 0x000214F9,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
	iidIPersistFile = windows.GUID{
		Data1: 0x0000010B,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
)

type comObject struct {
	vtable *uintptr
}

func (o *comObject) method(index uintptr) uintptr {
	return *(*uintptr)(unsafe.Add(unsafe.Pointer(o.vtable), index*unsafe.Sizeof(uintptr(0))))
}

// CreateShortcut 在独立 STA 线程上调用 COM IShellLinkW/IPersistFile 写入标准 Windows 快捷方式。
func CreateShortcut(lnkPath, targetPath, workingDir, description, iconPath string) error {
	if strings.TrimSpace(lnkPath) == "" || strings.TrimSpace(targetPath) == "" {
		return fmt.Errorf("快捷方式路径与目标路径不能为空。")
	}
	if err := os.MkdirAll(filepath.Dir(lnkPath), 0o755); err != nil {
		return fmt.Errorf("无法创建快捷方式目录：%w", err)
	}

	errCh := make(chan error, 1)
	go func() {
		// 使用独占锁定的 OS 线程初始化 STA COM，避免与调用方已有线程套间冲突。
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		errCh <- createShortcutOnLockedThread(lnkPath, targetPath, workingDir, description, iconPath)
	}()
	return <-errCh
}

func createShortcutOnLockedThread(lnkPath, targetPath, workingDir, description, iconPath string) error {
	hr, _, _ := procCoInitializeEx.Call(0, coInitApartmentThreaded)
	hr32 := uint32(hr)
	if hr32 == hresultSOk || hr32 == hresultSFalse {
		defer procCoUninitialize.Call()
	} else if hr32 != rpcEChangedMode {
		return fmt.Errorf("COM 初始化失败（0x%08X）", hr32)
	}

	var shellLink *comObject
	hr, _, _ = procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidShellLink)),
		0,
		clsCtxInprocServer,
		uintptr(unsafe.Pointer(&iidIShellLinkW)),
		uintptr(unsafe.Pointer(&shellLink)),
	)
	if int32(hr) < 0 || shellLink == nil {
		return fmt.Errorf("创建 IShellLinkW 失败（0x%08X）", uint32(hr))
	}
	defer syscall.SyscallN(shellLink.method(2), uintptr(unsafe.Pointer(shellLink)))

	// IShellLinkW::SetPath (vtable[20])
	targetPtr, err := windows.UTF16PtrFromString(targetPath)
	if err != nil {
		return err
	}
	hr, _, _ = syscall.SyscallN(shellLink.method(20), uintptr(unsafe.Pointer(shellLink)), uintptr(unsafe.Pointer(targetPtr)))
	if int32(hr) < 0 {
		return fmt.Errorf("设置快捷方式目标失败（0x%08X）", uint32(hr))
	}

	if workingDir != "" {
		// IShellLinkW::SetWorkingDirectory (vtable[9])
		wdPtr, err := windows.UTF16PtrFromString(workingDir)
		if err != nil {
			return err
		}
		hr, _, _ = syscall.SyscallN(shellLink.method(9), uintptr(unsafe.Pointer(shellLink)), uintptr(unsafe.Pointer(wdPtr)))
		if int32(hr) < 0 {
			return fmt.Errorf("设置快捷方式工作目录失败（0x%08X）", uint32(hr))
		}
	}

	if description != "" {
		// IShellLinkW::SetDescription (vtable[7])
		descPtr, err := windows.UTF16PtrFromString(description)
		if err != nil {
			return err
		}
		hr, _, _ = syscall.SyscallN(shellLink.method(7), uintptr(unsafe.Pointer(shellLink)), uintptr(unsafe.Pointer(descPtr)))
		if int32(hr) < 0 {
			return fmt.Errorf("设置快捷方式描述失败（0x%08X）", uint32(hr))
		}
	}

	if iconPath != "" {
		// IShellLinkW::SetIconLocation (vtable[17])
		iconPtr, err := windows.UTF16PtrFromString(iconPath)
		if err != nil {
			return err
		}
		hr, _, _ = syscall.SyscallN(shellLink.method(17), uintptr(unsafe.Pointer(shellLink)), uintptr(unsafe.Pointer(iconPtr)), 0)
		if int32(hr) < 0 {
			return fmt.Errorf("设置快捷方式图标失败（0x%08X）", uint32(hr))
		}
	}

	var persistFile *comObject
	// IUnknown::QueryInterface (vtable[0])
	hr, _, _ = syscall.SyscallN(
		shellLink.method(0),
		uintptr(unsafe.Pointer(shellLink)),
		uintptr(unsafe.Pointer(&iidIPersistFile)),
		uintptr(unsafe.Pointer(&persistFile)),
	)
	if int32(hr) < 0 || persistFile == nil {
		return fmt.Errorf("查询 IPersistFile 失败（0x%08X）", uint32(hr))
	}
	defer syscall.SyscallN(persistFile.method(2), uintptr(unsafe.Pointer(persistFile)))

	// IPersistFile::Save (vtable[6])
	lnkPtr, err := windows.UTF16PtrFromString(lnkPath)
	if err != nil {
		return err
	}
	hr, _, _ = syscall.SyscallN(persistFile.method(6), uintptr(unsafe.Pointer(persistFile)), uintptr(unsafe.Pointer(lnkPtr)), 1)
	if int32(hr) < 0 {
		return fmt.Errorf("保存快捷方式文件失败（0x%08X）", uint32(hr))
	}
	return nil
}

// readShortcutTarget 读取 .lnk 快捷方式的目标路径，供测试验证快捷方式是否有效。
func readShortcutTarget(lnkPath string) (string, error) {
	type result struct {
		target string
		err    error
	}
	ch := make(chan result, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		t, err := readShortcutTargetOnLockedThread(lnkPath)
		ch <- result{t, err}
	}()
	res := <-ch
	return res.target, res.err
}

func readShortcutTargetOnLockedThread(lnkPath string) (string, error) {
	hr, _, _ := procCoInitializeEx.Call(0, coInitApartmentThreaded)
	hr32 := uint32(hr)
	if hr32 == hresultSOk || hr32 == hresultSFalse {
		defer procCoUninitialize.Call()
	} else if hr32 != rpcEChangedMode {
		return "", fmt.Errorf("COM 初始化失败（0x%08X）", hr32)
	}

	var shellLink *comObject
	hr, _, _ = procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidShellLink)),
		0,
		clsCtxInprocServer,
		uintptr(unsafe.Pointer(&iidIShellLinkW)),
		uintptr(unsafe.Pointer(&shellLink)),
	)
	if int32(hr) < 0 || shellLink == nil {
		return "", fmt.Errorf("创建 IShellLinkW 失败（0x%08X）", uint32(hr))
	}
	defer syscall.SyscallN(shellLink.method(2), uintptr(unsafe.Pointer(shellLink)))

	var persistFile *comObject
	hr, _, _ = syscall.SyscallN(
		shellLink.method(0),
		uintptr(unsafe.Pointer(shellLink)),
		uintptr(unsafe.Pointer(&iidIPersistFile)),
		uintptr(unsafe.Pointer(&persistFile)),
	)
	if int32(hr) < 0 || persistFile == nil {
		return "", fmt.Errorf("查询 IPersistFile 失败（0x%08X）", uint32(hr))
	}
	defer syscall.SyscallN(persistFile.method(2), uintptr(unsafe.Pointer(persistFile)))

	// IPersistFile::Load (vtable[5]), STGM_READ = 0
	lnkPtr, err := windows.UTF16PtrFromString(lnkPath)
	if err != nil {
		return "", err
	}
	hr, _, _ = syscall.SyscallN(persistFile.method(5), uintptr(unsafe.Pointer(persistFile)), uintptr(unsafe.Pointer(lnkPtr)), 0)
	if int32(hr) < 0 {
		return "", fmt.Errorf("加载快捷方式失败（0x%08X）", uint32(hr))
	}

	// IShellLinkW::GetPath (vtable[3])
	buf := make([]uint16, windows.MAX_PATH)
	hr, _, _ = syscall.SyscallN(
		shellLink.method(3),
		uintptr(unsafe.Pointer(shellLink)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		0,
		0,
	)
	if int32(hr) < 0 {
		return "", fmt.Errorf("读取快捷方式目标失败（0x%08X）", uint32(hr))
	}
	return windows.UTF16ToString(buf), nil
}

func startMenuShortcutCandidates() []string {
	var paths []string
	if commonDir, err := windows.KnownFolderPath(windows.FOLDERID_CommonPrograms, 0); err == nil && commonDir != "" {
		paths = append(paths, filepath.Join(commonDir, shortcutFileName))
	} else if pd := strings.TrimSpace(os.Getenv("ProgramData")); pd != "" {
		paths = append(paths, filepath.Join(pd, "Microsoft", "Windows", "Start Menu", "Programs", shortcutFileName))
	}
	if userDir, err := windows.KnownFolderPath(windows.FOLDERID_Programs, 0); err == nil && userDir != "" {
		paths = appendUniquePath(paths, filepath.Join(userDir, shortcutFileName))
	} else if appData := strings.TrimSpace(os.Getenv("AppData")); appData != "" {
		paths = appendUniquePath(paths, filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", shortcutFileName))
	}
	return paths
}

func desktopShortcutCandidates() []string {
	var paths []string
	if pubDir, err := windows.KnownFolderPath(windows.FOLDERID_PublicDesktop, 0); err == nil && pubDir != "" {
		paths = append(paths, filepath.Join(pubDir, shortcutFileName))
	}
	if userDir, err := windows.KnownFolderPath(windows.FOLDERID_Desktop, 0); err == nil && userDir != "" {
		paths = appendUniquePath(paths, filepath.Join(userDir, shortcutFileName))
	}
	return paths
}

func appendUniquePath(list []string, item string) []string {
	for _, existing := range list {
		if samePath(existing, item) {
			return list
		}
	}
	return append(list, item)
}
