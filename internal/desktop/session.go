// 本文件实现多窗口会话管理、标签拖出交接草稿、崩溃遗留草稿回收、独立新窗口拉起与偏好启动模式读取。
package desktop

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

const (
	handoffsDirName        = "handoffs"
	orphanDraftPrefix      = "drafts_"
	flagNewWindow          = "--new-window"
	flagHandoffPrefix      = "--handoff="
	flagWinXPrefix         = "--win-x="
	flagWinYPrefix         = "--win-y="
	handoffTokenByteLen    = 16
	sessionIDByteLen       = 8
	tabModeMulti           = "multi"
	tabModeSingle          = "single"
	preferencesFileName    = "preferences.json"
	errEmptyHandoffDraft   = "拖出的文档草稿为空。"
	errSpawnWindowFailed   = "无法打开新的稿纸窗口。"
	errWriteHandoffFailed  = "无法准备新窗口草稿数据。"
)

var validHandoffTokenPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// WindowSessionInfo 描述当前窗口是否为副窗口、会话标识以及一次性拖出交接草稿。
type WindowSessionInfo struct {
	IsSecondary  bool   `json:"isSecondary"`
	SessionID    string `json:"sessionId"`
	HandoffDraft string `json:"handoffDraft"`
}

// SpawnDraftWindowRequest 表示将指定文档草稿拖出或拆分到新窗口时的请求参数。
type SpawnDraftWindowRequest struct {
	DraftJSON string `json:"draftJson"`
	ScreenX   int    `json:"screenX"`
	ScreenY   int    `json:"screenY"`
	HasPos    bool   `json:"hasPos"`
}

// LaunchOptions 表示从命令行解析出的多窗口启动标志、初始位置与文件路径。
type LaunchOptions struct {
	Paths        []string
	NewWindow    bool
	HandoffToken string
	HasWinPos    bool
	WinX         int
	WinY         int
}

// ParseLaunchOptions 解析桌面端命令行参数，提取多窗口标志、交接令牌、目标坐标与待打开文件路径。
func ParseLaunchOptions(args []string, workingDir string) LaunchOptions {
	var opts LaunchOptions
	var hasX, hasY bool
	var pathArgs []string

	for _, arg := range args {
		trimmed := strings.TrimSpace(arg)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		switch {
		case lower == flagNewWindow:
			opts.NewWindow = true
		case strings.HasPrefix(lower, flagHandoffPrefix):
			token := strings.TrimSpace(trimmed[len(flagHandoffPrefix):])
			if validHandoffTokenPattern.MatchString(token) {
				opts.HandoffToken = token
				opts.NewWindow = true
			}
		case strings.HasPrefix(lower, flagWinXPrefix):
			if val, err := strconv.Atoi(strings.TrimSpace(trimmed[len(flagWinXPrefix):])); err == nil {
				opts.WinX = val
				hasX = true
			}
		case strings.HasPrefix(lower, flagWinYPrefix):
			if val, err := strconv.Atoi(strings.TrimSpace(trimmed[len(flagWinYPrefix):])); err == nil {
				opts.WinY = val
				hasY = true
			}
		case strings.HasPrefix(trimmed, "-"):
			// 忽略其他未知选项开关，不将其当作文件路径。
		default:
			pathArgs = append(pathArgs, arg)
		}
	}

	opts.HasWinPos = hasX && hasY
	opts.Paths = ResolveCLIPaths(pathArgs, workingDir)
	return opts
}

// ReadSavedTabMode 在启动早期读取 preferences.json 中的标签页模式，缺失或损坏时回退为多标签模式。
func ReadSavedTabMode(dataDir string) string {
	baseDir := strings.TrimSpace(dataDir)
	if baseDir == "" {
		cfgDir, err := os.UserConfigDir()
		if err != nil {
			return tabModeMulti
		}
		baseDir = filepath.Join(cfgDir, appDataDirName)
	}
	raw, err := os.ReadFile(filepath.Join(baseDir, preferencesFileName))
	if err != nil || len(raw) == 0 {
		return tabModeMulti
	}
	var prefs struct {
		TabMode string `json:"tabMode"`
	}
	if err := json.Unmarshal(raw, &prefs); err != nil {
		return tabModeMulti
	}
	if strings.EqualFold(strings.TrimSpace(prefs.TabMode), tabModeSingle) {
		return tabModeSingle
	}
	return tabModeMulti
}

// NewAppWithLaunch 创建携带完整启动会话信息（副窗口标识、拖出交接令牌、窗口位置与前置激活标记）的 App 实例。
func NewAppWithLaunch(opts LaunchOptions, isSecondary bool, alreadyRunning bool) *App {
	app := NewApp(opts.Paths)
	app.isSecondary = isSecondary
	app.alreadyRunning = alreadyRunning
	app.handoffToken = opts.HandoffToken
	app.hasInitialWinPos = opts.HasWinPos
	app.initialWinX = opts.WinX
	app.initialWinY = opts.WinY
	app.bringFrontOnStart = len(opts.Paths) > 0 || opts.NewWindow || opts.HandoffToken != ""
	if isSecondary {
		app.sessionID = generateRandomHex(sessionIDByteLen)
	}
	return app
}

// DomReady 在窗口完成首次展示与 DOM 就绪后执行待应用的拖出位置贴合与前台弹出激活。
func (a *App) DomReady(_ context.Context) {
	a.mu.Lock()
	hasPos := a.hasInitialWinPos
	winX, winY := a.initialWinX, a.initialWinY
	a.hasInitialWinPos = false
	bringFront := a.bringFrontOnStart
	a.bringFrontOnStart = false
	a.mu.Unlock()

	if hasPos {
		positionMainWindowOS(winX, winY)
	}
	if bringFront {
		a.BringWindowToFront()
	}
}

// BringWindowToFront 通过系统窗口接口将稿纸主窗口弹出至前台并激活焦点，同时保留用户的置顶偏好。
func (a *App) BringWindowToFront() {
	a.mu.Lock()
	pinned := a.alwaysOnTop
	fn := a.bringFrontFn
	a.mu.Unlock()

	if fn != nil {
		fn(pinned)
		return
	}
	bringMainWindowToFrontOS(pinned)
}

// GetWindowSession 返回当前窗口的会话元数据，并在首次调用时一次性读取并删除拖出交接草稿文件。
func (a *App) GetWindowSession() WindowSessionInfo {
	a.mu.Lock()
	info := WindowSessionInfo{
		IsSecondary: a.isSecondary,
		SessionID:   a.sessionID,
	}
	token := a.handoffToken
	consumed := a.handoffConsumed
	cached := a.handoffDraft
	a.mu.Unlock()

	if consumed {
		info.HandoffDraft = cached
		return info
	}

	var draft string
	if token != "" {
		draft = a.consumeHandoffFile(token)
	}

	a.mu.Lock()
	if !a.handoffConsumed {
		a.handoffConsumed = true
		a.handoffDraft = draft
	}
	info.HandoffDraft = a.handoffDraft
	a.mu.Unlock()

	return info
}

// ConsumeOrphanDrafts 仅在当前进程为唯一启动的主窗口时，读取并清理异常退出副窗口遗留的 drafts_*.json 草稿文件。
func (a *App) ConsumeOrphanDrafts() ([]string, error) {
	a.mu.Lock()
	canRecover := !a.isSecondary && !a.alreadyRunning && !a.orphanConsumed
	a.orphanConsumed = true
	a.mu.Unlock()

	if !canRecover {
		return []string{}, nil
	}

	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return []string{}, err
	}

	a.storeMu.Lock()
	defer a.storeMu.Unlock()

	entries, err := os.ReadDir(baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []string{}, nil
		}
		return []string{}, errors.New("无法扫描遗留草稿目录。")
	}

	var names []string
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasPrefix(name, orphanDraftPrefix) && strings.HasSuffix(name, ".json") {
			names = append(names, name)
		}
	}
	sort.Strings(names)

	drafts := make([]string, 0, len(names))
	for _, name := range names {
		fullPath := filepath.Join(baseDir, name)
		raw, readErr := os.ReadFile(fullPath)
		_ = os.Remove(fullPath)
		if readErr == nil && len(bytesTrimSpace(raw)) > 0 {
			drafts = append(drafts, string(raw))
		}
	}
	return drafts, nil
}

// RemoveStore 校验键名后删除 %AppData%\Foolscap 下对应的 JSON 文件，文件不存在时静默成功。
func (a *App) RemoveStore(key string) error {
	filePath, err := a.resolveStorePath(key)
	if err != nil {
		return err
	}

	a.storeMu.Lock()
	defer a.storeMu.Unlock()

	if err := os.Remove(filePath); err != nil && !os.IsNotExist(err) {
		return errors.New("无法清理应用数据文件。")
	}
	return nil
}

// SpawnNewWindow 启动一个新的独立前景稿纸窗口，可选传入待打开的本地文件路径列表。
func (a *App) SpawnNewWindow(paths []string) error {
	exePath, err := a.resolveSelfExecutable()
	if err != nil {
		return errors.New(errSpawnWindowFailed)
	}

	args := make([]string, 0, 1+len(paths))
	args = append(args, flagNewWindow)
	for _, p := range paths {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			args = append(args, trimmed)
		}
	}

	AllowAnySetForeground()
	if err := a.startChildProcess(exePath, args); err != nil {
		return errors.New(errSpawnWindowFailed)
	}
	return nil
}

// SpawnWindowWithDraft 将当前文档草稿原子写入临时交接文件，再拉起定位到指定屏幕坐标的独立新窗口。
func (a *App) SpawnWindowWithDraft(req SpawnDraftWindowRequest) error {
	if strings.TrimSpace(req.DraftJSON) == "" {
		return errors.New(errEmptyHandoffDraft)
	}
	exePath, err := a.resolveSelfExecutable()
	if err != nil {
		return errors.New(errSpawnWindowFailed)
	}

	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return errors.New(errWriteHandoffFailed)
	}
	handoffDir := filepath.Join(baseDir, handoffsDirName)
	if err := os.MkdirAll(handoffDir, 0o755); err != nil {
		return errors.New(errWriteHandoffFailed)
	}

	token := generateRandomHex(handoffTokenByteLen)
	handoffPath := filepath.Join(handoffDir, token+".json")
	if _, err := writeFileAtomic(handoffPath, []byte(req.DraftJSON)); err != nil {
		return errors.New(errWriteHandoffFailed)
	}

	args := []string{flagNewWindow, flagHandoffPrefix + token}
	if req.HasPos {
		args = append(args, flagWinXPrefix+strconv.Itoa(req.ScreenX), flagWinYPrefix+strconv.Itoa(req.ScreenY))
	}

	AllowAnySetForeground()
	if err := a.startChildProcess(exePath, args); err != nil {
		_ = os.Remove(handoffPath)
		return errors.New(errSpawnWindowFailed)
	}
	return nil
}

func (a *App) consumeHandoffFile(token string) string {
	if !validHandoffTokenPattern.MatchString(token) {
		return ""
	}
	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return ""
	}
	handoffPath := filepath.Join(baseDir, handoffsDirName, token+".json")

	a.storeMu.Lock()
	defer a.storeMu.Unlock()

	raw, err := os.ReadFile(handoffPath)
	_ = os.Remove(handoffPath)
	if err != nil {
		return ""
	}
	return string(raw)
}

func (a *App) resolveSelfExecutable() (string, error) {
	if a.selfExecutableFn != nil {
		return a.selfExecutableFn()
	}
	return os.Executable()
}

func (a *App) startChildProcess(exePath string, args []string) error {
	if a.spawnProcessFn != nil {
		return a.spawnProcessFn(exePath, args)
	}
	cmd := exec.Command(exePath, args...)
	return cmd.Start()
}

func generateRandomHex(numBytes int) string {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		// 极端情况下回退使用进程与固定长度十六进制，避免返回空令牌。
		return strings.Repeat("0", numBytes*2)
	}
	return hex.EncodeToString(buf)
}

func bytesTrimSpace(raw []byte) []byte {
	return []byte(strings.TrimSpace(string(raw)))
}
