//go:build windows

// 本文件识别跨账号 UAC（Over-the-Shoulder）场景下的实际交互发起用户，定位其 Roaming %AppData% 与注册表配置单元。
package setup

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	profileListRegKeyPrefix = `SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\`
	explorerExeName         = "explorer.exe"

	wtsCurrentServerHandle = 0
	wtsCurrentSession      = 0xFFFFFFFF
	wtsInfoUserName        = 5
	wtsInfoDomainName      = 7
)

var (
	modUser32                    = windows.NewLazySystemDLL("user32.dll")
	procGetShellWindow           = modUser32.NewProc("GetShellWindow")
	procGetWindowThreadProcessId = modUser32.NewProc("GetWindowThreadProcessId")

	modWtsapi32                     = windows.NewLazySystemDLL("wtsapi32.dll")
	procWTSQuerySessionInformationW = modWtsapi32.NewProc("WTSQuerySessionInformationW")
	procWTSFreeMemory               = modWtsapi32.NewProc("WTSFreeMemory")
)

// InitiatingUser 描述触发当前安装或卸载流程的实际交互账号信息。
type InitiatingUser struct {
	SameAccount     bool   // 当前进程令牌 SID 与交互桌面 Shell 用户 SID 一致时为 true
	SID             string // 交互用户 SID（同账号时为当前进程 SID）
	AppDataDir      string // 已验证的交互用户 Roaming %AppData% 路径（Resolved 为 true 时有效）
	LocalAppDataDir string // 已验证的交互用户 Local %LocalAppData% 路径（可选，存在时有效）
	Resolved        bool   // 是否已可靠解析并验证发起用户的 AppDataDir
}

// ErrInitiatingUserUnresolved 表示无法确定跨账号发起用户的注册表配置单元。
var ErrInitiatingUserUnresolved = errors.New("无法确定发起用户的注册表配置单元，已取消访问当前管理员 HKCU。")

// resolveInitiatingUserFn 允许单元测试注入跨账号场景，默认使用系统探测实现。
var resolveInitiatingUserFn = defaultResolveInitiatingUser

// openRegKeyFn 允许单元测试隔离并验证 OpenInitiatingUserKey 打开的根键与路径。
var openRegKeyFn = registry.OpenKey

type shellUserHandle struct {
	sid   string
	token windows.Token
}

func (h *shellUserHandle) close() {
	if h != nil && h.token != 0 {
		_ = h.token.Close()
		h.token = 0
	}
}

type userResolveDeps struct {
	currentTokenSID      func() string
	isElevated           func() bool
	currentUserConfigDir func() (string, error)
	currentLocalAppData  func() string
	findShellUser        func() (*shellUserHandle, error)
	knownRoamingAppData  func(token windows.Token) (string, error)
	knownLocalAppData    func(token windows.Token) (string, error)
	tokenProfileDir      func(token windows.Token) (string, error)
	profileListAppData   func(sid string) (string, error)
	wtsSessionSID        func() (string, error)
	statDir              func(path string) bool
}

// ResolveInitiatingUser 解析当前安装或卸载流程的实际交互发起账号与 Roaming %AppData% 目录。
func ResolveInitiatingUser() InitiatingUser {
	return resolveInitiatingUserFn()
}

// OpenInitiatingUserKey 打开指定发起用户对应的注册表子键；跨账号场景下访问 HKEY_USERS\<SID>，绝不误回退到管理员 HKCU。
func OpenInitiatingUserKey(user InitiatingUser, relPath string, access uint32) (registry.Key, error) {
	cleanedRel := strings.Trim(relPath, `\`)
	if user.SameAccount {
		return openRegKeyFn(registry.CURRENT_USER, cleanedRel, access)
	}
	sid := strings.TrimSpace(user.SID)
	if sid == "" {
		return 0, ErrInitiatingUserUnresolved
	}
	fullPath := sid
	if cleanedRel != "" {
		fullPath = sid + `\` + cleanedRel
	}
	return openRegKeyFn(registry.USERS, fullPath, access)
}

func defaultResolveInitiatingUser() InitiatingUser {
	return resolveInitiatingUserWith(defaultUserResolveDeps())
}

func defaultUserResolveDeps() userResolveDeps {
	return userResolveDeps{
		currentTokenSID:      queryCurrentProcessSID,
		isElevated:           func() bool { return windows.GetCurrentProcessToken().IsElevated() },
		currentUserConfigDir: os.UserConfigDir,
		currentLocalAppData:  detectCurrentLocalAppDataDir,
		findShellUser:        findInteractiveShellUser,
		knownRoamingAppData: func(token windows.Token) (string, error) {
			if token == 0 {
				return "", fmt.Errorf("无效的用户令牌")
			}
			return token.KnownFolderPath(windows.FOLDERID_RoamingAppData, 0)
		},
		knownLocalAppData: func(token windows.Token) (string, error) {
			if token == 0 {
				return "", fmt.Errorf("无效的用户令牌")
			}
			return token.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
		},
		tokenProfileDir: func(token windows.Token) (string, error) {
			if token == 0 {
				return "", fmt.Errorf("无效的用户令牌")
			}
			return token.GetUserProfileDirectory()
		},
		profileListAppData: queryProfileListRoamingAppData,
		wtsSessionSID:      queryWTSSessionUserSID,
		statDir:            isExistingDir,
	}
}

func detectCurrentLocalAppDataDir() string {
	if raw := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); raw != "" {
		return cleanInstallDir(raw)
	}
	if dir, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0); err == nil && strings.TrimSpace(dir) != "" {
		return cleanInstallDir(dir)
	}
	return ""
}

func resolveInitiatingUserWith(deps userResolveDeps) InitiatingUser {
	currentSID := strings.TrimSpace(deps.currentTokenSID())
	adminAppData := ""
	if cfgDir, err := deps.currentUserConfigDir(); err == nil {
		adminAppData = cleanInstallDir(cfgDir)
	}
	adminLocalAppData := ""
	if deps.currentLocalAppData != nil {
		adminLocalAppData = cleanInstallDir(deps.currentLocalAppData())
	} else if sibling := deriveSiblingLocalAppData(adminAppData); sibling != "" && deps.statDir != nil && deps.statDir(sibling) {
		adminLocalAppData = sibling
	}

	shellUser, err := deps.findShellUser()
	if err == nil && shellUser != nil {
		defer shellUser.close()
		shellSID := strings.TrimSpace(shellUser.sid)
		if shellSID != "" {
			if currentSID != "" && strings.EqualFold(shellSID, currentSID) {
				return InitiatingUser{
					SameAccount:     true,
					SID:             currentSID,
					AppDataDir:      adminAppData,
					LocalAppDataDir: adminLocalAppData,
					Resolved:        adminAppData != "",
				}
			}
			return resolveCrossAccountUser(shellSID, shellUser.token, adminAppData, deps)
		}
	}

	// 未找到交互桌面 Shell 时：未提权说明未发生跨账号 UAC，可安全视为当前账号。
	if !deps.isElevated() {
		return InitiatingUser{
			SameAccount:     true,
			SID:             currentSID,
			AppDataDir:      adminAppData,
			LocalAppDataDir: adminLocalAppData,
			Resolved:        adminAppData != "",
		}
	}

	// 已提权且无 Explorer（如无界面 SSH、自定义 Shell 或服务会话）：尝试通过 WTS 会话核实登录用户。
	if wtsSID, err := deps.wtsSessionSID(); err == nil {
		wtsSID = strings.TrimSpace(wtsSID)
		if wtsSID != "" {
			if currentSID != "" && strings.EqualFold(wtsSID, currentSID) {
				return InitiatingUser{
					SameAccount:     true,
					SID:             currentSID,
					AppDataDir:      adminAppData,
					LocalAppDataDir: adminLocalAppData,
					Resolved:        adminAppData != "",
				}
			}
			return resolveCrossAccountUser(wtsSID, 0, adminAppData, deps)
		}
	}

	// 无法可靠确认发起账号时保守返回未解析，严禁盲目回退到当前管理员目录。
	return InitiatingUser{
		SameAccount: false,
		SID:         "",
		AppDataDir:  "",
		Resolved:    false,
	}
}

func deriveSiblingLocalAppData(roamingDir string) string {
	cleaned := cleanInstallDir(roamingDir)
	if cleaned == "" || !strings.EqualFold(filepath.Base(cleaned), "Roaming") {
		return ""
	}
	parent := filepath.Dir(cleaned)
	if parent == "" || !strings.EqualFold(filepath.Base(parent), "AppData") {
		return ""
	}
	return cleanInstallDir(filepath.Join(parent, "Local"))
}

// resolveCrossAccountUser 按 KnownFolder → 用户配置目录 → ProfileList 顺序解析异账号 Roaming %AppData% 与 Local %LocalAppData%，
// 并强制校验目标目录真实存在且绝不与当前管理员目录相同。
func resolveCrossAccountUser(targetSID string, targetToken windows.Token, adminAppData string, deps userResolveDeps) InitiatingUser {
	adminLocalAppData := ""
	if deps.currentLocalAppData != nil {
		adminLocalAppData = cleanInstallDir(deps.currentLocalAppData())
	} else {
		adminLocalAppData = deriveSiblingLocalAppData(adminAppData)
	}

	resolveLocalDir := func(roamingDir string) string {
		tryLocal := func(raw string) string {
			dir := cleanInstallDir(raw)
			if dir == "" || strings.Contains(dir, "%") || !filepath.IsAbs(dir) || isVolumeRoot(dir) {
				return ""
			}
			if adminLocalAppData != "" && samePath(dir, adminLocalAppData) {
				return ""
			}
			if deps.statDir != nil && !deps.statDir(dir) {
				return ""
			}
			return dir
		}
		if targetToken != 0 && deps.knownLocalAppData != nil {
			if dir, err := deps.knownLocalAppData(targetToken); err == nil {
				if okDir := tryLocal(dir); okDir != "" {
					return okDir
				}
			}
		}
		if sibling := deriveSiblingLocalAppData(roamingDir); sibling != "" {
			return tryLocal(sibling)
		}
		return ""
	}

	tryCandidate := func(rawDir string) (InitiatingUser, bool) {
		dir := cleanInstallDir(rawDir)
		if dir == "" || strings.Contains(dir, "%") || !filepath.IsAbs(dir) {
			return InitiatingUser{}, false
		}
		if adminAppData != "" && samePath(dir, adminAppData) {
			return InitiatingUser{}, false
		}
		if !deps.statDir(dir) {
			return InitiatingUser{}, false
		}
		return InitiatingUser{
			SameAccount:     false,
			SID:             targetSID,
			AppDataDir:      dir,
			LocalAppDataDir: resolveLocalDir(dir),
			Resolved:        true,
		}, true
	}

	if targetToken != 0 {
		if dir, err := deps.knownRoamingAppData(targetToken); err == nil {
			if resolved, ok := tryCandidate(dir); ok {
				return resolved
			}
		}
		if profileDir, err := deps.tokenProfileDir(targetToken); err == nil && strings.TrimSpace(profileDir) != "" {
			if resolved, ok := tryCandidate(filepath.Join(profileDir, "AppData", "Roaming")); ok {
				return resolved
			}
		}
	}
	if dir, err := deps.profileListAppData(targetSID); err == nil {
		if resolved, ok := tryCandidate(dir); ok {
			return resolved
		}
	}

	return InitiatingUser{
		SameAccount: false,
		SID:         targetSID,
		AppDataDir:  "",
		Resolved:    false,
	}
}

func queryCurrentProcessSID() string {
	tu, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || tu == nil || tu.User.Sid == nil {
		return ""
	}
	return tu.User.Sid.String()
}

// findInteractiveShellUser 优先通过桌面 Shell 窗口定位当前会话的 explorer.exe 令牌，失败时回退扫描同会话进程快照。
func findInteractiveShellUser() (*shellUserHandle, error) {
	if hwnd, _, _ := procGetShellWindow.Call(); hwnd != 0 {
		var shellPID uint32
		_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&shellPID)))
		if shellPID != 0 {
			if user, err := openProcessTokenAndSID(shellPID); err == nil {
				return user, nil
			}
		}
	}

	var curSession uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &curSession); err != nil {
		return nil, err
	}

	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(snap)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return nil, err
	}

	for {
		exeName := windows.UTF16ToString(entry.ExeFile[:])
		if strings.EqualFold(exeName, explorerExeName) {
			var procSession uint32
			if err := windows.ProcessIdToSessionId(entry.ProcessID, &procSession); err == nil && procSession == curSession {
				if user, err := openProcessTokenAndSID(entry.ProcessID); err == nil {
					return user, nil
				}
			}
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return nil, os.ErrNotExist
}

func openProcessTokenAndSID(pid uint32) (*shellUserHandle, error) {
	procHandle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(procHandle)

	// 优先请求 SHGetKnownFolderPath 可能需要的 QUERY|IMPERSONATE|DUPLICATE，受限时降级为最小权限 TOKEN_QUERY。
	var token windows.Token
	if err := windows.OpenProcessToken(
		procHandle,
		windows.TOKEN_QUERY|windows.TOKEN_IMPERSONATE|windows.TOKEN_DUPLICATE,
		&token,
	); err != nil {
		if err2 := windows.OpenProcessToken(procHandle, windows.TOKEN_QUERY, &token); err2 != nil {
			return nil, err2
		}
	}

	tu, err := token.GetTokenUser()
	if err != nil || tu == nil || tu.User.Sid == nil {
		_ = token.Close()
		if err == nil {
			err = fmt.Errorf("令牌缺少有效用户 SID")
		}
		return nil, err
	}
	return &shellUserHandle{
		sid:   tu.User.Sid.String(),
		token: token,
	}, nil
}

// queryProfileListRoamingAppData 从 HKLM ProfileList 读取目标 SID 的用户目录并拼出 AppData\Roaming。
func queryProfileListRoamingAppData(sid string) (string, error) {
	trimmedSID := strings.TrimSpace(sid)
	if trimmedSID == "" {
		return "", fmt.Errorf("目标 SID 为空")
	}
	k, err := registry.OpenKey(
		registry.LOCAL_MACHINE,
		profileListRegKeyPrefix+trimmedSID,
		registry.QUERY_VALUE|registry.WOW64_64KEY,
	)
	if err != nil {
		return "", err
	}
	defer k.Close()

	rawProfile, _, err := k.GetStringValue("ProfileImagePath")
	if err != nil {
		return "", err
	}
	expanded, err := expandProfilePath(rawProfile)
	if err != nil || strings.TrimSpace(expanded) == "" {
		return "", fmt.Errorf("展开 ProfileImagePath 失败：%w", err)
	}
	return filepath.Join(expanded, "AppData", "Roaming"), nil
}

func expandProfilePath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if !strings.Contains(trimmed, "%") {
		return cleanInstallDir(trimmed), nil
	}
	src, err := windows.UTF16PtrFromString(trimmed)
	if err != nil {
		return "", err
	}
	n, err := windows.ExpandEnvironmentStrings(src, nil, 0)
	if err != nil || n == 0 {
		return "", err
	}
	buf := make([]uint16, n)
	n2, err := windows.ExpandEnvironmentStrings(src, &buf[0], n)
	if err != nil || n2 == 0 {
		return "", err
	}
	expanded := windows.UTF16ToString(buf)
	// 若当前精简环境缺少 SystemDrive 变量，按系统盘符兜底替换 %SystemDrive%。
	if strings.Contains(strings.ToLower(expanded), "%systemdrive%") {
		if sysDrive := strings.TrimRight(detectSystemDriveRoot(), `\`); sysDrive != "" {
			expanded = replaceASCIIFold(expanded, "%SystemDrive%", sysDrive)
		}
	}
	return cleanInstallDir(expanded), nil
}

func replaceASCIIFold(s, oldSub, newSub string) string {
	lowerS := strings.ToLower(s)
	lowerOld := strings.ToLower(oldSub)
	var b strings.Builder
	for {
		idx := strings.Index(lowerS, lowerOld)
		if idx < 0 {
			b.WriteString(s)
			return b.String()
		}
		b.WriteString(s[:idx])
		b.WriteString(newSub)
		s = s[idx+len(oldSub):]
		lowerS = lowerS[idx+len(oldSub):]
	}
}

func queryWTSSessionUserSID() (string, error) {
	userName, err := queryWTSString(wtsInfoUserName)
	if err != nil || userName == "" {
		return "", err
	}
	domainName, _ := queryWTSString(wtsInfoDomainName)
	account := userName
	if domainName != "" {
		account = domainName + `\` + userName
	}
	sid, _, _, err := windows.LookupSID("", account)
	if err != nil || sid == nil {
		return "", err
	}
	return sid.String(), nil
}

func queryWTSString(infoClass uint32) (string, error) {
	var buf *uint16
	var bytesReturned uint32
	r1, _, callErr := procWTSQuerySessionInformationW.Call(
		wtsCurrentServerHandle,
		wtsCurrentSession,
		uintptr(infoClass),
		uintptr(unsafe.Pointer(&buf)),
		uintptr(unsafe.Pointer(&bytesReturned)),
	)
	if r1 == 0 {
		return "", callErr
	}
	if buf == nil {
		return "", nil
	}
	defer procWTSFreeMemory.Call(uintptr(unsafe.Pointer(buf)))
	if bytesReturned == 0 {
		return "", nil
	}
	return strings.TrimSpace(windows.UTF16PtrToString(buf)), nil
}

func isExistingDir(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.IsDir()
}
