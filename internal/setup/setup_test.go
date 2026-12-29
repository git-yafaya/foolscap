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
	if !samePath(gotTarget, target) {
		t.Fatalf("快捷方式目标 = %q, want %q", gotTarget, target)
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
	err = performUninstallWith(
		UninstallOptions{InstallDir: installDir, PurgeUserData: false},
		nil,
		uninstallDeps{
			isAppRunning:         func() bool { return false },
			reg:                  store,
			notifyShell:          func() { notifyCount++ },
			shortcutPaths:        func() []string { return []string{startMenuLnk, desktopLnk} },
			userConfigDir:        func() (string, error) { return fakeAppData, nil },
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

	err = performUninstallWith(
		UninstallOptions{InstallDir: installDir, PurgeUserData: true},
		nil,
		uninstallDeps{
			isAppRunning:         func() bool { return false },
			reg:                  store,
			notifyShell:          func() {},
			shortcutPaths:        func() []string { return nil },
			userConfigDir:        func() (string, error) { return fakeAppData, nil },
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
	err = performUninstallWith(
		UninstallOptions{InstallDir: silentDir, PurgeUserData: false},
		nil,
		uninstallDeps{
			isAppRunning:   func() bool { return false },
			reg:            store,
			notifyShell:    func() {},
			shortcutPaths:  func() []string { return nil },
			userConfigDir:  func() (string, error) { return fakeAppData, nil },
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
		"CompanyName":     CompanyName,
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
