//go:build windows

// 本文件针对安装目录 NTFS 受保护 DACL 加固（Issue #1）与跨账号 UAC 发起用户识别（Issue #2）进行单元测试。
package setup

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	sidLocalSystem        = "S-1-5-18"
	sidBuiltinAdmins      = "S-1-5-32-544"
	sidBuiltinUsers       = "S-1-5-32-545"
	sidAuthenticatedUsers = "S-1-5-11"

	expectedUsersReadExecuteMask windows.ACCESS_MASK = 0x001200A9
	expectedFullControlMask      windows.ACCESS_MASK = 0x001F01FF // FILE_ALL_ACCESS
	fileDeleteChildBit           windows.ACCESS_MASK = 0x00000040 // FILE_DELETE_CHILD

	// forbiddenUsersWriteOrDeleteBits 涵盖普通用户绝不应拥有的写入、创建、删除与改权位。
	forbiddenUsersWriteOrDeleteBits windows.ACCESS_MASK = windows.FILE_WRITE_DATA |
		windows.FILE_APPEND_DATA |
		windows.FILE_WRITE_EA |
		fileDeleteChildBit |
		windows.FILE_WRITE_ATTRIBUTES |
		windows.DELETE |
		windows.WRITE_DAC |
		windows.WRITE_OWNER |
		windows.GENERIC_WRITE |
		windows.GENERIC_ALL
)

type parsedACE struct {
	aceType  uint8
	aceFlags uint8
	mask     windows.ACCESS_MASK
	sid      string
}

func inspectObjectDACL(t *testing.T, path string) (windows.SECURITY_DESCRIPTOR_CONTROL, []parsedACE) {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo(%q) 失败：%v", path, err)
	}
	if sd == nil {
		t.Fatalf("GetNamedSecurityInfo(%q) 返回空安全描述符", path)
	}
	control, _, err := sd.Control()
	if err != nil {
		t.Fatalf("读取 %q 安全描述符控制位失败：%v", path, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatalf("读取 %q DACL 失败：%v", path, err)
	}
	if dacl == nil {
		t.Fatalf("%q 的 DACL 为空", path)
	}

	aces := make([]parsedACE, 0, dacl.AceCount)
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			t.Fatalf("GetAce(%q, %d) 失败：%v", path, i, err)
		}
		sidPtr := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		aces = append(aces, parsedACE{
			aceType:  ace.Header.AceType,
			aceFlags: ace.Header.AceFlags,
			mask:     ace.Mask,
			sid:      sidPtr.String(),
		})
	}
	return control, aces
}

// resetUnprotectedDACLForTest 解除受保护 DACL 并恢复继承，使非提权测试进程在 t.TempDir() 清理阶段可正常删除临时目录。
func resetUnprotectedDACLForTest(paths ...string) {
	sd, err := windows.SecurityDescriptorFromString("D:")
	if err != nil {
		return
	}
	emptyDACL, _, err := sd.DACL()
	if err != nil {
		return
	}
	for _, p := range paths {
		if strings.TrimSpace(p) == "" {
			continue
		}
		_ = windows.SetNamedSecurityInfo(
			p,
			windows.SE_FILE_OBJECT,
			windows.DACL_SECURITY_INFORMATION|windows.UNPROTECTED_DACL_SECURITY_INFORMATION,
			nil,
			nil,
			emptyDACL,
			nil,
		)
	}
}

func assertHardenedACEs(t *testing.T, path string, wantInheritFlags uint8) {
	t.Helper()
	control, aces := inspectObjectDACL(t, path)
	if (control & windows.SE_DACL_PROTECTED) == 0 {
		t.Fatalf("%q 未设置 SE_DACL_PROTECTED（control=0x%04X）", path, control)
	}

	found := make(map[string]parsedACE, len(aces))
	for _, a := range aces {
		if a.aceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			t.Fatalf("%q 含非预期的 ACE 类型 %d", path, a.aceType)
		}
		if (a.aceFlags & windows.INHERITED_ACE) != 0 {
			t.Fatalf("%q 不应包含继承 ACE（SID=%s, flags=0x%02X）", path, a.sid, a.aceFlags)
		}
		if a.sid == sidAuthenticatedUsers {
			t.Fatalf("%q 仍保留 Authenticated Users(%s) 权限，加固未生效", path, sidAuthenticatedUsers)
		}
		found[a.sid] = a
	}

	if len(found) != 3 {
		t.Fatalf("%q 预期仅有 SY/BA/BU 三条 ACE，实际为：%#v", path, aces)
	}

	for _, adminLikeSID := range []string{sidLocalSystem, sidBuiltinAdmins} {
		ace, ok := found[adminLikeSID]
		if !ok {
			t.Fatalf("%q 缺少 %s 的 ACE", path, adminLikeSID)
		}
		if ace.mask != expectedFullControlMask && (ace.mask&windows.GENERIC_ALL) == 0 {
			t.Fatalf("%q 上 %s 掩码 = 0x%08X，预期为完全控制 0x%08X", path, adminLikeSID, ace.mask, expectedFullControlMask)
		}
		if (ace.aceFlags & (windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE)) != wantInheritFlags {
			t.Fatalf("%q 上 %s 继承位 = 0x%02X，want 0x%02X", path, adminLikeSID, ace.aceFlags, wantInheritFlags)
		}
	}

	usersACE, ok := found[sidBuiltinUsers]
	if !ok {
		t.Fatalf("%q 缺少 Builtin Users(%s) 的 ACE", path, sidBuiltinUsers)
	}
	if usersACE.mask != expectedUsersReadExecuteMask {
		t.Fatalf("%q 上 Users 掩码 = 0x%08X，want 仅读执行 0x%08X", path, usersACE.mask, expectedUsersReadExecuteMask)
	}
	if (usersACE.mask & forbiddenUsersWriteOrDeleteBits) != 0 {
		t.Fatalf("%q 上 Users 含危险写入/删除位：0x%08X", path, usersACE.mask&forbiddenUsersWriteOrDeleteBits)
	}
	if (usersACE.aceFlags & (windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE)) != wantInheritFlags {
		t.Fatalf("%q 上 Users 继承位 = 0x%02X，want 0x%02X", path, usersACE.aceFlags, wantInheritFlags)
	}
}

func TestHardenInstallPermissionsAndMaterializeExistingNonAppACLs(t *testing.T) {
	baseTmp := t.TempDir()
	// 模拟非系统盘根目录（如 D:\）：显式向子项继承 Authenticated Users:(M) 与当前用户完全控制。
	simRoot := filepath.Join(baseTmp, "NonSysDrive")
	if err := os.MkdirAll(simRoot, 0o755); err != nil {
		t.Fatal(err)
	}

	curSID := queryCurrentProcessSID()
	if curSID == "" {
		t.Fatalf("无法获取当前进程用户 SID")
	}
	simRootSDDL := "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + curSID + ")(A;OICI;0x1301bf;;;AU)"
	simSD, err := windows.SecurityDescriptorFromString(simRootSDDL)
	if err != nil {
		t.Fatalf("构造模拟非系统盘安全描述符失败：%v", err)
	}
	simDACL, _, err := simSD.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(
		simRoot,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		simDACL,
		nil,
	); err != nil {
		t.Fatalf("设置模拟根目录 DACL 失败：%v", err)
	}

	installDir := filepath.Join(simRoot, CompanyName)
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		t.Fatal(err)
	}

	userNote := filepath.Join(installDir, "user_note.txt")
	userSubDir := filepath.Join(installDir, "my_docs")
	nestedNote := filepath.Join(userSubDir, "draft.md")
	exePath := filepath.Join(installDir, ExeName)
	uninstPath := filepath.Join(installDir, UninstallExeName)
	stagingTmp := filepath.Join(installDir, setupTempFilePrefix+"12345")
	dotTmp := filepath.Join(installDir, "payload.tmp")

	if err := os.MkdirAll(userSubDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []struct {
		path string
		body string
	}{
		{userNote, "existing user note"},
		{nestedNote, "nested user draft"},
		{exePath, "app binary"},
		{uninstPath, "uninst binary"},
		{stagingTmp, "staging"},
		{dotTmp, "tmp"},
	} {
		if err := os.WriteFile(f.path, []byte(f.body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// 无论测试通过与否，在 t.TempDir() 删除前先解除受保护只读 DACL，避免非提权测试进程清理目录时拒绝访问。
	t.Cleanup(func() {
		resetUnprotectedDACLForTest(simRoot, installDir, exePath, uninstPath, userNote, userSubDir, nestedNote, stagingTmp, dotTmp)
	})

	// 1. 加固前先固化已存在的非稿纸条目权限。
	if err := MaterializeExistingNonAppACLs(installDir); err != nil {
		t.Fatalf("MaterializeExistingNonAppACLs 失败：%v", err)
	}

	// 验证 .tmp 与 staging 文件未被固化为受保护独立 ACL（依然可继承目录策略）。
	for _, skipped := range []string{exePath, uninstPath, stagingTmp, dotTmp} {
		ctrl, _ := inspectObjectDACL(t, skipped)
		if (ctrl & windows.SE_DACL_PROTECTED) != 0 {
			t.Fatalf("稿纸管理或临时条目 %q 不应被 MaterializeExistingNonAppACLs 固化保护", skipped)
		}
	}

	// 2. 对安装目录及两个可执行文件应用受保护 DACL。
	if err := HardenInstallPermissions(installDir, exePath, uninstPath); err != nil {
		t.Fatalf("HardenInstallPermissions 失败：%v", err)
	}

	// 3. 验证目录与两个二进制文件的精确 DACL。
	assertHardenedACEs(t, installDir, windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE)
	assertHardenedACEs(t, exePath, 0)
	assertHardenedACEs(t, uninstPath, 0)

	// 4. 验证已有用户文件与子目录保留原有写权限（包含 Authenticated Users Modify 与当前用户完全控制）。
	noteCtrl, noteACEs := inspectObjectDACL(t, userNote)
	if (noteCtrl & windows.SE_DACL_PROTECTED) == 0 {
		t.Fatalf("已有用户文件 %q 应设置 SE_DACL_PROTECTED 以保留原权限", userNote)
	}
	hasUserWrite := false
	hasAuthUserModify := false
	for _, a := range noteACEs {
		if (a.aceFlags & windows.INHERITED_ACE) != 0 {
			t.Fatalf("固化后的 %q 不应残留 INHERITED_ACE 标志：%#v", userNote, a)
		}
		if a.sid == curSID && (a.mask&windows.FILE_WRITE_DATA) != 0 {
			hasUserWrite = true
		}
		if a.sid == sidAuthenticatedUsers && (a.mask&windows.FILE_WRITE_DATA) != 0 {
			hasAuthUserModify = true
		}
	}
	if !hasUserWrite || !hasAuthUserModify {
		t.Fatalf("已有用户文件 %q 丢失原有写权限：hasUserWrite=%v, hasAuthUserModify=%v, aces=%#v",
			userNote, hasUserWrite, hasAuthUserModify, noteACEs)
	}

	// 验证实际可写性：已有 user_note.txt 和 user_sub/draft.md 仍可写入修改。
	if err := os.WriteFile(userNote, []byte("updated by user"), 0o644); err != nil {
		t.Fatalf("目录加固后已有 user_note.txt 无法继续写入：%v", err)
	}
	if err := os.WriteFile(nestedNote, []byte("updated nested draft"), 0o644); err != nil {
		t.Fatalf("目录加固后已有子目录文件无法继续写入：%v", err)
	}

	// 非管理员进程下进一步实测 NTFS 拦截：不能覆写、删除程序文件，也不能在安装目录新建恶意文件。
	if !windows.GetCurrentProcessToken().IsElevated() {
		if err := os.WriteFile(exePath, []byte("tampered"), 0o644); err == nil {
			t.Fatalf("非提权进程竟能覆写受保护的 %s", exePath)
		}
		if err := os.WriteFile(uninstPath, []byte("tampered"), 0o644); err == nil {
			t.Fatalf("非提权进程竟能覆写受保护的 %s", uninstPath)
		}
		if err := os.Remove(exePath); err == nil {
			t.Fatalf("非提权进程竟能删除受保护的 %s", exePath)
		}
		if err := os.WriteFile(filepath.Join(installDir, "hijack.dll"), []byte("evil"), 0o644); err == nil {
			t.Fatalf("非提权进程竟能在受保护的安装目录创建新文件")
		}
	}

	// 5. 二次重装调用 MaterializeExistingNonAppACLs 应幂等成功且不破坏 user_note.txt 权限。
	if err := MaterializeExistingNonAppACLs(installDir); err != nil {
		t.Fatalf("重复调用 MaterializeExistingNonAppACLs 失败：%v", err)
	}
	if err := os.WriteFile(userNote, []byte("still writable"), 0o644); err != nil {
		t.Fatalf("重复固化后 user_note.txt 写权限丢失：%v", err)
	}
}

func TestMaterializeExistingNonAppACLsNonExistentDir(t *testing.T) {
	missingDir := filepath.Join(t.TempDir(), "DoesNotExist")
	if err := MaterializeExistingNonAppACLs(missingDir); err != nil {
		t.Fatalf("不存在的目录应安全返回 nil，实际返回：%v", err)
	}
}

func TestResolveInitiatingUserScenarios(t *testing.T) {
	const (
		adminSID = "S-1-5-21-1000-2000-3000-500"
		aliceSID = "S-1-5-21-1000-2000-3000-1001"
	)

	tmp := t.TempDir()
	adminAppData := filepath.Join(tmp, "Admin", "AppData", "Roaming")
	aliceAppData := filepath.Join(tmp, "Alice", "AppData", "Roaming")
	if err := os.MkdirAll(adminAppData, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(aliceAppData, 0o755); err != nil {
		t.Fatal(err)
	}

	t.Run("同账号管理员（Shell SID 与进程 SID 相同）", func(t *testing.T) {
		got := resolveInitiatingUserWith(userResolveDeps{
			currentTokenSID:      func() string { return adminSID },
			isElevated:           func() bool { return true },
			currentUserConfigDir: func() (string, error) { return adminAppData, nil },
			findShellUser:        func() (*shellUserHandle, error) { return &shellUserHandle{sid: adminSID}, nil },
			knownRoamingAppData:  func(windows.Token) (string, error) { return "", errors.New("not called") },
			tokenProfileDir:      func(windows.Token) (string, error) { return "", errors.New("not called") },
			profileListAppData:   func(string) (string, error) { return "", errors.New("not called") },
			wtsSessionSID:        func() (string, error) { return "", nil },
			statDir:              isExistingDir,
		})
		if !got.SameAccount || !got.Resolved || got.SID != adminSID || !samePath(got.AppDataDir, adminAppData) {
			t.Fatalf("同账号解析异常：%+v", got)
		}
	})

	t.Run("跨账号提权回退 ProfileList 成功定位原用户 AppData", func(t *testing.T) {
		got := resolveInitiatingUserWith(userResolveDeps{
			currentTokenSID:      func() string { return adminSID },
			isElevated:           func() bool { return true },
			currentUserConfigDir: func() (string, error) { return adminAppData, nil },
			findShellUser: func() (*shellUserHandle, error) {
				return &shellUserHandle{sid: aliceSID, token: 0}, nil
			},
			knownRoamingAppData: func(windows.Token) (string, error) { return "", errors.New("unavailable") },
			tokenProfileDir:     func(windows.Token) (string, error) { return "", errors.New("unavailable") },
			profileListAppData:  func(sid string) (string, error) { return aliceAppData, nil },
			wtsSessionSID:       func() (string, error) { return "", nil },
			statDir:             isExistingDir,
		})
		if got.SameAccount || !got.Resolved || got.SID != aliceSID || !samePath(got.AppDataDir, aliceAppData) {
			t.Fatalf("跨账号通过 ProfileList 解析异常：%+v", got)
		}
	})

	t.Run("跨账号提权 KnownFolder 失败时回退令牌用户目录", func(t *testing.T) {
		got := resolveCrossAccountUser(aliceSID, windows.Token(1), adminAppData, userResolveDeps{
			knownRoamingAppData: func(windows.Token) (string, error) { return "", errors.New("denied") },
			tokenProfileDir:     func(windows.Token) (string, error) { return filepath.Join(tmp, "Alice"), nil },
			profileListAppData:  func(string) (string, error) { return "", errors.New("unused") },
			statDir:             isExistingDir,
		})
		if got.SameAccount || !got.Resolved || got.SID != aliceSID || !samePath(got.AppDataDir, aliceAppData) {
			t.Fatalf("跨账号回退令牌用户目录解析异常：%+v", got)
		}
	})

	t.Run("跨账号提权通过 Shell Token KnownFolder 优先定位原用户 AppData", func(t *testing.T) {
		profileCalled := false
		// 构造跨账号解析的直接测试（不触发真实 CloseHandle）。
		got := resolveCrossAccountUser(aliceSID, windows.Token(1), adminAppData, userResolveDeps{
			knownRoamingAppData: func(tok windows.Token) (string, error) {
				if tok != windows.Token(1) {
					t.Errorf("预期传入 shellToken，实际 = %v", tok)
				}
				return aliceAppData, nil
			},
			tokenProfileDir: func(windows.Token) (string, error) { return "", errors.New("unused") },
			profileListAppData: func(string) (string, error) {
				profileCalled = true
				return "", errors.New("unused")
			},
			statDir: isExistingDir,
		})
		if got.SameAccount || !got.Resolved || got.SID != aliceSID || !samePath(got.AppDataDir, aliceAppData) {
			t.Fatalf("跨账号 KnownFolder 解析异常：%+v", got)
		}
		if profileCalled {
			t.Fatalf("KnownFolder 已解析成功时不应继续回退读取 ProfileList")
		}
	})

	t.Run("跨账号提权目录缺失或误指管理员目录时绝不回退到管理员 AppData", func(t *testing.T) {
		missingDir := filepath.Join(tmp, "Ghost", "AppData", "Roaming")
		got := resolveCrossAccountUser(aliceSID, windows.Token(1), adminAppData, userResolveDeps{
			// 模拟错误地返回了管理员目录，必须被拦截。
			knownRoamingAppData: func(windows.Token) (string, error) { return adminAppData, nil },
			tokenProfileDir:     func(windows.Token) (string, error) { return filepath.Join(tmp, "Admin"), nil },
			// 模拟 ProfileList 指向不存在的目录。
			profileListAppData: func(string) (string, error) { return missingDir, nil },
			statDir:            isExistingDir,
		})
		if got.SameAccount || got.Resolved || got.SID != aliceSID || got.AppDataDir != "" {
			t.Fatalf("跨账号无法定位时应返回 Resolved=false 且空 AppDataDir，实际：%+v", got)
		}
	})

	t.Run("无 Explorer 且未提权时视为同账号", func(t *testing.T) {
		got := resolveInitiatingUserWith(userResolveDeps{
			currentTokenSID:      func() string { return aliceSID },
			isElevated:           func() bool { return false },
			currentUserConfigDir: func() (string, error) { return aliceAppData, nil },
			findShellUser:        func() (*shellUserHandle, error) { return nil, os.ErrNotExist },
			wtsSessionSID:        func() (string, error) { return "", os.ErrNotExist },
			statDir:              isExistingDir,
		})
		if !got.SameAccount || !got.Resolved || got.SID != aliceSID || !samePath(got.AppDataDir, aliceAppData) {
			t.Fatalf("未提权无 Explorer 场景解析异常：%+v", got)
		}
	})

	t.Run("无 Explorer 且已提权时通过 WTS 识别不同账号", func(t *testing.T) {
		got := resolveInitiatingUserWith(userResolveDeps{
			currentTokenSID:      func() string { return adminSID },
			isElevated:           func() bool { return true },
			currentUserConfigDir: func() (string, error) { return adminAppData, nil },
			findShellUser:        func() (*shellUserHandle, error) { return nil, os.ErrNotExist },
			profileListAppData:   func(sid string) (string, error) { return aliceAppData, nil },
			wtsSessionSID:        func() (string, error) { return aliceSID, nil },
			statDir:              isExistingDir,
		})
		if got.SameAccount || !got.Resolved || got.SID != aliceSID || !samePath(got.AppDataDir, aliceAppData) {
			t.Fatalf("无 Explorer 但 WTS 命中异账号时解析异常：%+v", got)
		}
	})

	t.Run("无 Explorer 且已提权时通过 WTS 确认同账号", func(t *testing.T) {
		got := resolveInitiatingUserWith(userResolveDeps{
			currentTokenSID:      func() string { return adminSID },
			isElevated:           func() bool { return true },
			currentUserConfigDir: func() (string, error) { return adminAppData, nil },
			findShellUser:        func() (*shellUserHandle, error) { return nil, os.ErrNotExist },
			wtsSessionSID:        func() (string, error) { return adminSID, nil },
			statDir:              isExistingDir,
		})
		if !got.SameAccount || !got.Resolved || got.SID != adminSID || !samePath(got.AppDataDir, adminAppData) {
			t.Fatalf("无 Explorer 但 WTS 确认同账号时解析异常：%+v", got)
		}
	})

	t.Run("无 Explorer 且已提权且 WTS 未知时保守返回未解析", func(t *testing.T) {
		got := resolveInitiatingUserWith(userResolveDeps{
			currentTokenSID:      func() string { return adminSID },
			isElevated:           func() bool { return true },
			currentUserConfigDir: func() (string, error) { return adminAppData, nil },
			findShellUser:        func() (*shellUserHandle, error) { return nil, os.ErrNotExist },
			wtsSessionSID:        func() (string, error) { return "", os.ErrNotExist },
			statDir:              isExistingDir,
		})
		if got.SameAccount || got.Resolved || got.AppDataDir != "" {
			t.Fatalf("无头提权未知会话应保守返回 Resolved=false 且不暴露管理员目录，实际：%+v", got)
		}
	})

	t.Run("注入包级 resolveInitiatingUserFn 可生效", func(t *testing.T) {
		orig := resolveInitiatingUserFn
		t.Cleanup(func() { resolveInitiatingUserFn = orig })

		want := InitiatingUser{SameAccount: false, SID: aliceSID, AppDataDir: aliceAppData, Resolved: true}
		resolveInitiatingUserFn = func() InitiatingUser { return want }
		if got := ResolveInitiatingUser(); got != want {
			t.Fatalf("ResolveInitiatingUser() = %+v, want %+v", got, want)
		}
	})

	t.Run("真实宿主机默认探测与 ProfileList 展开结果合理", func(t *testing.T) {
		got := ResolveInitiatingUser()
		if !got.SameAccount || !got.Resolved || got.SID == "" || got.AppDataDir == "" {
			t.Fatalf("当前常规桌面会话默认探测异常：%+v", got)
		}
		expanded, err := expandProfilePath(`%SystemDrive%\Users\Alice`)
		if err != nil || strings.Contains(expanded, "%") || !filepath.IsAbs(expanded) {
			t.Fatalf("expandProfilePath 展开异常：expanded=%q, err=%v", expanded, err)
		}
		if profAppData, err := queryProfileListRoamingAppData(got.SID); err != nil || !isExistingDir(profAppData) {
			t.Fatalf("queryProfileListRoamingAppData(%s) = %q, err=%v", got.SID, profAppData, err)
		}
	})
}

func TestOpenInitiatingUserKey(t *testing.T) {
	const aliceSID = "S-1-5-21-1000-2000-3000-1001"
	const relPath = `Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.txt\UserChoice`

	t.Run("SameAccount 为 true 时打开 HKCU", func(t *testing.T) {
		origOpen := openRegKeyFn
		t.Cleanup(func() { openRegKeyFn = origOpen })

		var gotRoot registry.Key
		var gotPath string
		var gotAccess uint32
		openRegKeyFn = func(k registry.Key, path string, access uint32) (registry.Key, error) {
			gotRoot, gotPath, gotAccess = k, path, access
			return 0, nil
		}

		if _, err := OpenInitiatingUserKey(InitiatingUser{SameAccount: true, SID: aliceSID}, relPath, registry.QUERY_VALUE); err != nil {
			t.Fatalf("OpenInitiatingUserKey 返回错误：%v", err)
		}
		if gotRoot != registry.CURRENT_USER || gotPath != relPath || gotAccess != registry.QUERY_VALUE {
			t.Fatalf("got (%v, %q, 0x%X), want (HKCU, %q, QUERY_VALUE)", gotRoot, gotPath, gotAccess, relPath)
		}
	})

	t.Run("跨账号有 SID 时打开 HKEY_USERS\\<SID> 而不打开 HKCU", func(t *testing.T) {
		origOpen := openRegKeyFn
		t.Cleanup(func() { openRegKeyFn = origOpen })

		var gotRoot registry.Key
		var gotPath string
		openRegKeyFn = func(k registry.Key, path string, access uint32) (registry.Key, error) {
			gotRoot, gotPath = k, path
			return 0, nil
		}

		if _, err := OpenInitiatingUserKey(InitiatingUser{SameAccount: false, SID: aliceSID}, relPath, registry.QUERY_VALUE); err != nil {
			t.Fatalf("OpenInitiatingUserKey 返回错误：%v", err)
		}
		wantPath := aliceSID + `\` + relPath
		if gotRoot != registry.USERS || gotPath != wantPath {
			t.Fatalf("got (%v, %q), want (HKU, %q)", gotRoot, gotPath, wantPath)
		}
	})

	t.Run("跨账号无 SID 时返回错误且绝不回退 HKCU", func(t *testing.T) {
		origOpen := openRegKeyFn
		t.Cleanup(func() { openRegKeyFn = origOpen })

		called := false
		openRegKeyFn = func(k registry.Key, path string, access uint32) (registry.Key, error) {
			called = true
			return 0, nil
		}

		_, err := OpenInitiatingUserKey(InitiatingUser{SameAccount: false, SID: ""}, relPath, registry.QUERY_VALUE)
		if !errors.Is(err, ErrInitiatingUserUnresolved) {
			t.Fatalf("预期返回 ErrInitiatingUserUnresolved，实际为：%v", err)
		}
		if called {
			t.Fatalf("跨账号未解析 SID 时绝不应调用 registry.OpenKey")
		}
	})

	t.Run("真实注册表跨账号使用已加载 SID 通过 HKEY_USERS 打开成功", func(t *testing.T) {
		curSID := queryCurrentProcessSID()
		if curSID == "" {
			t.Fatalf("无法获取当前进程 SID")
		}
		k, err := OpenInitiatingUserKey(
			InitiatingUser{SameAccount: false, SID: curSID},
			"Software",
			registry.QUERY_VALUE,
		)
		if err != nil {
			t.Fatalf("通过 HKEY_USERS\\%s\\Software 打开已加载用户配置单元失败：%v", curSID, err)
		}
		_ = k.Close()
	})

	t.Run("真实注册表跨账号不存在 SID 不得回退到存在的 HKCU\\Software", func(t *testing.T) {
		k, err := OpenInitiatingUserKey(
			InitiatingUser{SameAccount: false, SID: "S-1-5-21-0-0-0-999999"},
			"Software",
			registry.QUERY_VALUE,
		)
		if err == nil {
			_ = k.Close()
			t.Fatalf("跨账号不存在的 SID 竟成功打开键，怀疑误回退到 HKCU")
		}
	})
}
