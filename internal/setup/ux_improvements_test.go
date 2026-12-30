//go:build windows

// 本文件测试磁盘空间预检、已安装版本读取、完整用户数据清理（含 LocalAppData）、数据体积估算与跨账号隔离。
package setup

import (
	"errors"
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

func TestPurgeUserDataIncludesUpdateLogAndSafetyGuards(t *testing.T) {
	t.Run("勾选清理时移除 update.log、空的 LocalAppData\\Foolscap 及临时备用日志", func(t *testing.T) {
		base := t.TempDir()
		installDir := filepath.Join(base, "Foolscap")
		roaming := filepath.Join(base, "AppData", "Roaming")
		local := filepath.Join(base, "AppData", "Local")
		userTemp := filepath.Join(base, "CustomTemp")

		roamingFoolscap := filepath.Join(roaming, AppDataDirName)
		roamingLegacy := filepath.Join(roaming, ExeName)
		roamingOther := filepath.Join(roaming, "OtherApp")
		localFoolscap := filepath.Join(local, AppDataDirName)
		localOther := filepath.Join(local, "OtherApp")
		localTemp := filepath.Join(local, "Temp")

		for _, dir := range []string{installDir, roamingFoolscap, roamingLegacy, roamingOther, localFoolscap, localOther, localTemp, userTemp} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatalf("创建测试目录失败：%v", err)
			}
		}
		for path, body := range map[string]string{
			filepath.Join(installDir, ExeName):                     "exe",
			filepath.Join(installDir, UninstallExeName):            "uninst",
			filepath.Join(roamingFoolscap, "annotations.json"):     "{}",
			filepath.Join(localFoolscap, updateLogFileName):        "ok",
			filepath.Join(localTemp, updateLogFallbackFileName):    "fallback-local-temp",
			filepath.Join(userTemp, updateLogFallbackFileName):     "fallback-custom-temp",
			filepath.Join(userTemp, "unrelated.log"):               "keep-temp",
			filepath.Join(localOther, "keep.txt"):                  "keep",
		} {
			if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		outcome, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: true},
			nil,
			uninstallDeps{
				isAppRunning:   func() bool { return false },
				reg:            newMemRegStore(),
				notifyShell:    func() {},
				shortcutPaths:  func() []string { return nil },
				currentExePath: func() (string, error) { return filepath.Join(base, "temp-uninst.exe"), nil },
				tempDir:        func() string { return userTemp },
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
		for _, removed := range []string{
			roamingFoolscap,
			roamingLegacy,
			filepath.Join(localFoolscap, updateLogFileName),
			localFoolscap,
			filepath.Join(localTemp, updateLogFallbackFileName),
			filepath.Join(userTemp, updateLogFallbackFileName),
		} {
			if _, statErr := os.Stat(removed); !os.IsNotExist(statErr) {
				t.Fatalf("目标 %q 应已被清理", removed)
			}
		}
		for _, kept := range []string{roamingOther, filepath.Join(localOther, "keep.txt"), filepath.Join(userTemp, "unrelated.log")} {
			if _, statErr := os.Stat(kept); statErr != nil {
				t.Fatalf("无关路径 %q 必须保留：%v", kept, statErr)
			}
		}
	})

	t.Run("不勾选 PurgeUserData 时完整保留 update.log 与临时备用日志", func(t *testing.T) {
		base := t.TempDir()
		installDir := filepath.Join(base, "Foolscap")
		roaming := filepath.Join(base, "AppData", "Roaming")
		local := filepath.Join(base, "AppData", "Local")
		userTemp := filepath.Join(base, "Temp")
		localFoolscap := filepath.Join(local, AppDataDirName)
		for _, d := range []string{installDir, filepath.Join(roaming, AppDataDirName), localFoolscap, userTemp} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		logPath := filepath.Join(localFoolscap, updateLogFileName)
		tempLogPath := filepath.Join(userTemp, updateLogFallbackFileName)
		for p, b := range map[string]string{
			filepath.Join(installDir, ExeName):          "exe",
			filepath.Join(installDir, UninstallExeName): "uninst",
			logPath:                                     "keep-log",
			tempLogPath:                                 "keep-temp-log",
		} {
			if err := os.WriteFile(p, []byte(b), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		outcome, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: false},
			nil,
			uninstallDeps{
				isAppRunning:   func() bool { return false },
				reg:            newMemRegStore(),
				notifyShell:    func() {},
				shortcutPaths:  func() []string { return nil },
				currentExePath: func() (string, error) { return filepath.Join(base, "temp-uninst.exe"), nil },
				tempDir:        func() string { return userTemp },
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
		if outcome.UserDataPurged {
			t.Fatalf("未勾选清理时 UserDataPurged 应为 false")
		}
		for _, kept := range []string{logPath, tempLogPath} {
			if _, statErr := os.Stat(kept); statErr != nil {
				t.Fatalf("未勾选清理时日志 %q 必须保留：%v", kept, statErr)
			}
		}
	})

	t.Run("LocalAppData\\Foolscap 存在其他文件时仅删除 update.log 并保留目录与其他文件", func(t *testing.T) {
		base := t.TempDir()
		local := filepath.Join(base, "AppData", "Local")
		localFoolscap := filepath.Join(local, AppDataDirName)
		if err := os.MkdirAll(localFoolscap, 0o755); err != nil {
			t.Fatal(err)
		}
		logPath := filepath.Join(localFoolscap, updateLogFileName)
		otherFile := filepath.Join(localFoolscap, "custom-note.txt")
		if err := os.WriteFile(logPath, []byte("log"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(otherFile, []byte("important"), 0o644); err != nil {
			t.Fatal(err)
		}

		user := InitiatingUser{
			SameAccount:     true,
			AppDataDir:      filepath.Join(base, "AppData", "Roaming"),
			LocalAppDataDir: local,
			Resolved:        true,
		}
		cleanUpdateLog(user, "", os.Remove)

		if _, err := os.Stat(logPath); !os.IsNotExist(err) {
			t.Fatalf("update.log 应已被删除")
		}
		if data, err := os.ReadFile(otherFile); err != nil || string(data) != "important" {
			t.Fatalf("目录中其他文件遭到破坏：data=%q err=%v", string(data), err)
		}
	})

	t.Run("删除 update.log 失败（如文件锁定）不导致卸载失败", func(t *testing.T) {
		base := t.TempDir()
		installDir := filepath.Join(base, "Foolscap")
		roaming := filepath.Join(base, "AppData", "Roaming")
		local := filepath.Join(base, "AppData", "Local")
		localFoolscap := filepath.Join(local, AppDataDirName)
		for _, d := range []string{installDir, filepath.Join(roaming, AppDataDirName), localFoolscap} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		for p, b := range map[string]string{
			filepath.Join(installDir, ExeName):              "exe",
			filepath.Join(installDir, UninstallExeName):     "uninst",
			filepath.Join(localFoolscap, updateLogFileName): "locked",
		} {
			if err := os.WriteFile(p, []byte(b), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		outcome, err := performUninstallWith(
			UninstallOptions{InstallDir: installDir, PurgeUserData: true},
			nil,
			uninstallDeps{
				isAppRunning:   func() bool { return false },
				reg:            newMemRegStore(),
				notifyShell:    func() {},
				shortcutPaths:  func() []string { return nil },
				currentExePath: func() (string, error) { return filepath.Join(base, "temp-uninst.exe"), nil },
				tempDir:        func() string { return filepath.Join(base, "Temp") },
				removeFile: func(string) error {
					return errors.New("sharing violation")
				},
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
			t.Fatalf("删除日志出错不应中止卸载，实际返回错误：%v", err)
		}
		if !outcome.UserDataPurged {
			t.Fatalf("Roaming 清理完成后 UserDataPurged 应为 true")
		}
	})

	t.Run("跨账号管理员授权时严禁误删管理员日志或未解析用户日志", func(t *testing.T) {
		base := t.TempDir()
		adminLocal := filepath.Join(base, "Admin", "AppData", "Local")
		adminTemp := filepath.Join(adminLocal, "Temp")
		userRoaming := filepath.Join(base, "UserA", "AppData", "Roaming")
		userLocal := filepath.Join(base, "UserA", "AppData", "Local")
		userTemp := filepath.Join(userLocal, "Temp")
		for _, d := range []string{
			filepath.Join(adminLocal, AppDataDirName),
			adminTemp,
			filepath.Join(userRoaming, AppDataDirName),
			filepath.Join(userLocal, AppDataDirName),
			userTemp,
		} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}

		adminLocalLog := filepath.Join(adminLocal, AppDataDirName, updateLogFileName)
		adminTempLog := filepath.Join(adminTemp, updateLogFallbackFileName)
		userLocalLog := filepath.Join(userLocal, AppDataDirName, updateLogFileName)
		userTempLog := filepath.Join(userTemp, updateLogFallbackFileName)
		for p, b := range map[string]string{
			adminLocalLog: "admin-local",
			adminTempLog:  "admin-temp",
			userLocalLog:  "user-local",
			userTempLog:   "user-temp",
		} {
			if err := os.WriteFile(p, []byte(b), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		// A. 无法确认发起用户时，任何日志都不得删除。
		cleanUpdateLog(InitiatingUser{SameAccount: false, Resolved: false}, adminTemp, os.Remove)
		for _, untouched := range []string{adminLocalLog, adminTempLog, userLocalLog, userTempLog} {
			if _, err := os.Stat(untouched); err != nil {
				t.Fatalf("未解析发起用户时 %q 不得被删除：%v", untouched, err)
			}
		}

		// B. 已确认发起用户 UserA（跨账号）时，只清理 UserA 的日志，绝不触碰管理员的 %LOCALAPPDATA% 与 %TEMP%。
		cleanUpdateLog(InitiatingUser{
			SameAccount:     false,
			SID:             "S-1-5-21-user-a",
			AppDataDir:      userRoaming,
			LocalAppDataDir: userLocal,
			Resolved:        true,
		}, adminTemp, os.Remove)
		for _, gone := range []string{userLocalLog, userTempLog} {
			if _, err := os.Stat(gone); !os.IsNotExist(err) {
				t.Fatalf("已确认的发起用户日志 %q 应已被清理", gone)
			}
		}
		for _, adminKept := range []string{adminLocalLog, adminTempLog} {
			if _, err := os.Stat(adminKept); err != nil {
				t.Fatalf("跨账号卸载绝不可误删管理员日志 %q：%v", adminKept, err)
			}
		}
	})

	t.Run("拒绝空路径与卷根目录且跳过符号链接/目录联接防越界", func(t *testing.T) {
		var calls []string
		recordRemove := func(p string) error {
			calls = append(calls, p)
			return nil
		}
		for _, bad := range []string{"", `relative\Roaming`, `C:\`} {
			if err := purgeUserDataInDir(bad, recordRemove); err == nil {
				t.Fatalf("非法 Roaming 目录 %q 应返回错误", bad)
			}
		}
		if len(calls) != 0 {
			t.Fatalf("非法 Roaming 目录不应触发任何删除：%v", calls)
		}

		base := t.TempDir()
		roaming := filepath.Join(base, "Roaming")
		local := filepath.Join(base, "Local")
		externalRoaming := filepath.Join(base, "ExternalRoaming")
		externalLocal := filepath.Join(base, "ExternalLocal")
		for _, d := range []string{roaming, local, externalRoaming, externalLocal} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		roamingSentinel := filepath.Join(externalRoaming, "keep.txt")
		localSentinel := filepath.Join(externalLocal, updateLogFileName)
		if err := os.WriteFile(roamingSentinel, []byte("precious"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(localSentinel, []byte("outside-log"), 0o644); err != nil {
			t.Fatal(err)
		}

		roamingJunction := filepath.Join(roaming, AppDataDirName)
		localJunction := filepath.Join(local, AppDataDirName)
		if out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", roamingJunction, externalRoaming).CombinedOutput(); err != nil {
			t.Skipf("当前环境无法创建 NTFS 目录联接，跳过联接专项校验：%v (%s)", err, string(out))
		}
		if out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", localJunction, externalLocal).CombinedOutput(); err != nil {
			t.Skipf("当前环境无法创建 NTFS 目录联接，跳过联接专项校验：%v (%s)", err, string(out))
		}

		removeAllCalledOnJunction := false
		if err := purgeUserDataInDir(roaming, func(p string) error {
			if samePath(p, roamingJunction) {
				removeAllCalledOnJunction = true
			}
			return os.RemoveAll(p)
		}); err != nil {
			t.Fatalf("purgeUserDataInDir 处理联接失败：%v", err)
		}
		if removeAllCalledOnJunction {
			t.Fatal("检测到重解析点时应直接 os.Remove 移除联接，不应调用 removeAllFn")
		}
		if _, err := os.Lstat(roamingJunction); !os.IsNotExist(err) {
			t.Fatalf("Roaming 目录联接 %q 应已被移除", roamingJunction)
		}
		if data, err := os.ReadFile(roamingSentinel); err != nil || string(data) != "precious" {
			t.Fatalf("外部 Roaming 目标文件遭到破坏：data=%q err=%v", string(data), err)
		}

		cleanUpdateLog(InitiatingUser{
			SameAccount:     true,
			AppDataDir:      roaming,
			LocalAppDataDir: local,
			Resolved:        true,
		}, "", os.Remove)
		if data, err := os.ReadFile(localSentinel); err != nil || string(data) != "outside-log" {
			t.Fatalf("cleanUpdateLog 绝不可穿越目录联接删除外部文件：data=%q err=%v", string(data), err)
		}
	})
}

func TestEstimateUserDataBytesBoundedAndSkipsReparsePoints(t *testing.T) {
	base := t.TempDir()
	roaming := filepath.Join(base, "Roaming")
	local := filepath.Join(base, "Local")
	localTemp := filepath.Join(local, "Temp")
	adminTemp := filepath.Join(base, "AdminTemp")
	external := filepath.Join(base, "ExternalBig")

	fontsDir := filepath.Join(roaming, AppDataDirName, "fonts")
	localDir := filepath.Join(local, AppDataDirName)
	for _, d := range []string{fontsDir, localDir, localTemp, adminTemp, external} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	for path, size := range map[string]int{
		filepath.Join(fontsDir, "font.woff2"):                     4000,
		filepath.Join(roaming, AppDataDirName, "annotations.json"): 1200,
		filepath.Join(localDir, updateLogFileName):                800,
		filepath.Join(localDir, "unrelated-user-file.bin"):        9999,
		filepath.Join(localTemp, updateLogFallbackFileName):       300,
		filepath.Join(adminTemp, updateLogFallbackFileName):       7777,
		filepath.Join(external, "huge.bin"):                       50000,
	} {
		if err := os.WriteFile(path, make([]byte, size), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// 尝试挂接外部目录联接，估算器必须跳过该联接。
	junction := filepath.Join(roaming, AppDataDirName, "linked_ext")
	_ = exec.Command("cmd.exe", "/c", "mklink", "/J", junction, external).Run()

	// 1. 同账号估算：包含 Roaming + update.log + 归属 Temp 日志，但不计入 LocalAppData\Foolscap 内无关文件或外部联接。
	sameUser := InitiatingUser{
		SameAccount:     true,
		AppDataDir:      roaming,
		LocalAppDataDir: local,
		Resolved:        true,
	}
	roots := userDataEstimateTargets(sameUser, localTemp)
	got := estimateUserDataBytesInDirs(roots, maxUserDataScanEntries, maxUserDataScanDepth)
	const want uint64 = 4000 + 1200 + 800 + 300
	if got != want {
		t.Fatalf("estimateUserDataBytesInDirs(same) = %d, want %d（不得计入 Local 无关文件或外部联接）", got, want)
	}

	// 2. 跨账号估算：绝不计入管理员的 adminTemp\foolscap-update.log。
	crossUser := InitiatingUser{
		SameAccount:     false,
		AppDataDir:      roaming,
		LocalAppDataDir: local,
		Resolved:        true,
	}
	crossRoots := userDataEstimateTargets(crossUser, adminTemp)
	gotCross := estimateUserDataBytesInDirs(crossRoots, maxUserDataScanEntries, maxUserDataScanDepth)
	if gotCross != want {
		t.Fatalf("estimateUserDataBytesInDirs(cross) = %d, want %d（不得计入管理员 Temp 日志）", gotCross, want)
	}

	// 3. 验证条目数上限与深度上限可阻止失控遍历。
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

// TestInstallRemovesUnselectedOptions 覆盖重新安装时取消勾选：交互安装应移除旧设置并还原原默认程序，静默安装应原样保留。
func TestInstallRemovesUnselectedOptions(t *testing.T) {
	const txtKey = `Software\Classes\.txt`
	for _, tc := range []struct {
		name             string
		removeUnselected bool
	}{
		{name: "交互安装移除未勾选项", removeUnselected: true},
		{name: "静默安装保留原有设置", removeUnselected: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			installDir := filepath.Join(tmp, "Foolscap")
			desktopLnk := filepath.Join(tmp, AppName+".lnk")
			store := newMemRegStore()
			if err := store.setString(regHKLM, txtKey, "", "txtfilelegacy"); err != nil {
				t.Fatal(err)
			}
			notifyCount := 0
			deps := installDeps{
				isAppRunning:   func() bool { return false },
				ensureWebView2: func(func(string)) error { return nil },
				reg:            store,
				notifyShell:    func() { notifyCount++ },
				createShortcut: func(lnkPath, _, _, _, _ string) error { return os.WriteFile(lnkPath, []byte("lnk"), 0o644) },
				startMenuPaths: func() []string { return []string{filepath.Join(tmp, "startmenu.lnk")} },
				desktopPaths:   func() []string { return []string{desktopLnk} },
			}
			install := func(opts InstallOptions) {
				t.Helper()
				opts.InstallDir = installDir
				if err := performInstallWith(opts, []byte("app"), []byte("uninst"), nil, deps); err != nil {
					t.Fatalf("安装失败：%v", err)
				}
			}
			install(InstallOptions{DesktopShortcut: true, RegisterOpenWith: true, SetDefaultApp: true})
			if got, _ := store.getString(regHKLM, txtKey, ""); got != ProgID {
				t.Fatalf("首次安装后 .txt 默认程序 = %q, want %q", got, ProgID)
			}

			notifyBefore := notifyCount
			install(InstallOptions{RemoveUnselected: tc.removeUnselected})
			if notifyCount <= notifyBefore {
				t.Fatal("重新安装后应通知系统刷新文件关联")
			}

			wantKept := !tc.removeUnselected
			if _, err := os.Stat(desktopLnk); (err == nil) != wantKept {
				t.Fatalf("桌面快捷方式保留状态错误：want=%v err=%v", wantKept, err)
			}
			for _, key := range []string{openWithAppKeyPath + `\shell\open\command`, progIDKeyPath + `\shell\open\command`} {
				if got, _ := store.getString(regHKLM, key, ""); (got != "") != wantKept {
					t.Fatalf("%s 保留状态错误：want=%v got=%q", key, wantKept, got)
				}
			}
			wantDefault := ProgID
			if tc.removeUnselected {
				wantDefault = "txtfilelegacy"
			}
			if got, _ := store.getString(regHKLM, txtKey, ""); got != wantDefault {
				t.Fatalf(".txt 默认程序 = %q, want %q", got, wantDefault)
			}

			// 既有关联已经全部清理后再次交互重装（同样未勾选），不应再触发多余的关联刷新通知。
			if tc.removeUnselected {
				notifyAfterClear := notifyCount
				install(InstallOptions{RemoveUnselected: true})
				if notifyCount != notifyAfterClear {
					t.Fatalf("既有关联已不存在时不应再次刷新关联：before=%d after=%d", notifyAfterClear, notifyCount)
				}
			}
		})
	}

	t.Run("全新交互安装未勾选打开方式与默认程序时不触发多余关联刷新", func(t *testing.T) {
		tmp := t.TempDir()
		installDir := filepath.Join(tmp, "Foolscap")
		store := newMemRegStore()
		notifyCount := 0
		deps := installDeps{
			isAppRunning:   func() bool { return false },
			ensureWebView2: func(func(string)) error { return nil },
			reg:            store,
			notifyShell:    func() { notifyCount++ },
			createShortcut: func(lnkPath, _, _, _, _ string) error { return os.WriteFile(lnkPath, []byte("lnk"), 0o644) },
			startMenuPaths: func() []string { return []string{filepath.Join(tmp, "startmenu.lnk")} },
			desktopPaths:   func() []string { return []string{filepath.Join(tmp, AppName+".lnk")} },
		}
		if err := performInstallWith(InstallOptions{
			InstallDir:       installDir,
			DesktopShortcut:  true,
			RegisterOpenWith: false,
			SetDefaultApp:    false,
			RemoveUnselected: true,
		}, []byte("app"), []byte("uninst"), nil, deps); err != nil {
			t.Fatalf("全新安装失败：%v", err)
		}
		if notifyCount != 0 {
			t.Fatalf("全新安装未注册也未移除任何关联时不应调用 notifyShell，实际调用 %d 次", notifyCount)
		}

		// 仅残留单个后缀默认关联备份时，RemoveUnselected 仍应准确识别清理并通知刷新。
		if err := store.setString(regHKLM, txtKey, defaultBackupValueName, "txtfile"); err != nil {
			t.Fatal(err)
		}
		if err := performInstallWith(InstallOptions{
			InstallDir:       installDir,
			RemoveUnselected: true,
		}, []byte("app"), []byte("uninst"), nil, deps); err != nil {
			t.Fatalf("清理残留备份失败：%v", err)
		}
		if notifyCount != 1 {
			t.Fatalf("清理残留默认关联备份后应通知刷新 1 次，实际 %d 次", notifyCount)
		}
		if _, err := store.getString(regHKLM, txtKey, defaultBackupValueName); !isRegNotExist(err) {
			t.Fatalf("残留默认关联备份应已被清理，err=%v", err)
		}
	})
}
