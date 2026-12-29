// 本文件通过纯 Go COM 调用 Windows 现代 IFileOpenDialog 实现系统文件夹选择器。
package setupui

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modOle32   = windows.NewLazySystemDLL("ole32.dll")
	modShell32 = windows.NewLazySystemDLL("shell32.dll")

	procCoInitializeEx              = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize              = modOle32.NewProc("CoUninitialize")
	procCoCreateInstance            = modOle32.NewProc("CoCreateInstance")
	procCoTaskMemFree               = modOle32.NewProc("CoTaskMemFree")
	procSHCreateItemFromParsingName = modShell32.NewProc("SHCreateItemFromParsingName")
)

const (
	coinitApartmentThreaded = 0x2
	coinitDisableOLE1DDE    = 0x4
	clsctxInprocServer      = 0x1

	fosNoChangeDir      = 0x00000008
	fosPickFolders      = 0x00000020
	fosForceFileSystem  = 0x00000040
	fosPathMustExist    = 0x00000800
	sigdnFileSysPath    = 0x80058000
	hrErrorCancelled    = 0x800704C7
	hrRPCChangedMode    = 0x80010106
	hrSOK               = 0x00000000
	hrSFalse            = 0x00000001
	vtableRelease       = 2
	vtableShow          = 3
	vtableSetOptions    = 9
	vtableGetOptions    = 10
	vtableSetFolder     = 12
	vtableSetTitle      = 17
	vtableGetResult     = 20
	vtableGetDisplayNam = 5
)

var (
	clsidFileOpenDialog = windows.GUID{
		Data1: 0xDC1C5A9C,
		Data2: 0xE88A,
		Data3: 0x4DDE,
		Data4: [8]byte{0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7},
	}
	iidIFileOpenDialog = windows.GUID{
		Data1: 0xD57C7288,
		Data2: 0xD4AD,
		Data3: 0x4768,
		Data4: [8]byte{0xBE, 0x02, 0x9D, 0x96, 0x95, 0x32, 0xD9, 0x60},
	}
	iidIShellItem = windows.GUID{
		Data1: 0x43826D1E,
		Data2: 0xE718,
		Data3: 0x42EE,
		Data4: [8]byte{0xBC, 0x55, 0xA1, 0xE2, 0x61, 0xC3, 0x7B, 0xFE},
	}
)

// comObject 表示任意 COM 接口指针，首字段指向虚函数表指针数组。
type comObject struct {
	vtbl *[32]uintptr
}

// callVtbl 调用 COM 接口虚函数表中指定槽位的方法。
func (o *comObject) callVtbl(index int, args ...uintptr) uintptr {
	all := make([]uintptr, 0, len(args)+1)
	all = append(all, uintptr(unsafe.Pointer(o)))
	all = append(all, args...)
	r1, _, _ := syscall.SyscallN(o.vtbl[index], all...)
	return r1
}

// release 释放 COM 对象引用。
func (o *comObject) release() {
	if o != nil {
		o.callVtbl(vtableRelease)
	}
}

// initCOMSTA 为当前操作系统线程初始化单线程套间 COM，返回配对清理函数。
func initCOMSTA() (func(), error) {
	hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded|coinitDisableOLE1DDE)
	u := uint32(hr)
	switch u {
	case hrSOK, hrSFalse:
		return func() { procCoUninitialize.Call() }, nil
	case hrRPCChangedMode:
		// 线程已以其他套间模式初始化，不额外调用 CoUninitialize。
		return func() {}, nil
	default:
		return nil, fmt.Errorf("CoInitializeEx 失败 (0x%08X)", u)
	}
}

// createFolderPickerDialog 创建并配置好文件夹选择选项的 IFileOpenDialog 实例。
func createFolderPickerDialog(title, initialDir string) (*comObject, error) {
	var dlg *comObject
	hr, _, _ := procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidFileOpenDialog)),
		0,
		clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidIFileOpenDialog)),
		uintptr(unsafe.Pointer(&dlg)),
	)
	if int32(hr) < 0 || dlg == nil {
		return nil, fmt.Errorf("创建 IFileOpenDialog 失败 (0x%08X)", uint32(hr))
	}

	var opts uint32
	if int32(dlg.callVtbl(vtableGetOptions, uintptr(unsafe.Pointer(&opts)))) >= 0 {
		opts |= fosPickFolders | fosForceFileSystem | fosPathMustExist | fosNoChangeDir
		dlg.callVtbl(vtableSetOptions, uintptr(opts))
	}

	if title != "" {
		if titlePtr, err := windows.UTF16PtrFromString(title); err == nil {
			dlg.callVtbl(vtableSetTitle, uintptr(unsafe.Pointer(titlePtr)))
		}
	}

	if startDir := nearestExistingDir(initialDir); startDir != "" {
		if dirPtr, err := windows.UTF16PtrFromString(startDir); err == nil {
			var item *comObject
			hrItem, _, _ := procSHCreateItemFromParsingName.Call(
				uintptr(unsafe.Pointer(dirPtr)),
				0,
				uintptr(unsafe.Pointer(&iidIShellItem)),
				uintptr(unsafe.Pointer(&item)),
			)
			if int32(hrItem) >= 0 && item != nil {
				dlg.callVtbl(vtableSetFolder, uintptr(unsafe.Pointer(item)))
				item.release()
			}
		}
	}

	return dlg, nil
}

// pickFolder 打开现代文件夹选择对话框并返回用户选中的本地文件系统路径。
func pickFolder(hwndOwner uintptr, initialDir string) (string, bool, error) {
	cleanup, err := initCOMSTA()
	if err != nil {
		return "", false, err
	}
	defer cleanup()

	dlg, err := createFolderPickerDialog("选择安装位置", initialDir)
	if err != nil {
		return "", false, err
	}
	defer dlg.release()

	hrShow := uint32(dlg.callVtbl(vtableShow, hwndOwner))
	if hrShow == hrErrorCancelled {
		return "", false, nil
	}
	if int32(hrShow) < 0 {
		return "", false, fmt.Errorf("打开文件夹选择器失败 (0x%08X)", hrShow)
	}

	var resultItem *comObject
	hrRes := uint32(dlg.callVtbl(vtableGetResult, uintptr(unsafe.Pointer(&resultItem))))
	if int32(hrRes) < 0 || resultItem == nil {
		return "", false, fmt.Errorf("读取所选文件夹失败 (0x%08X)", hrRes)
	}
	defer resultItem.release()

	var pszPath *uint16
	hrName := uint32(resultItem.callVtbl(
		vtableGetDisplayNam,
		sigdnFileSysPath,
		uintptr(unsafe.Pointer(&pszPath)),
	))
	if int32(hrName) < 0 || pszPath == nil {
		return "", false, fmt.Errorf("获取文件夹路径失败 (0x%08X)", hrName)
	}
	defer procCoTaskMemFree.Call(uintptr(unsafe.Pointer(pszPath)))

	return windows.UTF16PtrToString(pszPath), true, nil
}

// nearestExistingDir 沿目录树向上查找最近存在的本地目录，作为文件夹选择器的初始定位。
func nearestExistingDir(path string) string {
	cur := filepath.Clean(path)
	if cur == "" || cur == "." {
		return ""
	}
	for {
		if info, err := os.Stat(cur); err == nil && info.IsDir() {
			return cur
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return ""
		}
		cur = parent
	}
}
