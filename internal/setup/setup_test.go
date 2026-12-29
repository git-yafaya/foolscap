//go:build windows

// 本文件对 internal/setup 的命令行解析、路径策略、互斥体检测、快捷方式、注册表逻辑、安装卸载与 .syso 链接进行隔离测试。
package setup

import (
	"bytes"
	"debug/pe"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// memRegStore 在内存中模拟 Windows 注册表树，保证测试完全不改动宿主机真实注册表。
type memRegStore struct {
	keys map[string]map[string]any
}

func newMemRegStore() *memRegStore {
	return &memRegStore{keys: make(map[string]map[string]any)}
}

func (m *memRegStore) fullKey(root regRoot, path string) string {
	prefix := "HKLM"
	if root == regHKCU {
		prefix = "HKCU"
	}
	return prefix + `\` + strings.ToLower(strings.Trim(path, `\`))
}

func (m *memRegStore) keyExists(root regRoot, path string) (bool, error) {
	target := m.fullKey(root, path)
	if _, ok := m.keys[target]; ok {
		return true, nil
	}
	prefix := target + `\`
	for k := range m.keys {
		if strings.HasPrefix(k, prefix) {
			return true, nil
		}
	}
	return false, nil
}

func (m *memRegStore) getString(root regRoot, path, name string) (string, error) {
	vals, ok := m.keys[m.fullKey(root, path)]
	if !ok {
		return "", registry.ErrNotExist
	}
	v, ok := vals[strings.ToLower(name)]
	if !ok {
		return "", registry.ErrNotExist
	}
	s, ok := v.(string)
	if !ok {
		return "", registry.ErrUnexpectedType
	}
	return s, nil
}

func (m *memRegStore) getDWORD(root regRoot, path, name string) (uint32, bool) {
	vals, ok := m.keys[m.fullKey(root, path)]
	if !ok {
		return 0, false
	}
	v, ok := vals[strings.ToLower(name)]
	if !ok {
		return 0, false
	}
	d, ok := v.(uint32)
	return d, ok
}

func (m *memRegStore) setString(root regRoot, path, name, value string) error {
	fk := m.fullKey(root, path)
	if _, ok := m.keys[fk]; !ok {
		m.keys[fk] = make(map[string]any)
	}
	m.keys[fk][strings.ToLower(name)] = value
	return nil
}

func (m *memRegStore) setDWORD(root regRoot, path, name string, value uint32) error {
	fk := m.fullKey(root, path)
	if _, ok := m.keys[fk]; !ok {
		m.keys[fk] = make(map[string]any)
	}
	m.keys[fk][strings.ToLower(name)] = value
	return nil
}

func (m *memRegStore) deleteValue(root regRoot, path, name string) error {
	fk := m.fullKey(root, path)
	vals, ok := m.keys[fk]
	if !ok {
		return nil
	}
	delete(vals, strings.ToLower(name))
	if len(vals) == 0 {
		delete(m.keys, fk)
	}
	return nil
}

func (m *memRegStore) deleteTree(root regRoot, path string) error {
	target := m.fullKey(root, path)
	prefix := target + `\`
	for k := range m.keys {
		if k == target || strings.HasPrefix(k, prefix) {
			delete(m.keys, k)
		}
	}
	return nil
}

func TestParseInstallArgs(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want InstallCLIArgs
	}{
		{
			name: "空参数",
			args: nil,
			want: InstallCLIArgs{},
		},
		{
			name: "静默开关忽略大小写",
			args: []string{"/s"},
			want: InstallCLIArgs{Silent: true},
		},
		{
			name: "默认程序开关忽略大小写",
			args: []string{"/default"},
			want: InstallCLIArgs{SetDefault: true},
		},
		{
			name: "静默与默认程序组合开关",
			args: []string{"/S", "/DEFAULT", `/D=D:\My Dir\Foolscap`},
			want: InstallCLIArgs{Silent: true, SetDefault: true, InstallDir: `D:\My Dir\Foolscap`},
		},
		{
			name: "含空格路径后跟默认程序与静默开关",
			args: []string{`/d=D:\My`, "Custom", "Dir", "/default", "/s"},
			want: InstallCLIArgs{Silent: true, SetDefault: true, InstallDir: `D:\My Custom Dir`},
		},
		{
			name: "静默加带空格单参数路径",
			args: []string{"/S", `/D=D:\My Dir\Foolscap`},
			want: InstallCLIArgs{Silent: true, InstallDir: `D:\My Dir\Foolscap`},
		},
		{
			name: "NSIS 风格尾部未加引号含空格路径",
			args: []string{"/S", `/D=D:\My`, "Custom", "Dir"},
			want: InstallCLIArgs{Silent: true, InstallDir: `D:\My Custom Dir`},
		},
		{
			name: "路径在前静默开关在后",
			args: []string{`/d=D:\My`, "Dir", "/s"},
			want: InstallCLIArgs{Silent: true, InstallDir: `D:\My Dir`},
		},
		{
			name: "带引号与末尾反斜杠",
			args: []string{`/D="E:\Tools\Foolscap\"`},
			want: InstallCLIArgs{InstallDir: `E:\Tools\Foolscap`},
		},
		{
			name: "裸盘符补齐反斜杠",
			args: []string{"/D=D:"},
			want: InstallCLIArgs{InstallDir: `D:\`},
		},
		{
			name: "空目录参数",
			args: []string{"/D="},
			want: InstallCLIArgs{},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseInstallArgs(tc.args)
			if got != tc.want {
				t.Fatalf("ParseInstallArgs(%v) = %+v, want %+v", tc.args, got, tc.want)
			}
		})
	}
}

func TestParseUninstallArgs(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want UninstallCLIArgs
	}{
		{
			name: "静默与清理用户数据",
			args: []string{"/s", "/purge"},
			want: UninstallCLIArgs{Silent: true, PurgeUserData: true},
		},
		{
			name: "临时副本标记携带含空格路径",
			args: []string{`--run-from-temp=D:\My Apps\Foolscap\`, "/PURGE"},
			want: UninstallCLIArgs{
				RunFromTemp:    true,
				OrigInstallDir: `D:\My Apps\Foolscap`,
				PurgeUserData:  true,
			},
		},
		{
			name: "临时副本空原目录仍置位防止死循环",
			args: []string{"--run-from-temp="},
			want: UninstallCLIArgs{RunFromTemp: true},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseUninstallArgs(tc.args)
			if got != tc.want {
				t.Fatalf("ParseUninstallArgs(%v) = %+v, want %+v", tc.args, got, tc.want)
			}
		})
	}
}

func TestNormalizeSelectedFolder(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"   ", ""},
		{`D:\`, `D:\Foolscap`},
		{"D:", `D:\Foolscap`},
		{`D:\Apps`, `D:\Apps\Foolscap`},
		{`D:\Apps\`, `D:\Apps\Foolscap`},
		{`D:\Foolscap`, `D:\Foolscap`},
		{`D:\foolscap\`, `D:\foolscap`},
		{`D:\Apps\FOOLSCAP`, `D:\Apps\FOOLSCAP`},
		{`D:\MyFoolscap`, `D:\MyFoolscap\Foolscap`},
		{`C:\Program Files`, `C:\Program Files\Foolscap`},
		{`C:\Program Files\Foolscap`, `C:\Program Files\Foolscap`},
	}

	for _, tc := range cases {
		if got := NormalizeSelectedFolder(tc.in); got != tc.want {
			t.Errorf("NormalizeSelectedFolder(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestDefaultInstallDirPriority(t *testing.T) {
	t.Run("命令行 /D= 优先级最高", func(t *testing.T) {
		deps := pathProbeDeps{
			readInstalledDir: func() string { return `E:\Old\Foolscap` },
			systemDriveRoot:  func() string { return `C:\` },
			getDriveType:     func(string) uint32 { return windows.DRIVE_FIXED },
			getVolumeFlags:   func(string) (uint32, bool) { return 0, true },
			getFreeBytes:     func(string) (uint64, bool) { return 100 << 20, true },
			programFilesDir:  func() string { return `C:\Program Files` },
		}
		got := defaultInstallDirWith(`F:\Custom\Foolscap\`, deps)
		if got != `F:\Custom\Foolscap` {
			t.Fatalf("got %q, want %q", got, `F:\Custom\Foolscap`)
		}
	})

	t.Run("命令行 /D= 指向共享目录或盘符根目录时自动追加 Foolscap 子目录", func(t *testing.T) {
		deps := pathProbeDeps{
			readInstalledDir: func() string { return `E:\Old\Foolscap` },
			systemDriveRoot:  func() string { return `C:\` },
			getDriveType:     func(string) uint32 { return windows.DRIVE_FIXED },
			getVolumeFlags:   func(string) (uint32, bool) { return 0, true },
			getFreeBytes:     func(string) (uint64, bool) { return 100 << 20, true },
			programFilesDir:  func() string { return `C:\Program Files` },
		}
		if got := defaultInstallDirWith(`D:\Tools`, deps); got != `D:\Tools\Foolscap` {
			t.Fatalf("/D=D:\\Tools = %q, want D:\\Tools\\Foolscap", got)
		}
		if got := defaultInstallDirWith(`D:\`, deps); got != `D:\Foolscap` {
			t.Fatalf("/D=D:\\ = %q, want D:\\Foolscap", got)
		}
		if got := defaultInstallDirWith(`D:`, deps); got != `D:\Foolscap` {
			t.Fatalf("/D=D: = %q, want D:\\Foolscap", got)
		}
	})

	t.Run("命令行 /D= 匹配已登记的自定义安装目录时原地升级不追加子目录", func(t *testing.T) {
		deps := pathProbeDeps{
			readInstalledDir: func() string { return `D:\MyCustomEditor` },
			systemDriveRoot:  func() string { return `C:\` },
			getDriveType:     func(string) uint32 { return windows.DRIVE_FIXED },
			getVolumeFlags:   func(string) (uint32, bool) { return 0, true },
			getFreeBytes:     func(string) (uint64, bool) { return 100 << 20, true },
			programFilesDir:  func() string { return `C:\Program Files` },
		}
		if got := defaultInstallDirWith(`d:\mycustomeditor\`, deps); got != `D:\MyCustomEditor` {
			t.Fatalf("匹配既有自定义目录应原地升级，got %q, want D:\\MyCustomEditor", got)
		}
		if got := defaultInstallDirWith("", deps); got != `D:\MyCustomEditor` {
			t.Fatalf("未传 /D= 时应原地升级，got %q, want D:\\MyCustomEditor", got)
		}
	})

	t.Run("isVolumeRoot 与 PerformInstall 拦截磁盘根及 UNC 共享根", func(t *testing.T) {
		for _, root := range []string{
			`D:\`,
			`C:\`,
			`D:`,
			`\\?\D:\`,
			`\\.\D:\`,
			`\\server\share`,
			`\\server\share\`,
			`\\?\UNC\server\share`,
			`\\?\unc\server\share\`,
		} {
			if !isVolumeRoot(root) {
				t.Errorf("isVolumeRoot(%q) = false, want true", root)
			}
		}
		for _, nonRoot := range []string{
			`D:\Foolscap`,
			`D:\Tools\Foolscap`,
			`\\?\D:\Foolscap`,
			`\\server\share\Foolscap`,
			`\\?\UNC\server\share\Foolscap`,
		} {
			if isVolumeRoot(nonRoot) {
				t.Errorf("isVolumeRoot(%q) = true, want false", nonRoot)
			}
		}

		hardenCalled := false
		ensureCalled := false
		err := performInstallWith(
			InstallOptions{InstallDir: `D:\`},
			[]byte("app"),
			[]byte("uninst"),
			nil,
			installDeps{
				isAppRunning: func() bool { return false },
				ensureWebView2: func(func(string)) error {
					ensureCalled = true
					return nil
				},
				reg: newMemRegStore(),
				hardenPermissions: func(string, ...string) error {
					hardenCalled = true
					return nil
				},
			},
		)
		if err == nil {
			t.Fatal("PerformInstall 安装到 D:\\ 根目录应立即报错")
		}
		if ensureCalled || hardenCalled {
			t.Fatalf("根目录被拦截前不应执行后续步骤：ensureCalled=%v hardenCalled=%v", ensureCalled, hardenCalled)
		}
		if err := HardenInstallPermissions(`D:\`); err == nil {
			t.Fatal("HardenInstallPermissions 应拒绝修改 D:\\ 根目录权限")
		}
		if err := MaterializeExistingNonAppACLs(`\\server\share`); err == nil {
			t.Fatal("MaterializeExistingNonAppACLs 应拒绝操作 UNC 共享根目录")
		}
	})

	t.Run("/D= 指向已有共享目录时仅在 Foolscap 子目录内写入与加固，原目录权限不受影响", func(t *testing.T) {
		sharedDir := filepath.Join(t.TempDir(), "Tools")
		if err := os.MkdirAll(sharedDir, 0o755); err != nil {
			t.Fatal(err)
		}
		startMenuLnk := filepath.Join(t.TempDir(), AppName+".lnk")

		resolved := defaultInstallDirWith(sharedDir, pathProbeDeps{
			readInstalledDir: func() string { return "" },
		})
		wantDir := filepath.Join(sharedDir, CompanyName)
		if resolved != wantDir {
			t.Fatalf("resolved = %q, want %q", resolved, wantDir)
		}

		var hardenedDir string
		err := performInstallWith(
			InstallOptions{InstallDir: resolved},
			[]byte("app"),
			[]byte("uninst"),
			nil,
			installDeps{
				isAppRunning:   func() bool { return false },
				ensureWebView2: func(func(string)) error { return nil },
				reg:            newMemRegStore(),
				notifyShell:    func() {},
				createShortcut: CreateShortcut,
				startMenuPaths: func() []string { return []string{startMenuLnk} },
				desktopPaths:   func() []string { return nil },
				hardenPermissions: func(dir string, _ ...string) error {
					hardenedDir = dir
					return nil
				},
			},
		)
		if err != nil {
			t.Fatalf("performInstallWith 失败：%v", err)
		}
		if hardenedDir != wantDir {
			t.Fatalf("加固目录 = %q, want %q（不应触碰父级共享目录 %q）", hardenedDir, wantDir, sharedDir)
		}
		if _, err := os.Stat(filepath.Join(sharedDir, ExeName)); !os.IsNotExist(err) {
			t.Fatalf("不应直接将主程序写入共享父目录 %q", sharedDir)
		}
		if _, err := os.Stat(filepath.Join(wantDir, ExeName)); err != nil {
			t.Fatalf("主程序未写入目标子目录 %q：%v", wantDir, err)
		}
	})

	t.Run("复用已有注册表安装位置", func(t *testing.T) {
		deps := pathProbeDeps{
			readInstalledDir: func() string { return `E:\Existing\Foolscap\` },
			systemDriveRoot:  func() string { return `C:\` },
			getDriveType:     func(string) uint32 { return windows.DRIVE_FIXED },
			getVolumeFlags:   func(string) (uint32, bool) { return 0, true },
			getFreeBytes:     func(string) (uint64, bool) { return 100 << 20, true },
			programFilesDir:  func() string { return `C:\Program Files` },
		}
		got := defaultInstallDirWith("", deps)
		if got != `E:\Existing\Foolscap` {
			t.Fatalf("got %q, want %q", got, `E:\Existing\Foolscap`)
		}
	})

	t.Run("跳过系统盘与不合格磁盘并选择首个可用非系统固定盘", func(t *testing.T) {
		deps := pathProbeDeps{
			readInstalledDir: func() string { return "" },
			systemDriveRoot:  func() string { return `C:\Windows` },
			getDriveType: func(root string) uint32 {
				switch root {
				case `C:\`, `D:\`, `E:\`, `F:\`, `G:\`:
					return windows.DRIVE_FIXED
				case `H:\`:
					return windows.DRIVE_REMOVABLE
				default:
					return windows.DRIVE_NO_ROOT_DIR
				}
			},
			getVolumeFlags: func(root string) (uint32, bool) {
				switch root {
				case `D:\`:
					// 只读卷应被跳过。
					return windows.FILE_READ_ONLY_VOLUME, true
				case `E:\`:
					// 未挂载/无法获取卷信息应被跳过。
					return 0, false
				case `F:\`, `G:\`:
					return 0, true
				default:
					return 0, false
				}
			},
			getFreeBytes: func(root string) (uint64, bool) {
				switch root {
				case `F:\`:
					// 空间不足 30 MB 应被跳过。
					return minInstallFreeBytes - 1, true
				case `G:\`:
					return minInstallFreeBytes, true
				default:
					return 0, false
				}
			},
			programFilesDir: func() string { return `C:\Program Files` },
		}
		got := defaultInstallDirWith("", deps)
		if got != `G:\Foolscap` {
			t.Fatalf("got %q, want %q", got, `G:\Foolscap`)
		}
	})

	t.Run("单盘环境回退到 Program Files\\Foolscap", func(t *testing.T) {
		deps := pathProbeDeps{
			readInstalledDir: func() string { return "" },
			systemDriveRoot:  func() string { return `C:\Windows` },
			getDriveType: func(root string) uint32 {
				if root == `C:\` {
					return windows.DRIVE_FIXED
				}
				return windows.DRIVE_NO_ROOT_DIR
			},
			getVolumeFlags:  func(string) (uint32, bool) { return 0, true },
			getFreeBytes:    func(string) (uint64, bool) { return 10 << 30, true },
			programFilesDir: func() string { return `C:\Program Files` },
		}
		got := defaultInstallDirWith("", deps)
		if got != `C:\Program Files\Foolscap` {
			t.Fatalf("got %q, want %q", got, `C:\Program Files\Foolscap`)
		}
	})

	t.Run("真实宿主机只读探测返回纯 ASCII 路径", func(t *testing.T) {
		got := DefaultInstallDir("")
		if !filepath.IsAbs(got) || !strings.EqualFold(filepath.Base(got), CompanyName) {
			t.Fatalf("DefaultInstallDir(\"\") = %q, 预期为以 %s 结尾的绝对路径", got, CompanyName)
		}
		for _, r := range got {
			if r > 127 {
				t.Fatalf("默认安装路径包含非 ASCII 字符：%q", got)
			}
		}
	})
}

func TestMutexRunningDetection(t *testing.T) {
	testMutexName := fmt.Sprintf("foolscap-unit-test-mutex-%d-%d", os.Getpid(), time.Now().UnixNano())
	if isMutexHeld(testMutexName) {
		t.Fatalf("互斥体尚未创建时不应判定为运行中")
	}

	namePtr, err := windows.UTF16PtrFromString(testMutexName)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateMutex(nil, false, namePtr)
	if err != nil {
		t.Fatalf("CreateMutex 失败：%v", err)
	}

	// 连续检测两次，确保 isMutexHeld 每次都立即关闭自己打开的句柄。
	if !isMutexHeld(testMutexName) || !isMutexHeld(testMutexName) {
		_ = windows.CloseHandle(handle)
		t.Fatalf("互斥体存在时应判定为运行中")
	}

	if err := windows.CloseHandle(handle); err != nil {
		t.Fatalf("CloseHandle 失败：%v", err)
	}
	if isMutexHeld(testMutexName) {
		t.Fatalf("原互斥体句柄释放后仍被判定为运行中，说明检测逻辑泄漏了句柄")
	}

	// 验证 isAnyMutexHeld 在任一互斥体存在时返回 true，全部释放后返回 false（模拟无 SingleInstanceMutex 的单标签/副窗口）。
	secondaryName := fmt.Sprintf("foolscap-unit-test-running-%d-%d", os.Getpid(), time.Now().UnixNano())
	if isAnyMutexHeld(testMutexName, secondaryName) {
		t.Fatalf("两个互斥体均不存在时不应判定为运行中")
	}
	secPtr, err := windows.UTF16PtrFromString(secondaryName)
	if err != nil {
		t.Fatal(err)
	}
	secHandle, err := windows.CreateMutex(nil, false, secPtr)
	if err != nil {
		t.Fatalf("CreateMutex(secondary) 失败：%v", err)
	}
	if !isAnyMutexHeld(testMutexName, secondaryName) {
		_ = windows.CloseHandle(secHandle)
		t.Fatalf("仅副窗口互斥体存在时应判定为运行中")
	}
	_ = windows.CloseHandle(secHandle)
	if isAnyMutexHeld(testMutexName, secondaryName) {
		t.Fatalf("全部互斥体释放后仍判定为运行中")
	}
}

func TestWebView2Detection(t *testing.T) {
	store := newMemRegStore()
	if isWebView2InstalledWith(store) {
		t.Fatalf("空注册表不应检测到 WebView2")
	}

	_ = store.setString(regHKLM, webview2HKLMWow64Path, "pv", "0.0.0.0")
	if isWebView2InstalledWith(store) {
		t.Fatalf("版本号为 0.0.0.0 时不应视为已安装")
	}

	_ = store.setString(regHKCU, webview2HKCUPath, "pv", "124.0.2478.80")
	if !isWebView2InstalledWith(store) {
		t.Fatalf("HKCU 存在有效 pv 时应视为已安装")
	}

	_ = store.deleteTree(regHKCU, webview2HKCUPath)
	_ = store.setString(regHKLM, webview2HKLMWow64Path, "pv", "130.0.2849.56")
	if !isWebView2InstalledWith(store) {
		t.Fatalf("HKLM WOW6432Node 存在有效 pv 时应视为已安装")
	}
}

// canonicalTestPath 展开 Windows 8.3 短路径（如 RUNNER~1）与符号链接，便于与 COM/Win32 返回的长路径比较。
func canonicalTestPath(p string) string {
	cleaned := cleanInstallDir(p)
	if cleaned == "" {
		return ""
	}
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil && resolved != "" {
		return cleanInstallDir(resolved)
	}
	return cleaned
}

func TestCreateShortcutRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	target := filepath.Join(tmp, ExeName)
	if err := os.WriteFile(target, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	lnkPath := filepath.Join(tmp, "shortcuts", AppName+".lnk")

	if err := CreateShortcut(lnkPath, target, tmp, AppDescription, target); err != nil {
		t.Fatalf("CreateShortcut 失败：%v", err)
	}

	raw, err := os.ReadFile(lnkPath)
	if err != nil {
		t.Fatalf("读取快捷方式失败：%v", err)
	}
	if len(raw) < 4 || binary.LittleEndian.Uint32(raw[:4]) != 0x0000004C {
		t.Fatalf("快捷方式缺少标准 Shell Link 文件头 0x0000004C")
	}

	gotTarget, err := readShortcutTarget(lnkPath)
	if err != nil {
		t.Fatalf("读取快捷方式目标失败：%v", err)
	}
	gotCanon := canonicalTestPath(gotTarget)
	wantCanon := canonicalTestPath(target)
	if !samePath(gotCanon, wantCanon) {
		t.Fatalf("快捷方式目标 = %q (规范化 %q), want %q (规范化 %q)", gotTarget, gotCanon, target, wantCanon)
	}
	gotInfo, err := os.Stat(gotTarget)
	if err != nil {
		t.Fatalf("读取快捷方式目标文件信息失败：%v", err)
	}
	wantInfo, err := os.Stat(target)
	if err != nil {
		t.Fatalf("读取期望目标文件信息失败：%v", err)
	}
	if !os.SameFile(gotInfo, wantInfo) {
		t.Fatalf("快捷方式目标 %q 与期望文件 %q 不指向同一实体文件", gotTarget, target)
	}
}

func TestOpenWithAndUninstallRegistry(t *testing.T) {
	if len(OpenWithExtensions) != 33 {
		t.Fatalf("OpenWithExtensions 数量 = %d, want 33", len(OpenWithExtensions))
	}
	seen := make(map[string]bool)
	for _, ext := range OpenWithExtensions {
		if !strings.HasPrefix(ext, ".") {
			t.Fatalf("扩展名 %q 必须以 '.' 开头", ext)
		}
		if seen[ext] {
			t.Fatalf("扩展名 %q 重复", ext)
		}
		seen[ext] = true
	}

	store := newMemRegStore()
	installDir := `D:\Foolscap`

	if err := registerOpenWith(store, installDir); err != nil {
		t.Fatalf("registerOpenWith 失败：%v", err)
	}
	if err := writeUninstallRegistry(store, installDir, 15360); err != nil {
		t.Fatalf("writeUninstallRegistry 失败：%v", err)
	}

	// 验证 Applications\foolscap.exe 及 33 个扩展名，并确认未触碰扩展名默认程序键。
	if got, err := store.getString(regHKLM, openWithAppKeyPath, "FriendlyAppName"); err != nil || got != AppName {
		t.Fatalf("FriendlyAppName = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, openWithAppKeyPath+`\shell\open\command`, ""); err != nil || got != `"D:\Foolscap\foolscap.exe" "%1"` {
		t.Fatalf("open command = %q, err=%v", got, err)
	}
	for _, ext := range OpenWithExtensions {
		if _, err := store.getString(regHKLM, openWithAppKeyPath+`\SupportedTypes`, ext); err != nil {
			t.Fatalf("SupportedTypes 缺少 %s：%v", ext, err)
		}
		if _, err := store.getString(regHKLM, fmt.Sprintf(`Software\Classes\%s\OpenWithList\%s`, ext, ExeName), ""); err != nil {
			t.Fatalf("OpenWithList 缺少 %s：%v", ext, err)
		}
		if _, err := store.getString(regHKLM, fmt.Sprintf(`Software\Classes\%s`, ext), ""); err == nil {
			t.Fatalf("不应修改 %s 的默认关联键", ext)
		}
	}

	// 验证卸载信息元数据与读取已有目录。
	if got := readExistingInstallLocation(store); got != installDir {
		t.Fatalf("readExistingInstallLocation = %q, want %q", got, installDir)
	}
	if got, _ := store.getString(regHKLM, UninstallRegKey, "QuietUninstallString"); got != `"D:\Foolscap\uninstall.exe" /S` {
		t.Fatalf("QuietUninstallString = %q", got)
	}
	if v, ok := store.getDWORD(regHKLM, UninstallRegKey, "NoModify"); !ok || v != 1 {
		t.Fatalf("NoModify = %d, ok=%v", v, ok)
	}
	if v, ok := store.getDWORD(regHKLM, UninstallRegKey, "NoRepair"); !ok || v != 1 {
		t.Fatalf("NoRepair = %d, ok=%v", v, ok)
	}
	if v, ok := store.getDWORD(regHKLM, UninstallRegKey, "EstimatedSize"); !ok || v != 15360 {
		t.Fatalf("EstimatedSize = %d, ok=%v", v, ok)
	}

	// 清理后内存注册表应无任何残留。
	if err := unregisterOpenWith(store); err != nil {
		t.Fatalf("unregisterOpenWith 失败：%v", err)
	}
	if err := deleteUninstallRegistry(store); err != nil {
		t.Fatalf("deleteUninstallRegistry 失败：%v", err)
	}
	if len(store.keys) != 0 {
		t.Fatalf("清理后仍有残留注册表项：%v", store.keys)
	}
}

func TestUninstallRegistryPreviousVersionTracking(t *testing.T) {
	installDir := `D:\Foolscap`

	t.Run("首次安装不写入 PreviousVersion", func(t *testing.T) {
		store := newMemRegStore()
		if err := writeUninstallRegistryForVersion(store, installDir, 12800, "0.3.0"); err != nil {
			t.Fatalf("writeUninstallRegistryForVersion 失败：%v", err)
		}
		if got, err := store.getString(regHKLM, UninstallRegKey, "DisplayVersion"); err != nil || got != "0.3.0" {
			t.Fatalf("DisplayVersion = %q, err=%v", got, err)
		}
		if _, err := store.getString(regHKLM, UninstallRegKey, PreviousVersionValueName); !isRegNotExist(err) {
			t.Fatalf("首次安装不应写入 PreviousVersion，实际 err=%v", err)
		}
	})

	t.Run("跨版本升级记录旧版，同版本修复保留原 PreviousVersion，再次升级更新为前序版本", func(t *testing.T) {
		store := newMemRegStore()
		// 模拟已安装 0.2.0（不含 PreviousVersion）。
		if err := store.setString(regHKLM, UninstallRegKey, "DisplayVersion", "0.2.0"); err != nil {
			t.Fatal(err)
		}

		// 升级 0.2.0 -> 0.3.0：记录 PreviousVersion = 0.2.0。
		if err := writeUninstallRegistryForVersion(store, installDir, 13000, "0.3.0"); err != nil {
			t.Fatalf("0.2.0 -> 0.3.0 写入失败：%v", err)
		}
		if got, err := store.getString(regHKLM, UninstallRegKey, "DisplayVersion"); err != nil || got != "0.3.0" {
			t.Fatalf("DisplayVersion = %q, err=%v, want 0.3.0", got, err)
		}
		if got, err := store.getString(regHKLM, UninstallRegKey, PreviousVersionValueName); err != nil || got != "0.2.0" {
			t.Fatalf("PreviousVersion = %q, err=%v, want 0.2.0", got, err)
		}

		// 同版本修复安装 0.3.0 -> 0.3.0：必须保留 PreviousVersion = 0.2.0。
		if err := writeUninstallRegistryForVersion(store, installDir, 13000, "0.3.0"); err != nil {
			t.Fatalf("0.3.0 同版本修复写入失败：%v", err)
		}
		if got, err := store.getString(regHKLM, UninstallRegKey, PreviousVersionValueName); err != nil || got != "0.2.0" {
			t.Fatalf("同版本修复后 PreviousVersion = %q, err=%v, want 0.2.0", got, err)
		}

		// 再次升级 0.3.0 -> 0.4.0：更新 PreviousVersion = 0.3.0。
		if err := writeUninstallRegistryForVersion(store, installDir, 13200, "0.4.0"); err != nil {
			t.Fatalf("0.3.0 -> 0.4.0 写入失败：%v", err)
		}
		if got, err := store.getString(regHKLM, UninstallRegKey, "DisplayVersion"); err != nil || got != "0.4.0" {
			t.Fatalf("DisplayVersion = %q, err=%v, want 0.4.0", got, err)
		}
		if got, err := store.getString(regHKLM, UninstallRegKey, PreviousVersionValueName); err != nil || got != "0.3.0" {
			t.Fatalf("再次升级后 PreviousVersion = %q, err=%v, want 0.3.0", got, err)
		}

		// 卸载删除整个 UninstallRegKey，包含 PreviousVersion。
		if err := deleteUninstallRegistry(store); err != nil {
			t.Fatalf("deleteUninstallRegistry 失败：%v", err)
		}
		if _, err := store.getString(regHKLM, UninstallRegKey, PreviousVersionValueName); !isRegNotExist(err) {
			t.Fatalf("卸载后不应残留 PreviousVersion，实际 err=%v", err)
		}
	})

	t.Run("PerformInstall 升级流程保留旧版 DisplayVersion 到 PreviousVersion", func(t *testing.T) {
		tmp := t.TempDir()
		dir := filepath.Join(tmp, "Foolscap")
		startMenuLnk := filepath.Join(tmp, "startmenu", AppName+".lnk")

		store := newMemRegStore()
		if err := store.setString(regHKLM, UninstallRegKey, "DisplayVersion", " v0.2.0 "); err != nil {
			t.Fatal(err)
		}
		if err := store.setString(regHKLM, UninstallRegKey, "InstallLocation", dir); err != nil {
			t.Fatal(err)
		}

		err := performInstallWith(
			InstallOptions{InstallDir: dir, DesktopShortcut: false, RegisterOpenWith: false},
			[]byte("app"),
			[]byte("uninst"),
			nil,
			installDeps{
				isAppRunning:   func() bool { return false },
				ensureWebView2: func(func(string)) error { return nil },
				reg:            store,
				notifyShell:    func() {},
				createShortcut: CreateShortcut,
				startMenuPaths: func() []string { return []string{startMenuLnk} },
				desktopPaths:   func() []string { return nil },
			},
		)
		if err != nil {
			t.Fatalf("performInstallWith 失败：%v", err)
		}
		if got, err := store.getString(regHKLM, UninstallRegKey, "DisplayVersion"); err != nil || got != Version {
			t.Fatalf("DisplayVersion = %q, err=%v, want %q", got, err, Version)
		}
		if got, err := store.getString(regHKLM, UninstallRegKey, PreviousVersionValueName); err != nil || got != "0.2.0" {
			t.Fatalf("PreviousVersion = %q, err=%v, want 0.2.0", got, err)
		}
	})
}

func TestDefaultAppExtensionsSafety(t *testing.T) {
	if len(DefaultAppExtensions) != 11 {
		t.Fatalf("DefaultAppExtensions 数量 = %d, want 11", len(DefaultAppExtensions))
	}
	seen := make(map[string]bool, len(DefaultAppExtensions))
	for _, ext := range DefaultAppExtensions {
		if !strings.HasPrefix(ext, ".") {
			t.Fatalf("扩展名 %q 必须以 '.' 开头", ext)
		}
		if seen[ext] {
			t.Fatalf("扩展名 %q 重复", ext)
		}
		seen[ext] = true
	}
	// 确保网页与可执行脚本后缀绝不被默认关联劫持。
	for _, forbidden := range []string{".html", ".bat", ".cmd", ".ps1", ".sh"} {
		if seen[forbidden] {
			t.Fatalf("DefaultAppExtensions 不应包含高风险后缀 %s", forbidden)
		}
	}
}

func TestDefaultAppRegistryLifecycleRealHKCU(t *testing.T) {
	testPrefix := fmt.Sprintf(`Software\FoolscapUnitTest_%d`, os.Getpid())
	t.Cleanup(func() {
		_ = deleteRegTree64(registry.CURRENT_USER, testPrefix)
	})
	_ = deleteRegTree64(registry.CURRENT_USER, testPrefix)

	store := newScopedWinRegStore(registry.CURRENT_USER, testPrefix)

	// 预置宿主机已有状态：.txt 有旧默认关联与既有 OpenWithProgids，.md 无键，.log 为空串，.json 有旧关联，RegisteredApplications 有其他应用。
	if err := store.setString(regHKLM, `Software\Classes\.txt`, "", "txtfile"); err != nil {
		t.Fatal(err)
	}
	if err := store.setString(regHKLM, `Software\Classes\.txt\OpenWithProgids`, "txtfilelegacy", ""); err != nil {
		t.Fatal(err)
	}
	if err := store.setString(regHKLM, `Software\Classes\.log`, "", ""); err != nil {
		t.Fatal(err)
	}
	if err := store.setString(regHKLM, `Software\Classes\.json`, "", "OldJSON"); err != nil {
		t.Fatal(err)
	}
	if err := store.setString(regHKLM, registeredAppsKeyPath, "OtherApp", `Software\OtherApp\Capabilities`); err != nil {
		t.Fatal(err)
	}

	// 1. 首次注册默认程序。
	firstDir := `D:\Foolscap`
	if err := registerDefaultApp(store, firstDir); err != nil {
		t.Fatalf("首次 registerDefaultApp 失败：%v", err)
	}

	if got, err := store.getString(regHKLM, progIDKeyPath, ""); err != nil || got != progIDDescription {
		t.Fatalf("ProgID 描述 = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, progIDKeyPath+`\DefaultIcon`, ""); err != nil || got != `D:\Foolscap\foolscap.exe,0` {
		t.Fatalf("DefaultIcon = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, progIDKeyPath+`\shell\open\command`, ""); err != nil || got != `"D:\Foolscap\foolscap.exe" "%1"` {
		t.Fatalf("open command = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, CapabilitiesRegKey, "ApplicationName"); err != nil || got != AppName {
		t.Fatalf("ApplicationName = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, CapabilitiesRegKey, "ApplicationDescription"); err != nil || got != AppDescription {
		t.Fatalf("ApplicationDescription = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, registeredAppsKeyPath, RegisteredAppKey); err != nil || got != CapabilitiesRegKey {
		t.Fatalf("RegisteredApplications\\Foolscap = %q, err=%v", got, err)
	}

	for _, ext := range DefaultAppExtensions {
		if got, err := store.getString(regHKLM, CapabilitiesRegKey+`\FileAssociations`, ext); err != nil || got != ProgID {
			t.Fatalf("FileAssociations[%s] = %q, err=%v", ext, got, err)
		}
		if got, err := store.getString(regHKLM, fmt.Sprintf(`Software\Classes\%s\OpenWithProgids`, ext), ProgID); err != nil || got != "" {
			t.Fatalf("%s OpenWithProgids[%s] = %q, err=%v", ext, ProgID, got, err)
		}
		if got, err := store.getString(regHKLM, fmt.Sprintf(`Software\Classes\%s`, ext), ""); err != nil || got != ProgID {
			t.Fatalf("%s (Default) = %q, err=%v", ext, got, err)
		}
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.txt`, defaultBackupValueName); err != nil || got != "txtfile" {
		t.Fatalf(".txt 备份 = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.md`, defaultBackupValueName); err != nil || got != "" {
		t.Fatalf(".md 空备份 = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.log`, defaultBackupValueName); err != nil || got != "" {
		t.Fatalf(".log 空备份 = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.json`, defaultBackupValueName); err != nil || got != "OldJSON" {
		t.Fatalf(".json 备份 = %q, err=%v", got, err)
	}

	// 2. 重复注册幂等性验证（更换安装目录时应更新命令路径，但不得用 Foolscap.Document 覆盖原始备份）。
	secondDir := `E:\Tools\Foolscap`
	if err := registerDefaultApp(store, secondDir); err != nil {
		t.Fatalf("二次 registerDefaultApp 失败：%v", err)
	}
	if got, err := store.getString(regHKLM, progIDKeyPath+`\shell\open\command`, ""); err != nil || got != `"E:\Tools\Foolscap\foolscap.exe" "%1"` {
		t.Fatalf("二次注册后 open command = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.txt`, defaultBackupValueName); err != nil || got != "txtfile" {
		t.Fatalf("二次注册不应覆盖 .txt 原备份，实际 = %q, err=%v", got, err)
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.md`, defaultBackupValueName); err != nil || got != "" {
		t.Fatalf("二次注册不应覆盖 .md 空备份，实际 = %q, err=%v", got, err)
	}

	// 3. 模拟其他应用在卸载前接管 .json，卸载时不得覆盖该新关联。
	if err := store.setString(regHKLM, `Software\Classes\.json`, "", "VSCode.json"); err != nil {
		t.Fatal(err)
	}

	// 4. 卸载清理与原关联恢复。
	if err := unregisterDefaultApp(store); err != nil {
		t.Fatalf("unregisterDefaultApp 失败：%v", err)
	}

	if got, err := store.getString(regHKLM, `Software\Classes\.txt`, ""); err != nil || got != "txtfile" {
		t.Fatalf("卸载后 .txt (Default) = %q, err=%v, want txtfile", got, err)
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.txt\OpenWithProgids`, "txtfilelegacy"); err != nil || got != "" {
		t.Fatalf("卸载不应删除其他程序的 OpenWithProgids 项：got=%q, err=%v", got, err)
	}
	if _, err := store.getString(regHKLM, `Software\Classes\.md`, ""); !isRegNotExist(err) {
		t.Fatalf("卸载后无原关联的 .md 应删除 (Default)，实际 err=%v", err)
	}
	if _, err := store.getString(regHKLM, `Software\Classes\.log`, ""); !isRegNotExist(err) {
		t.Fatalf("卸载后原为空串的 .log 应删除 (Default)，实际 err=%v", err)
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.json`, ""); err != nil || got != "VSCode.json" {
		t.Fatalf("其他程序接管 .json 后卸载不应回写旧值，实际 = %q, err=%v", got, err)
	}
	for _, ext := range DefaultAppExtensions {
		if _, err := store.getString(regHKLM, fmt.Sprintf(`Software\Classes\%s\OpenWithProgids`, ext), ProgID); !isRegNotExist(err) {
			t.Fatalf("卸载后 %s OpenWithProgids 仍残留 %s", ext, ProgID)
		}
		if _, err := store.getString(regHKLM, fmt.Sprintf(`Software\Classes\%s`, ext), defaultBackupValueName); !isRegNotExist(err) {
			t.Fatalf("卸载后 %s 仍残留 %s", ext, defaultBackupValueName)
		}
	}
	if _, err := store.getString(regHKLM, registeredAppsKeyPath, RegisteredAppKey); !isRegNotExist(err) {
		t.Fatalf("卸载后 RegisteredApplications 仍残留 %s", RegisteredAppKey)
	}
	if got, err := store.getString(regHKLM, registeredAppsKeyPath, "OtherApp"); err != nil || got != `Software\OtherApp\Capabilities` {
		t.Fatalf("卸载不应删除 RegisteredApplications 中其他应用项：got=%q, err=%v", got, err)
	}
	if _, err := store.getString(regHKLM, CapabilitiesRegKey, "ApplicationName"); !isRegNotExist(err) {
		t.Fatalf("卸载后 %s 仍存在", CapabilitiesRegKey)
	}
	if _, err := store.getString(regHKLM, progIDKeyPath, ""); !isRegNotExist(err) {
		t.Fatalf("卸载后 %s 仍存在", progIDKeyPath)
	}

	// 5. 重复调用卸载清理应保持幂等，不破坏已恢复的关联。
	if err := unregisterDefaultApp(store); err != nil {
		t.Fatalf("二次 unregisterDefaultApp 失败：%v", err)
	}
	if got, err := store.getString(regHKLM, `Software\Classes\.txt`, ""); err != nil || got != "txtfile" {
		t.Fatalf("二次卸载破坏了 .txt 关联：%q, err=%v", got, err)
	}

	// 6. 在隔离的 HKCU 子树下验证 UserChoice / UserChoiceLatest 冲突检测。
	if hasConflictingUserChoiceWith(store) {
		t.Fatalf("无 UserChoice 时不应判定存在冲突")
	}
	txtUC := `Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.txt\UserChoice`
	mdUC := `Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.md\UserChoice`
	mdUCLatest := `Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.md\UserChoiceLatest\ProgId`
	if err := store.setString(regHKCU, txtUC, "ProgId", ProgID); err != nil {
		t.Fatal(err)
	}
	if hasConflictingUserChoiceWith(store) {
		t.Fatalf("UserChoice 已指向 %s 时不应判定为冲突", ProgID)
	}
	if err := store.setString(regHKCU, mdUC, "ProgId", "VSCode.md"); err != nil {
		t.Fatal(err)
	}
	if !hasConflictingUserChoiceWith(store) {
		t.Fatalf(".md UserChoice 指向其他程序时应判定存在冲突")
	}
	if err := store.setString(regHKCU, mdUCLatest, "ProgId", ProgID); err != nil {
		t.Fatal(err)
	}
	if hasConflictingUserChoiceWith(store) {
		t.Fatalf(".md UserChoiceLatest 已指向 %s 时应优先以最新项为准判定无冲突", ProgID)
	}
}

func TestPerformInstallAndUninstallFlow(t *testing.T) {
	tmp := t.TempDir()
	installDir := filepath.Join(tmp, "Foolscap")
	startMenuLnk := filepath.Join(tmp, "startmenu", AppName+".lnk")
	desktopLnk := filepath.Join(tmp, "desktop", AppName+".lnk")
	fakeAppData := filepath.Join(tmp, "appdata")
	fakeTempExe := filepath.Join(tmp, "temp", "foolscap-uninst-999.exe")

	store := newMemRegStore()
	notifyCount := 0

	// 1. 运行中拦截测试。
	err := performInstallWith(
		InstallOptions{InstallDir: installDir, DesktopShortcut: true, RegisterOpenWith: true},
		[]byte("app-binary"),
		[]byte("uninst-binary"),
		nil,
		installDeps{
			isAppRunning:   func() bool { return true },
			ensureWebView2: func(func(string)) error { return nil },
			reg:            store,
			notifyShell:    func() { notifyCount++ },
			createShortcut: CreateShortcut,
			startMenuPaths: func() []string { return []string{startMenuLnk} },
			desktopPaths:   func() []string { return []string{desktopLnk} },
		},
	)
	if !errors.Is(err, ErrAppRunning) {
		t.Fatalf("运行中安装预期返回 ErrAppRunning，实际为：%v", err)
	}

	// 2. 完整安装流程。
	var lastProgress float64
	appBytes := bytes.Repeat([]byte("A"), 4096)
	uninstBytes := bytes.Repeat([]byte("U"), 2048)
	err = performInstallWith(
		InstallOptions{InstallDir: installDir, DesktopShortcut: true, RegisterOpenWith: true},
		appBytes,
		uninstBytes,
		func(p float64, _ string) {
			if p < lastProgress {
				t.Errorf("安装进度出现回退：%.2f -> %.2f", lastProgress, p)
			}
			lastProgress = p
		},
		installDeps{
			isAppRunning:   func() bool { return false },
			ensureWebView2: func(func(string)) error { return nil },
			reg:            store,
			notifyShell:    func() { notifyCount++ },
			createShortcut: CreateShortcut,
			startMenuPaths: func() []string { return []string{startMenuLnk} },
			desktopPaths:   func() []string { return []string{desktopLnk} },
		},
	)
	if err != nil {
		t.Fatalf("performInstallWith 失败：%v", err)
	}
	if lastProgress != 1.0 || notifyCount != 1 {
		t.Fatalf("lastProgress=%.2f, notifyCount=%d", lastProgress, notifyCount)
	}
	gotApp, err := os.ReadFile(filepath.Join(installDir, ExeName))
	if err != nil || !bytes.Equal(gotApp, appBytes) {
		t.Fatalf("主程序写入内容不一致：%v", err)
	}
	gotUninst, err := os.ReadFile(filepath.Join(installDir, UninstallExeName))
	if err != nil || !bytes.Equal(gotUninst, uninstBytes) {
		t.Fatalf("卸载程序写入内容不一致：%v", err)
	}
	if _, err := os.Stat(startMenuLnk); err != nil {
		t.Fatalf("未生成开始菜单快捷方式：%v", err)
	}
	if _, err := os.Stat(desktopLnk); err != nil {
		t.Fatalf("未生成桌面快捷方式：%v", err)
	}

	// 准备用户自建文件与 %AppData% 草稿及 WebView2 缓存，验证默认卸载全部保留。
	userNote := filepath.Join(installDir, "my-notes.txt")
	if err := os.WriteFile(userNote, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	draftFile := filepath.Join(fakeAppData, AppDataDirName, "drafts.json")
	wv2File := filepath.Join(fakeAppData, ExeName, "EBWebView", "cache.dat")
	if err := os.MkdirAll(filepath.Dir(draftFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(wv2File), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(draftFile, []byte(`{"docs":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(wv2File, []byte("cache"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 3. 默认卸载（PurgeUserData=false）：删除程序、快捷方式、注册表，保留用户文件与 %AppData%。
	_, err = performUninstallWith(
		UninstallOptions{InstallDir: installDir, PurgeUserData: false},
		nil,
		uninstallDeps{
			isAppRunning:         func() bool { return false },
			reg:                  store,
			notifyShell:          func() { notifyCount++ },
			shortcutPaths:        func() []string { return []string{startMenuLnk, desktopLnk} },
			resolveUser:          func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
			currentExePath:       func() (string, error) { return fakeTempExe, nil },
			scheduleDelayedClean: func(string, string) error { t.Fatalf("从临时副本卸载时不应触发延迟自删"); return nil },
		},
	)
	if err != nil {
		t.Fatalf("默认卸载失败：%v", err)
	}
	if _, err := os.Stat(filepath.Join(installDir, ExeName)); !os.IsNotExist(err) {
		t.Fatalf("foolscap.exe 未删除")
	}
	if _, err := os.Stat(filepath.Join(installDir, UninstallExeName)); !os.IsNotExist(err) {
		t.Fatalf("uninstall.exe 未删除")
	}
	if _, err := os.Stat(userNote); err != nil {
		t.Fatalf("非递归移除安装目录时误删了用户文件：%v", err)
	}
	if _, err := os.Stat(draftFile); err != nil {
		t.Fatalf("默认卸载（PurgeUserData=false）不应删除草稿：%v", err)
	}
	if _, err := os.Stat(wv2File); err != nil {
		t.Fatalf("默认卸载（PurgeUserData=false）不应删除 WebView2 缓存：%v", err)
	}
	if len(store.keys) != 0 {
		t.Fatalf("卸载后注册表仍有残留：%v", store.keys)
	}

	// 4. 移除用户自建文件后再次执行带 PurgeUserData=true 的卸载：应删除空安装目录与 %AppData% 目录。
	_ = os.Remove(userNote)
	_ = os.WriteFile(filepath.Join(installDir, ExeName), []byte("x"), 0o644)
	_ = os.WriteFile(filepath.Join(installDir, UninstallExeName), []byte("y"), 0o644)

	_, err = performUninstallWith(
		UninstallOptions{InstallDir: installDir, PurgeUserData: true},
		nil,
		uninstallDeps{
			isAppRunning:         func() bool { return false },
			reg:                  store,
			notifyShell:          func() {},
			shortcutPaths:        func() []string { return nil },
			resolveUser:          func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
			currentExePath:       func() (string, error) { return fakeTempExe, nil },
			scheduleDelayedClean: func(string, string) error { return nil },
		},
	)
	if err != nil {
		t.Fatalf("带 /PURGE 卸载失败：%v", err)
	}
	if _, err := os.Stat(installDir); !os.IsNotExist(err) {
		t.Fatalf("空安装目录应被移除")
	}
	if _, err := os.Stat(filepath.Join(fakeAppData, AppDataDirName)); !os.IsNotExist(err) {
		t.Fatalf("PurgeUserData=true 应移除 %%AppData%%\\Foolscap")
	}
	if _, err := os.Stat(filepath.Join(fakeAppData, ExeName)); !os.IsNotExist(err) {
		t.Fatalf("PurgeUserData=true 应移除 %%AppData%%\\foolscap.exe")
	}

	// 5. 静默自运行路径场景：当 currentExePath 等于 installDir\uninstall.exe 时应调度延迟清理。
	silentDir := filepath.Join(tmp, "SilentDir")
	if err := os.MkdirAll(silentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	silentUninst := filepath.Join(silentDir, UninstallExeName)
	_ = os.WriteFile(filepath.Join(silentDir, ExeName), []byte("a"), 0o644)
	_ = os.WriteFile(silentUninst, []byte("u"), 0o644)

	var scheduledFile, scheduledDir string
	chdirCalled := false
	_, err = performUninstallWith(
		UninstallOptions{InstallDir: silentDir, PurgeUserData: false},
		nil,
		uninstallDeps{
			isAppRunning:   func() bool { return false },
			reg:            store,
			notifyShell:    func() {},
			shortcutPaths:  func() []string { return nil },
			resolveUser:    func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
			currentExePath: func() (string, error) { return silentUninst, nil },
			chdirToTemp:    func() error { chdirCalled = true; return nil },
			scheduleDelayedClean: func(f, d string) error {
				scheduledFile, scheduledDir = f, d
				return nil
			},
		},
	)
	if err != nil {
		t.Fatalf("静默卸载分支失败：%v", err)
	}
	if !chdirCalled {
		t.Fatalf("静默自运行卸载路径未在延迟清理前切换工作目录到临时目录")
	}
	if !samePath(scheduledFile, silentUninst) || !samePath(scheduledDir, silentDir) {
		t.Fatalf("延迟清理参数 = (%q, %q), want (%q, %q)", scheduledFile, scheduledDir, silentUninst, silentDir)
	}

	// 6. 仅勾选 SetDefaultApp（不勾选 RegisterOpenWith）时应写入默认关联、触发 Shell 通知并在卸载时还原。
	defDir := filepath.Join(tmp, "DefaultOnly")
	defStore := newMemRegStore()
	_ = defStore.setString(regHKLM, `Software\Classes\.txt`, "", "txtfile")
	defNotify := 0
	err = performInstallWith(
		InstallOptions{InstallDir: defDir, SetDefaultApp: true},
		[]byte("app"),
		[]byte("uninst"),
		nil,
		installDeps{
			isAppRunning:   func() bool { return false },
			ensureWebView2: func(func(string)) error { return nil },
			reg:            defStore,
			notifyShell:    func() { defNotify++ },
			createShortcut: CreateShortcut,
			startMenuPaths: func() []string { return []string{filepath.Join(tmp, "def-sm", AppName+".lnk")} },
			desktopPaths:   func() []string { return nil },
		},
	)
	if err != nil {
		t.Fatalf("带 SetDefaultApp 的安装失败：%v", err)
	}
	if defNotify != 1 {
		t.Fatalf("SetDefaultApp 安装后 notifyCount = %d, want 1", defNotify)
	}
	if got, err := defStore.getString(regHKLM, `Software\Classes\.txt`, ""); err != nil || got != ProgID {
		t.Fatalf("安装后 .txt 默认关联 = %q, err=%v", got, err)
	}

	_, err = performUninstallWith(
		UninstallOptions{InstallDir: defDir},
		nil,
		uninstallDeps{
			isAppRunning:         func() bool { return false },
			reg:                  defStore,
			notifyShell:          func() { defNotify++ },
			shortcutPaths:        func() []string { return nil },
			resolveUser:          func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
			currentExePath:       func() (string, error) { return fakeTempExe, nil },
			scheduleDelayedClean: func(string, string) error { return nil },
		},
	)
	if err != nil {
		t.Fatalf("带默认关联清理的卸载失败：%v", err)
	}
	if defNotify != 2 {
		t.Fatalf("卸载后 notifyCount = %d, want 2", defNotify)
	}
	if got, err := defStore.getString(regHKLM, `Software\Classes\.txt`, ""); err != nil || got != "txtfile" {
		t.Fatalf("卸载后 .txt 应还原为 txtfile，实际 = %q, err=%v", got, err)
	}
}

type failingDeleteTreeStore struct {
	*memRegStore
	failRoot regRoot
	failPath string
	err      error
}

func (f *failingDeleteTreeStore) deleteTree(root regRoot, path string) error {
	if root == f.failRoot && strings.EqualFold(strings.Trim(path, `\`), strings.Trim(f.failPath, `\`)) {
		return f.err
	}
	return f.memRegStore.deleteTree(root, path)
}

func TestUninstallPreservesRegistryEntryOnFailureAndAllowsRetry(t *testing.T) {
	setupInstalled := func(t *testing.T) (string, string, string, *memRegStore) {
		t.Helper()
		tmp := t.TempDir()
		installDir := filepath.Join(tmp, "Foolscap")
		fakeAppData := filepath.Join(tmp, "appdata")
		fakeTempExe := filepath.Join(tmp, "temp", "foolscap-uninst-123.exe")
		store := newMemRegStore()

		err := performInstallWith(
			InstallOptions{InstallDir: installDir, RegisterOpenWith: true},
			[]byte("app-v1"),
			[]byte("uninst-v1"),
			nil,
			installDeps{
				isAppRunning:   func() bool { return false },
				ensureWebView2: func(func(string)) error { return nil },
				reg:            store,
				notifyShell:    func() {},
				createShortcut: CreateShortcut,
				startMenuPaths: func() []string { return []string{filepath.Join(tmp, "sm", AppName+".lnk")} },
				desktopPaths:   func() []string { return nil },
			},
		)
		if err != nil {
			t.Fatalf("预置安装失败：%v", err)
		}
		draftDir := filepath.Join(fakeAppData, AppDataDirName)
		wv2Dir := filepath.Join(fakeAppData, ExeName)
		if err := os.MkdirAll(draftDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(wv2Dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(draftDir, "draft.json"), []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(wv2Dir, "lock.dat"), []byte("wv2"), 0o644); err != nil {
			t.Fatal(err)
		}
		return installDir, fakeAppData, fakeTempExe, store
	}

	t.Run("模拟清理用户数据失败后保留卸载条目且重试成功", func(t *testing.T) {
		installDir, fakeAppData, fakeTempExe, store := setupInstalled(t)
		lockedTarget := filepath.Join(fakeAppData, ExeName)

		_, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: true},
			nil,
			uninstallDeps{
				isAppRunning:         func() bool { return false },
				reg:                  store,
				notifyShell:          func() {},
				shortcutPaths:        func() []string { return nil },
				resolveUser:          func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
				currentExePath:       func() (string, error) { return fakeTempExe, nil },
				scheduleDelayedClean: func(string, string) error { return nil },
				removeUninstFile:     os.Remove,
				removeAll: func(path string) error {
					if samePath(path, lockedTarget) {
						return errors.New("webview2 cache locked")
					}
					return os.RemoveAll(path)
				},
			},
		)
		if err == nil {
			t.Fatal("模拟用户数据目录被锁定时应返回错误")
		}
		if got, rErr := store.getString(regHKLM, UninstallRegKey, "InstallLocation"); rErr != nil || !samePath(got, installDir) {
			t.Fatalf("清理用户数据失败后卸载注册表条目应保持完整：got=%q err=%v", got, rErr)
		}
		if _, sErr := os.Stat(filepath.Join(installDir, UninstallExeName)); sErr != nil {
			t.Fatalf("清理用户数据失败后 uninstall.exe 应保持完整以便重试：%v", sErr)
		}

		// 释放占用后重试卸载应全部成功并清理卸载条目。
		outcome, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: true},
			nil,
			uninstallDeps{
				isAppRunning:         func() bool { return false },
				reg:                  store,
				notifyShell:          func() {},
				shortcutPaths:        func() []string { return nil },
				resolveUser:          func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
				currentExePath:       func() (string, error) { return fakeTempExe, nil },
				scheduleDelayedClean: func(string, string) error { return nil },
				removeUninstFile:     os.Remove,
				removeAll:            os.RemoveAll,
			},
		)
		if err != nil {
			t.Fatalf("重试卸载失败：%v", err)
		}
		if !outcome.UserDataPurged {
			t.Fatal("重试成功后应标记 UserDataPurged=true")
		}
		if exists, _ := store.keyExists(regHKLM, UninstallRegKey); exists {
			t.Fatal("重试卸载成功后卸载注册表条目应已移除")
		}
		if _, err := os.Stat(installDir); !os.IsNotExist(err) {
			t.Fatalf("重试卸载成功后空安装目录应已移除：%v", err)
		}
	})

	t.Run("模拟删除uninstall.exe失败后保留卸载条目且重试成功", func(t *testing.T) {
		installDir, fakeAppData, fakeTempExe, store := setupInstalled(t)

		_, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: false},
			nil,
			uninstallDeps{
				isAppRunning:         func() bool { return false },
				reg:                  store,
				notifyShell:          func() {},
				shortcutPaths:        func() []string { return nil },
				resolveUser:          func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
				currentExePath:       func() (string, error) { return fakeTempExe, nil },
				scheduleDelayedClean: func(string, string) error { return nil },
				removeUninstFile: func(string) error {
					return errors.New("uninstall.exe locked")
				},
			},
		)
		if err == nil {
			t.Fatal("模拟删除 uninstall.exe 失败时应返回错误")
		}
		if got, rErr := store.getString(regHKLM, UninstallRegKey, "UninstallString"); rErr != nil || !strings.Contains(got, UninstallExeName) {
			t.Fatalf("删除 uninstall.exe 失败后卸载注册表条目应仍存在：got=%q err=%v", got, rErr)
		}
		if _, sErr := os.Stat(filepath.Join(installDir, UninstallExeName)); sErr != nil {
			t.Fatalf("模拟失败场景下 uninstall.exe 应仍在磁盘：%v", sErr)
		}

		// 重试卸载并放行删除。
		_, err = performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: false},
			nil,
			uninstallDeps{
				isAppRunning:         func() bool { return false },
				reg:                  store,
				notifyShell:          func() {},
				shortcutPaths:        func() []string { return nil },
				resolveUser:          func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
				currentExePath:       func() (string, error) { return fakeTempExe, nil },
				scheduleDelayedClean: func(string, string) error { return nil },
				removeUninstFile:     os.Remove,
			},
		)
		if err != nil {
			t.Fatalf("重试卸载失败：%v", err)
		}
		if exists, _ := store.keyExists(regHKLM, UninstallRegKey); exists {
			t.Fatal("重试成功后卸载注册表条目应已移除")
		}
		if _, err := os.Stat(installDir); !os.IsNotExist(err) {
			t.Fatalf("重试成功后空安装目录应已移除：%v", err)
		}
	})

	t.Run("静默直跑模式清理用户数据失败时保留卸载条目且不调度延迟自删", func(t *testing.T) {
		installDir, fakeAppData, _, store := setupInstalled(t)
		uninstPath := filepath.Join(installDir, UninstallExeName)
		delayedCalled := false

		_, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: true},
			nil,
			uninstallDeps{
				isAppRunning:   func() bool { return false },
				reg:            store,
				notifyShell:    func() {},
				shortcutPaths:  func() []string { return nil },
				resolveUser:    func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
				currentExePath: func() (string, error) { return uninstPath, nil },
				chdirToTemp:    func() error { return nil },
				scheduleDelayedClean: func(string, string) error {
					delayedCalled = true
					return nil
				},
				removeAll: func(string) error { return errors.New("busy") },
			},
		)
		if err == nil {
			t.Fatal("清理用户数据失败应返回错误")
		}
		if delayedCalled {
			t.Fatal("清理用户数据失败时不应调度延迟自删")
		}
		if exists, _ := store.keyExists(regHKLM, UninstallRegKey); !exists {
			t.Fatal("静默模式清理用户数据失败后卸载注册表条目应仍存在")
		}
	})

	t.Run("uninstall.exe已删除后清理卸载注册表失败返回明确手动移除提示", func(t *testing.T) {
		installDir, fakeAppData, fakeTempExe, baseStore := setupInstalled(t)
		failStore := &failingDeleteTreeStore{
			memRegStore: baseStore,
			failRoot:    regHKLM,
			failPath:    UninstallRegKey,
			err:         errors.New("registry access denied"),
		}

		_, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: false},
			nil,
			uninstallDeps{
				isAppRunning:         func() bool { return false },
				reg:                  failStore,
				notifyShell:          func() {},
				shortcutPaths:        func() []string { return nil },
				resolveUser:          func() InitiatingUser { return InitiatingUser{SameAccount: true, SID: "S-1-5-21-test", AppDataDir: fakeAppData, Resolved: true} },
				currentExePath:       func() (string, error) { return fakeTempExe, nil },
				scheduleDelayedClean: func(string, string) error { return nil },
				removeUninstFile:     os.Remove,
			},
		)
		if err == nil {
			t.Fatal("卸载注册表删除失败应返回错误")
		}
		msg := err.Error()
		if !strings.Contains(msg, "程序文件已移除") || !strings.Contains(msg, "已安装的应用") || !strings.Contains(msg, "registry access denied") {
			t.Fatalf("错误提示未说明程序已移除与手动处理方式：%q", msg)
		}
	})
}

func TestRelocatedReinstallMigrationAndCleanup(t *testing.T) {
	tmp := t.TempDir()
	dirA := filepath.Join(tmp, "DirA", "Foolscap")
	dirB := filepath.Join(tmp, "DirB", "Foolscap")
	dirC := filepath.Join(tmp, "DirC", "Foolscap")
	smLnk := filepath.Join(tmp, "sm", AppName+".lnk")

	store := newMemRegStore()
	notifyCount := 0
	newDeps := func() installDeps {
		return installDeps{
			isAppRunning:   func() bool { return false },
			ensureWebView2: func(func(string)) error { return nil },
			reg:            store,
			notifyShell:    func() { notifyCount++ },
			createShortcut: CreateShortcut,
			startMenuPaths: func() []string { return []string{smLnk} },
			desktopPaths:   func() []string { return nil },
		}
	}

	// 1. 先安装到目录 A，并启用打开方式与默认程序关联。
	if err := performInstallWith(
		InstallOptions{InstallDir: dirA, RegisterOpenWith: true, SetDefaultApp: true},
		[]byte("app-A"),
		[]byte("uninst-A"),
		nil,
		newDeps(),
	); err != nil {
		t.Fatalf("安装到 A 失败：%v", err)
	}
	userFileInA := filepath.Join(dirA, "user-note.txt")
	if err := os.WriteFile(userFileInA, []byte("precious"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. 模拟新位置安装中途失败（目标路径 B 被普通文件占用导致建目录失败，或快捷方式创建失败）：
	// A 的程序文件与注册表必须完全不受影响。
	blockedDir := filepath.Join(tmp, "BlockedFile")
	if err := os.WriteFile(blockedDir, []byte("not-a-dir"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := performInstallWith(
		InstallOptions{InstallDir: blockedDir},
		[]byte("app-fail"),
		[]byte("uninst-fail"),
		nil,
		newDeps(),
	); err == nil {
		t.Fatal("安装到无效目录应失败")
	}

	failShortcutDeps := newDeps()
	failShortcutDeps.createShortcut = func(string, string, string, string, string) error {
		return errors.New("shortcut failed")
	}
	if err := performInstallWith(
		InstallOptions{InstallDir: dirB, RegisterOpenWith: true, SetDefaultApp: true},
		[]byte("app-B-fail"),
		[]byte("uninst-B-fail"),
		nil,
		failShortcutDeps,
	); err == nil {
		t.Fatal("快捷方式创建失败时应中止安装")
	}
	if got, err := os.ReadFile(filepath.Join(dirA, ExeName)); err != nil || string(got) != "app-A" {
		t.Fatalf("B 安装失败后 A 的主程序应完好：%q err=%v", string(got), err)
	}
	if got, err := os.ReadFile(filepath.Join(dirA, UninstallExeName)); err != nil || string(got) != "uninst-A" {
		t.Fatalf("B 安装失败后 A 的卸载程序应完好：%q err=%v", string(got), err)
	}
	wantCmdA := fmt.Sprintf(`"%s" "%%1"`, filepath.Join(dirA, ExeName))
	if got, _ := store.getString(regHKLM, progIDKeyPath+`\shell\open\command`, ""); got != wantCmdA {
		t.Fatalf("B 安装失败后 Foolscap.Document 应仍指向 A：got=%q want=%q", got, wantCmdA)
	}
	if got, _ := store.getString(regHKLM, openWithAppKeyPath+`\shell\open\command`, ""); got != wantCmdA {
		t.Fatalf("B 安装失败后 Applications\\foolscap.exe 应仍指向 A：got=%q want=%q", got, wantCmdA)
	}
	if got := readExistingInstallLocation(store); !samePath(got, dirA) {
		t.Fatalf("B 安装失败后卸载条目安装位置应仍为 A：got=%q", got)
	}

	// 3. 正式从 A 改装到 B，刻意不勾选 RegisterOpenWith 与 SetDefaultApp：
	// 旧注册项必须迁移到 B，A 的两个程序文件被清理，A 中用户文件与目录保留。
	notifyBefore := notifyCount
	if err := performInstallWith(
		InstallOptions{InstallDir: dirB, RegisterOpenWith: false, SetDefaultApp: false},
		[]byte("app-B"),
		[]byte("uninst-B"),
		nil,
		newDeps(),
	); err != nil {
		t.Fatalf("改装到 B 失败：%v", err)
	}
	if notifyCount <= notifyBefore {
		t.Fatal("迁移既有文件关联后应触发 Shell 关联刷新通知")
	}
	if _, err := os.Stat(filepath.Join(dirA, ExeName)); !os.IsNotExist(err) {
		t.Fatalf("改装到 B 后 A 中的 foolscap.exe 应已清理")
	}
	if _, err := os.Stat(filepath.Join(dirA, UninstallExeName)); !os.IsNotExist(err) {
		t.Fatalf("改装到 B 后 A 中的 uninstall.exe 应已清理")
	}
	if got, err := os.ReadFile(userFileInA); err != nil || string(got) != "precious" {
		t.Fatalf("改装到 B 不应删除 A 中的用户文件：%q err=%v", string(got), err)
	}

	wantIconB := filepath.Join(dirB, ExeName) + ",0"
	wantCmdB := fmt.Sprintf(`"%s" "%%1"`, filepath.Join(dirB, ExeName))
	if got, _ := store.getString(regHKLM, progIDKeyPath+`\DefaultIcon`, ""); got != wantIconB {
		t.Fatalf("Foolscap.Document DefaultIcon 未迁移到 B：got=%q want=%q", got, wantIconB)
	}
	if got, _ := store.getString(regHKLM, progIDKeyPath+`\shell\open\command`, ""); got != wantCmdB {
		t.Fatalf("Foolscap.Document command 未迁移到 B：got=%q want=%q", got, wantCmdB)
	}
	if got, _ := store.getString(regHKLM, openWithAppKeyPath+`\DefaultIcon`, ""); got != wantIconB {
		t.Fatalf("Applications\\foolscap.exe DefaultIcon 未迁移到 B：got=%q want=%q", got, wantIconB)
	}
	if got, _ := store.getString(regHKLM, openWithAppKeyPath+`\shell\open\command`, ""); got != wantCmdB {
		t.Fatalf("Applications\\foolscap.exe command 未迁移到 B：got=%q want=%q", got, wantCmdB)
	}
	if got := readExistingInstallLocation(store); !samePath(got, dirB) {
		t.Fatalf("卸载条目安装位置未更新为 B：got=%q", got)
	}

	// 4. 从无用户文件的 B 再次改装到 C：B 的两个程序文件与空目录 B 应一并清理。
	if err := performInstallWith(
		InstallOptions{InstallDir: dirC, RegisterOpenWith: false, SetDefaultApp: false},
		[]byte("app-C"),
		[]byte("uninst-C"),
		nil,
		newDeps(),
	); err != nil {
		t.Fatalf("改装到 C 失败：%v", err)
	}
	if _, err := os.Stat(dirB); !os.IsNotExist(err) {
		t.Fatalf("改装到 C 后空的旧目录 B 应被非递归移除")
	}
	wantCmdC := fmt.Sprintf(`"%s" "%%1"`, filepath.Join(dirC, ExeName))
	if got, _ := store.getString(regHKLM, progIDKeyPath+`\shell\open\command`, ""); got != wantCmdC {
		t.Fatalf("改装到 C 后 Foolscap.Document command = %q, want %q", got, wantCmdC)
	}

	// 5. 全新注册表下未勾选任何关联选项时，不应凭空创建 Foolscap.Document 或 Applications\foolscap.exe。
	freshStore := newMemRegStore()
	freshNotify := 0
	if err := performInstallWith(
		InstallOptions{InstallDir: filepath.Join(tmp, "Fresh"), RegisterOpenWith: false, SetDefaultApp: false},
		[]byte("app-F"),
		[]byte("uninst-F"),
		nil,
		installDeps{
			isAppRunning:   func() bool { return false },
			ensureWebView2: func(func(string)) error { return nil },
			reg:            freshStore,
			notifyShell:    func() { freshNotify++ },
			createShortcut: CreateShortcut,
			startMenuPaths: func() []string { return []string{filepath.Join(tmp, "sm-fresh", AppName+".lnk")} },
			desktopPaths:   func() []string { return nil },
		},
	); err != nil {
		t.Fatalf("全新无关联安装失败：%v", err)
	}
	if freshNotify != 0 {
		t.Fatalf("全新无关联安装不应触发 Shell 通知：notify=%d", freshNotify)
	}
	if exists, _ := freshStore.keyExists(regHKLM, progIDKeyPath); exists {
		t.Fatal("全新未勾选默认程序时不应创建 Foolscap.Document")
	}
	if exists, _ := freshStore.keyExists(regHKLM, openWithAppKeyPath); exists {
		t.Fatal("全新未勾选打开方式时不应创建 Applications\\foolscap.exe")
	}
}

func TestPerformInstallHardensPermissionsAndPreservesExistingUserFiles(t *testing.T) {
	t.Run("全新目录仅加固权限不调用既有文件权限固化", func(t *testing.T) {
		tmp := t.TempDir()
		installDir := filepath.Join(tmp, "FreshFoolscap")
		store := newMemRegStore()

		materializeCalled := false
		var hardenedDir string
		var hardenedBins []string
		err := performInstallWith(
			InstallOptions{InstallDir: installDir},
			[]byte("app"),
			[]byte("uninst"),
			nil,
			installDeps{
				isAppRunning:   func() bool { return false },
				ensureWebView2: func(func(string)) error { return nil },
				reg:            store,
				notifyShell:    func() {},
				createShortcut: CreateShortcut,
				startMenuPaths: func() []string { return []string{filepath.Join(tmp, "sm", AppName+".lnk")} },
				desktopPaths:   func() []string { return nil },
				materializeACLs: func(string) error {
					materializeCalled = true
					return nil
				},
				hardenPermissions: func(dir string, binaryPaths ...string) error {
					hardenedDir = dir
					hardenedBins = append([]string{}, binaryPaths...)
					return nil
				},
			},
		)
		if err != nil {
			t.Fatalf("全新安装失败：%v", err)
		}
		if materializeCalled {
			t.Fatal("目录在安装前不存在时不应调用 materializeACLs")
		}
		if !samePath(hardenedDir, installDir) || len(hardenedBins) != 2 ||
			!samePath(hardenedBins[0], filepath.Join(installDir, ExeName)) ||
			!samePath(hardenedBins[1], filepath.Join(installDir, UninstallExeName)) {
			t.Fatalf("hardenPermissions 参数异常：dir=%q bins=%v", hardenedDir, hardenedBins)
		}
	})

	t.Run("已存在目录真实执行权限固化与受保护DACL加固并安全清理", func(t *testing.T) {
		tmp := t.TempDir()
		installDir := filepath.Join(tmp, "ExistingFoolscap")
		if err := os.MkdirAll(installDir, 0o755); err != nil {
			t.Fatal(err)
		}
		userNote := filepath.Join(installDir, "my-doc.txt")
		if err := os.WriteFile(userNote, []byte("original"), 0o644); err != nil {
			t.Fatal(err)
		}
		exePath := filepath.Join(installDir, ExeName)
		uninstPath := filepath.Join(installDir, UninstallExeName)
		// 确保非提权测试进程退出前解除受保护 DACL，避免 t.TempDir() 清理失败。
		t.Cleanup(func() {
			resetUnprotectedDACLForTest(userNote, exePath, uninstPath, installDir)
		})

		var callOrder []string
		err := performInstallWith(
			InstallOptions{InstallDir: installDir},
			[]byte("app-bytes"),
			[]byte("uninst-bytes"),
			nil,
			installDeps{
				isAppRunning:   func() bool { return false },
				ensureWebView2: func(func(string)) error { return nil },
				reg:            newMemRegStore(),
				notifyShell:    func() {},
				createShortcut: CreateShortcut,
				startMenuPaths: func() []string { return []string{filepath.Join(tmp, "sm", AppName+".lnk")} },
				desktopPaths:   func() []string { return nil },
				materializeACLs: func(dir string) error {
					callOrder = append(callOrder, "materialize")
					return MaterializeExistingNonAppACLs(dir)
				},
				hardenPermissions: func(dir string, binaryPaths ...string) error {
					callOrder = append(callOrder, "harden")
					return HardenInstallPermissions(dir, binaryPaths...)
				},
			},
		)
		if err != nil {
			t.Fatalf("已存在目录安装失败：%v", err)
		}
		if len(callOrder) != 2 || callOrder[0] != "materialize" || callOrder[1] != "harden" {
			t.Fatalf("权限调用顺序不符合预期：%v", callOrder)
		}

		// 验证目录与两个程序文件均已启用受保护 DACL 且 Users 仅拥有读取执行权限。
		assertHardenedACEs(t, installDir, windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE)
		assertHardenedACEs(t, exePath, 0)
		assertHardenedACEs(t, uninstPath, 0)

		// 验证安装前目录中用户自建文件已固化独立权限且仍可正常读写。
		noteControl, _ := inspectObjectDACL(t, userNote)
		if (noteControl & windows.SE_DACL_PROTECTED) == 0 {
			t.Fatalf("已有用户文件未固化为受保护 DACL（control=0x%04X）", noteControl)
		}
		if err := os.WriteFile(userNote, []byte("updated-by-user"), 0o644); err != nil {
			t.Fatalf("加固安装目录后已有用户文件丧失写入权限：%v", err)
		}
	})
}

func TestUninstallCrossAccountUserDataPurge(t *testing.T) {
	t.Run("跨账号已解析发起用户时仅清理原用户数据绝不碰管理员数据", func(t *testing.T) {
		tmp := t.TempDir()
		installDir := filepath.Join(tmp, "Foolscap")
		adminAppData := filepath.Join(tmp, "AdminAppData")
		stdAppData := filepath.Join(tmp, "StdAppData")
		fakeTempExe := filepath.Join(tmp, "temp", "foolscap-uninst-77.exe")
		store := newMemRegStore()

		if err := os.MkdirAll(installDir, 0o755); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(installDir, ExeName), []byte("a"), 0o644)
		_ = os.WriteFile(filepath.Join(installDir, UninstallExeName), []byte("u"), 0o644)
		_ = writeUninstallRegistry(store, installDir, 1024)

		adminDraft := filepath.Join(adminAppData, AppDataDirName, "admin-draft.json")
		stdDraft := filepath.Join(stdAppData, AppDataDirName, "std-draft.json")
		stdWV2 := filepath.Join(stdAppData, ExeName, "cache.dat")
		for _, p := range []string{adminDraft, stdDraft, stdWV2} {
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte("data"), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		outcome, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: true},
			nil,
			uninstallDeps{
				isAppRunning:   func() bool { return false },
				reg:            store,
				notifyShell:    func() {},
				shortcutPaths:  func() []string { return nil },
				resolveUser:    func() InitiatingUser { return InitiatingUser{SameAccount: false, SID: "S-1-5-21-std", AppDataDir: stdAppData, Resolved: true} },
				currentExePath: func() (string, error) { return fakeTempExe, nil },
				removeUninstFile: os.Remove,
				removeAll:      os.RemoveAll,
			},
		)
		if err != nil {
			t.Fatalf("跨账号已解析卸载失败：%v", err)
		}
		if !outcome.UserDataPurged || outcome.UserDataSkippedNote != "" {
			t.Fatalf("跨账号已解析卸载结果异常：%+v", outcome)
		}
		if _, err := os.Stat(adminDraft); err != nil {
			t.Fatalf("跨账号卸载误删了管理员数据：%v", err)
		}
		if _, err := os.Stat(filepath.Join(stdAppData, AppDataDirName)); !os.IsNotExist(err) {
			t.Fatal("跨账号卸载未清理发起用户的 Foolscap 数据目录")
		}
		if _, err := os.Stat(filepath.Join(stdAppData, ExeName)); !os.IsNotExist(err) {
			t.Fatal("跨账号卸载未清理发起用户的 foolscap.exe 缓存目录")
		}
	})

	t.Run("跨账号未能定位发起用户时不删除管理员数据并返回跳过说明", func(t *testing.T) {
		tmp := t.TempDir()
		installDir := filepath.Join(tmp, "Foolscap")
		adminAppData := filepath.Join(tmp, "AdminAppData")
		fakeTempExe := filepath.Join(tmp, "temp", "foolscap-uninst-88.exe")
		store := newMemRegStore()

		if err := os.MkdirAll(installDir, 0o755); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(installDir, ExeName), []byte("a"), 0o644)
		_ = os.WriteFile(filepath.Join(installDir, UninstallExeName), []byte("u"), 0o644)
		_ = writeUninstallRegistry(store, installDir, 1024)

		adminDraft := filepath.Join(adminAppData, AppDataDirName, "admin-draft.json")
		if err := os.MkdirAll(filepath.Dir(adminDraft), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(adminDraft, []byte("keep-admin"), 0o644); err != nil {
			t.Fatal(err)
		}

		removeAllCalled := false
		outcome, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: true},
			nil,
			uninstallDeps{
				isAppRunning:     func() bool { return false },
				reg:              store,
				notifyShell:      func() {},
				shortcutPaths:    func() []string { return nil },
				resolveUser:      func() InitiatingUser { return InitiatingUser{SameAccount: false, SID: "S-1-5-21-std", AppDataDir: "", Resolved: false} },
				currentExePath:   func() (string, error) { return fakeTempExe, nil },
				removeUninstFile: os.Remove,
				removeAll: func(path string) error {
					removeAllCalled = true
					return os.RemoveAll(path)
				},
			},
		)
		if err != nil {
			t.Fatalf("跨账号未解析场景应正常完成程序卸载，实际失败：%v", err)
		}
		if removeAllCalled {
			t.Fatal("跨账号未解析场景绝不应调用 removeAll 删除任何用户数据")
		}
		if outcome.UserDataPurged {
			t.Fatal("未清理数据时 UserDataPurged 应为 false")
		}
		if outcome.UserDataSkippedNote != userDataSkippedCrossAccountNote {
			t.Fatalf("UserDataSkippedNote = %q, want %q", outcome.UserDataSkippedNote, userDataSkippedCrossAccountNote)
		}
		if _, err := os.Stat(adminDraft); err != nil {
			t.Fatalf("管理员数据不应被触碰：%v", err)
		}
		if exists, _ := store.keyExists(regHKLM, UninstallRegKey); exists {
			t.Fatal("程序卸载完成后卸载注册表条目应已移除")
		}
	})
}

func TestHasConflictingUserChoiceCrossAccount(t *testing.T) {
	testPrefix := fmt.Sprintf(`Software\FoolscapUserChoiceCross_%d`, os.Getpid())
	t.Cleanup(func() {
		_ = deleteRegTree64(registry.CURRENT_USER, testPrefix)
	})
	_ = deleteRegTree64(registry.CURRENT_USER, testPrefix)

	// 在隔离 HKCU 子树下模拟两个独立用户的配置单元：Admin（有冲突）与 StandardUser（先无冲突、后有冲突）。
	adminRoot := testPrefix + `\AdminHKCU`
	stdSID := "S-1-5-21-1000-2000-3000"
	stdRoot := testPrefix + `\HKU\` + stdSID
	scoped := newScopedWinRegStore(registry.CURRENT_USER, "")

	txtUC := `Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.txt\UserChoice`
	mdUC := `Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.md\UserChoice`
	if err := scoped.setString(regHKCU, adminRoot+`\`+txtUC, "ProgId", "Notepad.txt"); err != nil {
		t.Fatal(err)
	}
	if err := scoped.setString(regHKCU, stdRoot+`\`+txtUC, "ProgId", ProgID); err != nil {
		t.Fatal(err)
	}

	origResolve := resolveInitiatingUserFn
	origOpen := openRegKeyFn
	t.Cleanup(func() {
		resolveInitiatingUserFn = origResolve
		openRegKeyFn = origOpen
	})

	hkcuOpened := false
	hkuOpened := false
	openRegKeyFn = func(k registry.Key, path string, access uint32) (registry.Key, error) {
		switch k {
		case registry.CURRENT_USER:
			hkcuOpened = true
			return registry.OpenKey(registry.CURRENT_USER, adminRoot+`\`+path, access)
		case registry.USERS:
			hkuOpened = true
			return registry.OpenKey(registry.CURRENT_USER, testPrefix+`\HKU\`+path, access)
		default:
			return 0, registry.ErrNotExist
		}
	}

	t.Run("跨账号未解析发起用户时返回false且不访问管理员HKCU", func(t *testing.T) {
		hkcuOpened, hkuOpened = false, false
		resolveInitiatingUserFn = func() InitiatingUser {
			return InitiatingUser{SameAccount: false, SID: "", Resolved: false}
		}
		if HasConflictingUserChoice() {
			t.Fatal("未解析发起用户时不应误读管理员 HKCU 判定为冲突")
		}
		if hkcuOpened || hkuOpened {
			t.Fatalf("未解析发起用户时不应打开任何用户注册表：hkcu=%v hku=%v", hkcuOpened, hkuOpened)
		}
	})

	t.Run("跨账号已解析发起用户时仅查询HKU目标SID配置单元", func(t *testing.T) {
		hkcuOpened, hkuOpened = false, false
		resolveInitiatingUserFn = func() InitiatingUser {
			return InitiatingUser{SameAccount: false, SID: stdSID, Resolved: true}
		}
		if HasConflictingUserChoice() {
			t.Fatal("发起用户 .txt 已指向 Foolscap.Document，不应受管理员 HKCU 冲突干扰")
		}
		if hkcuOpened {
			t.Fatal("跨账号场景不应访问管理员 HKCU")
		}
		if !hkuOpened {
			t.Fatal("跨账号场景应通过 HKEY_USERS\\<SID> 查询发起用户配置单元")
		}

		// 给发起用户的 .md 写入第三方 UserChoice 后，应正确检出冲突。
		if err := scoped.setString(regHKCU, stdRoot+`\`+mdUC, "ProgId", "VSCode.md"); err != nil {
			t.Fatal(err)
		}
		hkcuOpened, hkuOpened = false, false
		if !HasConflictingUserChoice() {
			t.Fatal("发起用户 .md 指向第三方程序时应检测到冲突")
		}
		if hkcuOpened || !hkuOpened {
			t.Fatalf("跨账号检测应仅访问 HKU：hkcu=%v hku=%v", hkcuOpened, hkuOpened)
		}
	})

	t.Run("单一管理员同账号时按原逻辑读取HKCU", func(t *testing.T) {
		hkcuOpened, hkuOpened = false, false
		resolveInitiatingUserFn = func() InitiatingUser {
			return InitiatingUser{SameAccount: true, SID: "S-1-5-21-admin", Resolved: true}
		}
		if !HasConflictingUserChoice() {
			t.Fatal("同账号模式下管理员 HKCU 存在 Notepad.txt 应检出冲突")
		}
		if !hkcuOpened || hkuOpened {
			t.Fatalf("同账号模式应仅访问 HKCU：hkcu=%v hku=%v", hkcuOpened, hkuOpened)
		}
	})
}

func TestScheduleDelayedDeleteWithSpaces(t *testing.T) {
	base := t.TempDir()

	// 场景 A：含空格空目录中的 uninstall.exe 应被删除，且空目录一并移除。
	emptyDir := filepath.Join(base, "My Program Dir", "Foolscap")
	if err := os.MkdirAll(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	emptyTarget := filepath.Join(emptyDir, UninstallExeName)
	if err := os.WriteFile(emptyTarget, []byte("dummy"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := scheduleDelayedDelete(emptyTarget, emptyDir); err != nil {
		t.Fatalf("scheduleDelayedDelete(空目录) 失败：%v", err)
	}

	// 场景 B：含其他用户文件的目录，应仅删除 uninstall.exe 并保留用户文件与目录。
	nonEmptyDir := filepath.Join(base, "Dir With Spaces", "Foolscap")
	if err := os.MkdirAll(nonEmptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	nonEmptyTarget := filepath.Join(nonEmptyDir, UninstallExeName)
	keepFile := filepath.Join(nonEmptyDir, "keep.txt")
	if err := os.WriteFile(nonEmptyTarget, []byte("dummy"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keepFile, []byte("user"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := scheduleDelayedDelete(nonEmptyTarget, nonEmptyDir); err != nil {
		t.Fatalf("scheduleDelayedDelete(非空目录) 失败：%v", err)
	}

	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		_, errA := os.Stat(emptyDir)
		_, errB := os.Stat(nonEmptyTarget)
		if os.IsNotExist(errA) && os.IsNotExist(errB) {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}

	if _, err := os.Stat(emptyDir); !os.IsNotExist(err) {
		t.Fatalf("延迟清理后含空格空目录仍存在：%s", emptyDir)
	}
	if _, err := os.Stat(nonEmptyTarget); !os.IsNotExist(err) {
		t.Fatalf("延迟清理后目标卸载程序仍存在：%s", nonEmptyTarget)
	}
	if _, err := os.Stat(keepFile); err != nil {
		t.Fatalf("非递归 rmdir 误删了用户文件：%v", err)
	}
}

func TestGenerateWindowsSysoAndGoBuildLink(t *testing.T) {
	icoPath := filepath.Join("..", "..", "build", "windows", "icon.ico")
	icoRaw, err := os.ReadFile(icoPath)
	if err != nil {
		t.Fatalf("无法读取项目图标 %s：%v", icoPath, err)
	}
	expectedImages, err := parseICO(icoRaw)
	if err != nil {
		t.Fatalf("解析 icon.ico 失败：%v", err)
	}

	// 验证 asInvoker 分支生成的清单 XML。
	asInvokerManifest := string(buildManifestXML("0.1.0.0", "稿纸测试", false))
	if !strings.Contains(asInvokerManifest, `level="asInvoker"`) || !strings.Contains(asInvokerManifest, "PerMonitorV2") {
		t.Fatalf("asInvoker 清单内容不符合预期：%s", asInvokerManifest)
	}

	// 生成带管理员提权的 .syso 并用真实 go build 链接成 Windows 可执行文件。
	pkgDir := t.TempDir()
	sysoPath := filepath.Join(pkgDir, "rsrc_windows_amd64.syso")
	fileDesc := "稿纸安装程序"
	if err := GenerateWindowsSyso(icoPath, sysoPath, fileDesc, Version, true); err != nil {
		t.Fatalf("GenerateWindowsSyso 失败：%v", err)
	}

	if err := os.WriteFile(filepath.Join(pkgDir, "go.mod"), []byte("module sysoverify\n\ngo 1.26.0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "main.go"), []byte("package main\nfunc main() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	outExe := filepath.Join(pkgDir, "sysoverify.exe")
	buildCmd := exec.Command("go", "build", "-ldflags=-H=windowsgui", "-o", outExe, ".")
	buildCmd.Dir = pkgDir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build 链接生成的 .syso 失败：%v\n%s", err, string(out))
	}

	// 使用 debug/pe 校验生成的 PE 包含 .rsrc 节区。
	peFile, err := pe.Open(outExe)
	if err != nil {
		t.Fatalf("debug/pe 打开链接产物失败：%v", err)
	}
	rsrcSec := peFile.Section(".rsrc")
	_ = peFile.Close()
	if rsrcSec == nil || rsrcSec.Size == 0 {
		t.Fatalf("链接后的 exe 缺少有效的 .rsrc 节区")
	}

	// 使用 Windows 原生 LoadLibraryExW(LOAD_LIBRARY_AS_DATAFILE) 验证图标、清单与版本资源均可被系统解析。
	verifyLinkedResourcesWin32(t, outExe, len(expectedImages), fileDesc)
}

func verifyLinkedResourcesWin32(t *testing.T, exePath string, expectedIconCount int, expectedDesc string) {
	t.Helper()

	const loadLibraryAsDatafile = 0x00000002
	modKernel32 := windows.NewLazySystemDLL("kernel32.dll")
	procFindResourceW := modKernel32.NewProc("FindResourceW")
	procLoadResource := modKernel32.NewProc("LoadResource")
	procLockResource := modKernel32.NewProc("LockResource")
	procSizeofResource := modKernel32.NewProc("SizeofResource")

	hMod, err := windows.LoadLibraryEx(exePath, 0, loadLibraryAsDatafile)
	if err != nil {
		t.Fatalf("LoadLibraryEx 加载产物失败：%v", err)
	}
	defer windows.FreeLibrary(hMod)

	loadRes := func(resType, resID uintptr) []byte {
		hRes, _, callErr := procFindResourceW.Call(uintptr(hMod), resID, resType)
		if hRes == 0 {
			t.Fatalf("FindResourceW(type=%d, id=%d) 失败：%v", resType, resID, callErr)
		}
		sz, _, _ := procSizeofResource.Call(uintptr(hMod), hRes)
		if sz == 0 {
			t.Fatalf("SizeofResource(type=%d, id=%d) 为 0", resType, resID)
		}
		hMem, _, _ := procLoadResource.Call(uintptr(hMod), hRes)
		if hMem == 0 {
			t.Fatalf("LoadResource(type=%d, id=%d) 失败", resType, resID)
		}
		ptr, _, _ := procLockResource.Call(hMem)
		if ptr == 0 {
			t.Fatalf("LockResource(type=%d, id=%d) 失败", resType, resID)
		}
		out := make([]byte, sz)
		var readN uintptr
		if err := windows.ReadProcessMemory(windows.CurrentProcess(), ptr, &out[0], sz, &readN); err != nil || readN != sz {
			t.Fatalf("读取资源内存(type=%d, id=%d) 失败：%v (read=%d, want=%d)", resType, resID, err, readN, sz)
		}
		return out
	}

	// 1. 校验 RT_MANIFEST。
	manifest := string(loadRes(rtManifest, 1))
	for _, want := range []string{
		`level="requireAdministrator"`,
		`PerMonitorV2`,
		`Microsoft.Windows.Common-Controls`,
		`{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}`,
		expectedDesc,
	} {
		if !strings.Contains(manifest, want) {
			t.Errorf("嵌入清单缺少 %q：\n%s", want, manifest)
		}
	}

	// 2. 校验 RT_GROUP_ICON 与全部 RT_ICON 帧。
	grpData := loadRes(rtGroupIcon, 1)
	if len(grpData) != icoHeaderSize+expectedIconCount*grpIconEntrySize {
		t.Fatalf("RT_GROUP_ICON 长度 = %d, want %d", len(grpData), icoHeaderSize+expectedIconCount*grpIconEntrySize)
	}
	for i := 1; i <= expectedIconCount; i++ {
		if len(loadRes(rtIcon, uintptr(i))) == 0 {
			t.Fatalf("RT_ICON #%d 为空", i)
		}
	}

	// 3. 通过 Win32 GetFileVersionInfoW / VerQueryValueW 验证版本字符串可被资源管理器正确读取。
	modVersion := windows.NewLazySystemDLL("version.dll")
	procGetFileVersionInfoSizeW := modVersion.NewProc("GetFileVersionInfoSizeW")
	procGetFileVersionInfoW := modVersion.NewProc("GetFileVersionInfoW")
	procVerQueryValueW := modVersion.NewProc("VerQueryValueW")

	exePtr, _ := windows.UTF16PtrFromString(exePath)
	var dummy uint32
	verSize, _, _ := procGetFileVersionInfoSizeW.Call(uintptr(unsafe.Pointer(exePtr)), uintptr(unsafe.Pointer(&dummy)))
	if verSize == 0 {
		t.Fatalf("GetFileVersionInfoSizeW 返回 0，RT_VERSION 结构无效")
	}
	verBuf := make([]byte, verSize)
	ok, _, _ := procGetFileVersionInfoW.Call(
		uintptr(unsafe.Pointer(exePtr)),
		0,
		verSize,
		uintptr(unsafe.Pointer(&verBuf[0])),
	)
	if ok == 0 {
		t.Fatalf("GetFileVersionInfoW 读取版本信息失败")
	}

	// 先从 \VarFileInfo\Translation 读取语言与代码页，验证资源管理器查找路径完整。
	transSub, _ := windows.UTF16PtrFromString(`\VarFileInfo\Translation`)
	var transPtr *uint32
	var transLen uint32
	tr, _, _ := procVerQueryValueW.Call(
		uintptr(unsafe.Pointer(&verBuf[0])),
		uintptr(unsafe.Pointer(transSub)),
		uintptr(unsafe.Pointer(&transPtr)),
		uintptr(unsafe.Pointer(&transLen)),
	)
	if tr == 0 || transPtr == nil || transLen < 4 {
		t.Fatalf(`VerQueryValueW(\VarFileInfo\Translation) 失败`)
	}
	transVal := *transPtr
	langID := uint16(transVal & 0xFFFF)
	codePage := uint16(transVal >> 16)
	if langID != rsrcLangZHCN || codePage != rsrcCharsetUTF16 {
		t.Fatalf("Translation = (%04x, %04x), want (%04x, %04x)", langID, codePage, rsrcLangZHCN, rsrcCharsetUTF16)
	}

	queryStr := func(field string) string {
		subBlock := fmt.Sprintf(`\StringFileInfo\%04x%04x\%s`, langID, codePage, field)
		subPtr, _ := windows.UTF16PtrFromString(subBlock)
		var valPtr *uint16
		var valLen uint32
		r, _, _ := procVerQueryValueW.Call(
			uintptr(unsafe.Pointer(&verBuf[0])),
			uintptr(unsafe.Pointer(subPtr)),
			uintptr(unsafe.Pointer(&valPtr)),
			uintptr(unsafe.Pointer(&valLen)),
		)
		if r == 0 || valPtr == nil || valLen == 0 {
			t.Fatalf("VerQueryValueW(%s) 未找到有效字符串", subBlock)
		}
		return windows.UTF16PtrToString(valPtr)
	}

	checks := map[string]string{
		"CompanyName":     Publisher,
		"FileDescription": expectedDesc,
		"ProductName":     AppName,
		"ProductVersion":  Version,
		"FileVersion":     Version + ".0",
		"LegalCopyright":  Copyright,
	}
	for field, want := range checks {
		if got := queryStr(field); got != want {
			t.Errorf("版本字段 %s = %q, want %q", field, got, want)
		}
	}
}
