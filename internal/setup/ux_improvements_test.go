//go:build windows

// 本文件测试磁盘空间预检、已安装版本读取、完整用户数据清理（含 LocalAppData）、数据体积估算与跨账号隔离。
package setup

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestQueryInstallDirSpaceAndFormatByteSize(t *testing.T) {
	t.Run("正常磁盘返回可用空间且无警示", func(t *testing.T) {
		var queriedRoot string
		info := queryInstallDirSpaceWith(
			`D:\Foolscap`,
			MinInstallRequiredBytes,
			func(root string) (uint32, bool) {
				queriedRoot = root
				return 0, true
			},
			func(root string) (uint64, bool) {
				if root != `D:\` {
					t.Fatalf("getFreeBytes 收到非预期根路径：%q", root)
				}
				return 128*1024*1024*1024 + 400*1024*1024, true
			},
		)
		if queriedRoot != `D:\` {
			t.Fatalf("queriedRoot = %q, want D:\\", queriedRoot)
		}
		if !info.HasFreeInfo || info.ReadOnly || info.Warning != "" {
			t.Fatalf("正常磁盘不应报错：%+v", info)
		}
	})

	t.Run("可用空间不足32MiB返回内联警示", func(t *testing.T) {
		info := queryInstallDirSpaceWith(
			`E:\Apps\Foolscap`,
			MinInstallRequiredBytes,
			func(string) (uint32, bool) { return 0, true },
			func(string) (uint64, bool) { return 12 * 1024 * 1024, true },
		)
		if !info.HasFreeInfo || info.Warning == "" || !strings.Contains(info.Warning, "可用空间不足") {
			t.Fatalf("低空间应返回清晰警告：%+v", info)
		}
	})

	t.Run("只读卷直接返回只读警示且不放行", func(t *testing.T) {
		freeCalled := false
		info := queryInstallDirSpaceWith(
			`F:\Foolscap`,
			MinInstallRequiredBytes,
			func(string) (uint32, bool) { return windows.FILE_READ_ONLY_VOLUME, true },
			func(string) (uint64, bool) {
				freeCalled = true
				return 100 * 1024 * 1024 * 1024, true
			},
		)
		if !info.ReadOnly || freeCalled || !strings.Contains(info.Warning, "只读卷") {
			t.Fatalf("只读卷检测结果异常：%+v freeCalled=%v", info, freeCalled)
		}
	})

	t.Run("不可达卷返回空间读取失败警示", func(t *testing.T) {
		info := queryInstallDirSpaceWith(
			`Z:\Foolscap`,
			MinInstallRequiredBytes,
			func(string) (uint32, bool) { return 0, false },
			func(string) (uint64, bool) { return 0, false },
		)
		if info.HasFreeInfo || info.Warning == "" || !strings.Contains(info.Warning, "无法读取") {
			t.Fatalf("不可达磁盘应返回可读警告：%+v", info)
		}
	})

	t.Run("非法路径或卷根目录直接返回校验警示", func(t *testing.T) {
		for _, bad := range []string{"", `relative\Foolscap`, `D:\`, `\\server\share\Foolscap`} {
			freeCalled := false
			info := queryInstallDirSpaceWith(
				bad,
				MinInstallRequiredBytes,
				func(string) (uint32, bool) { return 0, true },
				func(string) (uint64, bool) {
					freeCalled = true
					return 100 * 1024 * 1024 * 1024, true
				},
			)
			if freeCalled || info.Warning == "" {
				t.Fatalf("非法路径 %q 应拦截并返回警告：%+v freeCalled=%v", bad, info, freeCalled)
			}
		}
	})

	t.Run("FormatByteSize 各量级格式校验", func(t *testing.T) {
		cases := []struct {
			in   uint64
			want string
		}{
			{512, "512 B"},
			{20 * 1024, "20 KB"},
			{1536 * 1024, "1.5 MB"},
			{15 * 1024 * 1024, "15 MB"},
			{128*1024*1024*1024 + 410*1024*1024, "128.4 GB"},
		}
		for _, tc := range cases {
			if got := FormatByteSize(tc.in); got != tc.want {
				t.Fatalf("FormatByteSize(%d) = %q, want %q", tc.in, got, tc.want)
			}
		}
	})
}

func TestReadInstalledVersionNormalization(t *testing.T) {
	store := newMemRegStore()
	if ver, _ := readExistingUninstallVersions(store); ver != "" {
		t.Fatalf("未安装时应返回空版本，实际 %q", ver)
	}
	_ = store.setString(regHKLM, UninstallRegKey, "DisplayVersion", " v0.8.2 ")
	if ver, _ := readExistingUninstallVersions(store); ver != "0.8.2" {
		t.Fatalf("DisplayVersion 规范化失败：got %q, want 0.8.2", ver)
	}
}

func TestPurgeUserDataIncludesLocalAppDataAndSafetyGuards(t *testing.T) {
	t.Run("清理 Roaming 与 LocalAppData 下的稿纸目录且不影响其他应用", func(t *testing.T) {
		base := t.TempDir()
		roaming := filepath.Join(base, "AppData", "Roaming")
		local := filepath.Join(base, "AppData", "Local")

		roamingFoolscap := filepath.Join(roaming, AppDataDirName)
		roamingLegacy := filepath.Join(roaming, ExeName)
		roamingOther := filepath.Join(roaming, "OtherApp")
		localFoolscap := filepath.Join(local, AppDataDirName)
		localOther := filepath.Join(local, "OtherApp")

		for _, dir := range []string{roamingFoolscap, roamingLegacy, roamingOther, localFoolscap, localOther} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatalf("创建测试目录失败：%v", err)
			}
		}
		if err := os.WriteFile(filepath.Join(roamingFoolscap, "annotations.json"), []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(localFoolscap, "update.log"), []byte("ok"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(localOther, "keep.txt"), []byte("keep"), 0o644); err != nil {
			t.Fatal(err)
		}

		if err := purgeUserDataInDirs(roaming, local, os.RemoveAll); err != nil {
			t.Fatalf("purgeUserDataInDirs 失败：%v", err)
		}
		for _, removed := range []string{roamingFoolscap, roamingLegacy, localFoolscap} {
			if _, err := os.Stat(removed); !os.IsNotExist(err) {
				t.Fatalf("目标目录 %q 应已被移除", removed)
			}
		}
		for _, kept := range []string{roamingOther, filepath.Join(localOther, "keep.txt")} {
			if _, err := os.Stat(kept); err != nil {
				t.Fatalf("无关路径 %q 必须保留：%v", kept, err)
			}
		}
	})

	t.Run("拒绝空路径、相对路径与卷根目录且跳过非法 LocalAppData", func(t *testing.T) {
		var calls []string
		recordRemove := func(p string) error {
			calls = append(calls, p)
			return nil
		}
		for _, bad := range []string{"", `relative\Roaming`, `C:\`} {
			if err := purgeUserDataInDirs(bad, "", recordRemove); err == nil {
				t.Fatalf("非法 Roaming 目录 %q 应返回错误", bad)
			}
		}
		if len(calls) != 0 {
			t.Fatalf("非法 Roaming 目录不应触发任何删除：%v", calls)
		}

		validRoaming := filepath.Join(t.TempDir(), "Roaming")
		if err := purgeUserDataInDirs(validRoaming, `C:\`, recordRemove); err != nil {
			t.Fatalf("忽略卷根目录 LocalAppData 不应报错：%v", err)
		}
		if len(calls) != 2 {
			t.Fatalf("卷根目录 LocalAppData 应被安全跳过，仅删 Roaming 两项，实际：%v", calls)
		}
	})

	t.Run("目录联接仅移除联接本身而不递归删除外部目标文件", func(t *testing.T) {
		base := t.TempDir()
		roaming := filepath.Join(base, "Roaming")
		local := filepath.Join(base, "Local")
		external := filepath.Join(base, "ExternalSensitive")
		if err := os.MkdirAll(roaming, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(local, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(external, 0o755); err != nil {
			t.Fatal(err)
		}
		sentinel := filepath.Join(external, "keep.txt")
		if err := os.WriteFile(sentinel, []byte("precious"), 0o644); err != nil {
			t.Fatal(err)
		}

		junction := filepath.Join(local, AppDataDirName)
		cmd := exec.Command("cmd.exe", "/c", "mklink", "/J", junction, external)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Skipf("当前环境无法创建 NTFS 目录联接，跳过联接专项校验：%v (%s)", err, string(out))
		}

		removeAllCalledOnJunction := false
		err := purgeUserDataInDirs(roaming, local, func(p string) error {
			if samePath(p, junction) {
				removeAllCalledOnJunction = true
			}
			return os.RemoveAll(p)
		})
		if err != nil {
			t.Fatalf("purgeUserDataInDirs 处理联接失败：%v", err)
		}
		if removeAllCalledOnJunction {
			t.Fatal("检测到重解析点时应直接 os.Remove 移除联接，不应调用 removeAllFn")
		}
		if _, err := os.Lstat(junction); !os.IsNotExist(err) {
			t.Fatalf("目录联接 %q 应已被移除", junction)
		}
		if data, err := os.ReadFile(sentinel); err != nil || string(data) != "precious" {
			t.Fatalf("外部目标文件遭到破坏：data=%q err=%v", string(data), err)
		}
	})

	t.Run("performUninstallWith 勾选 PurgeUserData 时一并清理 LocalAppData 日志目录", func(t *testing.T) {
		base := t.TempDir()
		installDir := filepath.Join(base, "Foolscap")
		roaming := filepath.Join(base, "AppData", "Roaming")
		local := filepath.Join(base, "AppData", "Local")
		roamingData := filepath.Join(roaming, AppDataDirName)
		localData := filepath.Join(local, AppDataDirName)
		for _, d := range []string{installDir, roamingData, localData} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(installDir, ExeName), []byte("exe"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(installDir, UninstallExeName), []byte("uninst"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(roamingData, "preferences.json"), []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(localData, "update.log"), []byte("log"), 0o644); err != nil {
			t.Fatal(err)
		}

		store := newMemRegStore()
		outcome, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: true},
			nil,
			uninstallDeps{
				isAppRunning:   func() bool { return false },
				reg:            store,
				notifyShell:    func() {},
				shortcutPaths:  func() []string { return nil },
				currentExePath: func() (string, error) { return filepath.Join(base, "temp-uninst.exe"), nil },
				resolveUser: func() InitiatingUser {
					return InitiatingUser{
						SameAccount:     true,
						SID:             "S-1-5-21-test",
						AppDataDir:      roaming,
						LocalAppDataDir: local,
						Resolved:        true,
					}
				},
			},
		)
		if err != nil {
			t.Fatalf("performUninstallWith 失败：%v", err)
		}
		if !outcome.UserDataPurged {
			t.Fatalf("UserDataPurged 应为 true：%+v", outcome)
		}
		for _, gone := range []string{roamingData, localData} {
			if _, statErr := os.Stat(gone); !os.IsNotExist(statErr) {
				t.Fatalf("勾选 PurgeUserData 后 %q 应已被清理", gone)
			}
		}
	})
}

func TestEstimateUserDataBytesBoundedAndSkipsReparsePoints(t *testing.T) {
	base := t.TempDir()
	roaming := filepath.Join(base, "Roaming")
	local := filepath.Join(base, "Local")
	external := filepath.Join(base, "ExternalBig")

	fontsDir := filepath.Join(roaming, AppDataDirName, "fonts")
	localDir := filepath.Join(local, AppDataDirName)
	for _, d := range []string{fontsDir, localDir, external} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	if err := os.WriteFile(filepath.Join(fontsDir, "font.woff2"), make([]byte, 4000), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roaming, AppDataDirName, "annotations.json"), make([]byte, 1200), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(localDir, "update.log"), make([]byte, 800), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(external, "huge.bin"), make([]byte, 50000), 0o644); err != nil {
		t.Fatal(err)
	}

	// 尝试挂接外部目录联接，估算器必须跳过该联接。
	junction := filepath.Join(roaming, AppDataDirName, "linked_ext")
	_ = exec.Command("cmd.exe", "/c", "mklink", "/J", junction, external).Run()

	roots := userDataDirectories(roaming, local)
	got := estimateUserDataBytesInDirs(roots, maxUserDataScanEntries, maxUserDataScanDepth)
	const want uint64 = 4000 + 1200 + 800
	if got != want {
		t.Fatalf("estimateUserDataBytesInDirs = %d, want %d（不得计入外部联接）", got, want)
	}

	// 验证条目数上限与深度上限可阻止失控遍历。
	capped := estimateUserDataBytesInDirs(roots, 1, 1)
	if capped >= want {
		t.Fatalf("条目数上限应提前停止扫描：capped=%d want<%d", capped, want)
	}
}

func TestResolveInitiatingUserLocalAppDataIsolation(t *testing.T) {
	base := t.TempDir()
	adminRoaming := filepath.Join(base, "Admin", "AppData", "Roaming")
	adminLocal := filepath.Join(base, "Admin", "AppData", "Local")
	userRoaming := filepath.Join(base, "StandardUser", "AppData", "Roaming")
	userLocal := filepath.Join(base, "StandardUser", "AppData", "Local")
	for _, d := range []string{adminRoaming, adminLocal, userRoaming, userLocal} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// 1. 跨账号场景下由兄弟目录推导发起用户的 LocalAppDataDir。
	cross := resolveInitiatingUserWith(userResolveDeps{
		currentTokenSID:      func() string { return "S-1-5-21-admin" },
		isElevated:           func() bool { return true },
		currentUserConfigDir: func() (string, error) { return adminRoaming, nil },
		currentLocalAppData:  func() string { return adminLocal },
		findShellUser: func() (*shellUserHandle, error) {
			return &shellUserHandle{sid: "S-1-5-21-user", token: 0}, nil
		},
		profileListAppData: func(string) (string, error) { return userRoaming, nil },
		statDir:            isExistingDir,
	})
	if !cross.Resolved || cross.SameAccount || !samePath(cross.AppDataDir, userRoaming) || !samePath(cross.LocalAppDataDir, userLocal) {
		t.Fatalf("跨账号 LocalAppDataDir 解析失败：%+v", cross)
	}

	// 2. 跨账号场景下若 knownLocalAppData 错误返回管理员 Local 目录，必须拒绝采用。
	isolated := resolveInitiatingUserWith(userResolveDeps{
		currentTokenSID:      func() string { return "S-1-5-21-admin" },
		isElevated:           func() bool { return true },
		currentUserConfigDir: func() (string, error) { return adminRoaming, nil },
		currentLocalAppData:  func() string { return adminLocal },
		findShellUser: func() (*shellUserHandle, error) {
			return &shellUserHandle{sid: "S-1-5-21-user", token: windows.Token(1)}, nil
		},
		knownRoamingAppData: func(windows.Token) (string, error) { return userRoaming, nil },
		knownLocalAppData:   func(windows.Token) (string, error) { return adminLocal, nil },
		statDir: func(p string) bool {
			// 仅放行 userRoaming 和 adminLocal，模拟 userLocal 不存在，确认不会误落入 adminLocal。
			return samePath(p, userRoaming) || samePath(p, adminLocal)
		},
	})
	if !isolated.Resolved || isolated.LocalAppDataDir != "" {
		t.Fatalf("跨账号绝不可采用管理员 LocalAppDataDir：%+v", isolated)
	}
}
