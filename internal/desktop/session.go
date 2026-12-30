// 本文件实现多窗口会话管理、主副窗口角色判定、两阶段拖出交接与遗留草稿回收、独立新窗口拉起与偏好启动模式读取。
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
	"time"
)

const (
	handoffsDirName       = "handoffs"
	orphanDraftPrefix     = "drafts_"
	orphanKindDraft       = "draft"
	orphanKindHandoff     = "handoff"
	abandonedHandoffAge   = 30 * time.Second
	flagNewWindow         = "--new-window"
	flagHandoffPrefix     = "--handoff="
	flagWinXPrefix        = "--win-x="
	flagWinYPrefix        = "--win-y="
	handoffTokenByteLen   = 16
	sessionIDByteLen      = 8
	tabModeMulti          = "multi"
	tabModeSingle         = "single"
	preferencesFileName   = "preferences.json"
	eventTabDragHover     = "foolscap:tab-drag-hover"
	eventAcceptTab        = "foolscap:accept-tab"
	tabDragActionNone     = "none"
	tabDragActionDocked   = "docked"
	tabDragActionTorn     = "torn_off"
	tabDragActionMoved    = "moved_self"
	errEmptyHandoffDraft  = "拖出的文档草稿为空。"
	errSpawnWindowFailed  = "无法打开新的稿纸窗口。"
	errWriteHandoffFailed = "无法准备新窗口草稿数据。"
)

var validHandoffTokenPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// WindowSessionInfo 描述当前窗口是否为副窗口、会话标识以及待前端确认消费的拖出交接草稿与令牌。
type WindowSessionInfo struct {
	IsSecondary  bool   `json:"isSecondary"`
	SessionID    string `json:"sessionId"`
	HandoffDraft string `json:"handoffDraft"`
	HandoffToken string `json:"handoffToken,omitempty"`
}

// OrphanDraftItem 描述待前端恢复并在落盘确认后再清理的遗留草稿或未完成交接文件。
type OrphanDraftItem struct {
	Kind string `json:"kind"`
	Key  string `json:"key"`
	Raw  string `json:"raw"`
}

// SpawnDraftWindowRequest 表示将指定文档草稿拖出或拆分到新窗口时的请求参数。
type SpawnDraftWindowRequest struct {
	DraftJSON string `json:"draftJson"`
	ScreenX   int    `json:"screenX"`
	ScreenY   int    `json:"screenY"`
	HasPos    bool   `json:"hasPos"`
}

// TabDragStart 描述前端开始拖拽标签页时的视觉参数与抓取偏移（CSS 像素）。
type TabDragStart struct {
	Title       string `json:"title"`
	Dirty       bool   `json:"dirty"`
	GrabOffsetX int    `json:"grabOffsetX"` // CSS px
	GrabOffsetY int    `json:"grabOffsetY"` // CSS px
	TabWidth    int    `json:"tabWidth"`    // CSS px
	PaperHex    string `json:"paperHex"`
	InkHex      string `json:"inkHex"`
	AccentHex   string `json:"accentHex"`
}

// TabDragTarget 描述脱离标签栏拖拽时光标下是否存在可接收标签的同程序多标签窗口。
type TabDragTarget struct {
	HasTarget bool `json:"hasTarget"`
}

// TabDragEndRequest 描述前端结束或取消标签页拖拽时的状态与待交接草稿内容。
type TabDragEndRequest struct {
	Detached          bool   `json:"detached"`
	Cancel            bool   `json:"cancel"`
	IsSingleDocSource bool   `json:"isSingleDocSource"`
	DraftJSON         string `json:"draftJson"`
}

// TabDragEndResult 描述标签页拖拽结束后的最终落地动作（none / docked / torn_off / moved_self）。
type TabDragEndResult struct {
	Action string `json:"action"` // "none" | "docked" | "torn_off" | "moved_self"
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

// ForceNewWindow 返回启动参数是否显式要求启动独立新窗口（含 --new-window 与 --handoff）。
func (opts LaunchOptions) ForceNewWindow() bool {
	return opts.NewWindow || opts.HandoffToken != ""
}

// ResolveWindowRole 根据启动参数与主窗口互斥体归属判定当前进程的主副窗口角色与单实例锁开关，完全与 tabMode 解耦。
func ResolveWindowRole(opts LaunchOptions, gotPrimaryMutex bool, _ bool) (isSecondary bool, enableSingleInstanceLock bool) {
	forcedNew := opts.ForceNewWindow()
	// 仅非显式独立新窗口且独占抢到 PrimaryWindowMutex 的唯一进程可作为主窗口读写 drafts.json。
	isSecondary = forcedNew || !gotPrimaryMutex
	// 始终对非显式新窗口启用 Wails 单实例转发，确保运行时动态切换单/多标签模式仍能稳定接管外部双击打开。
	enableSingleInstanceLock = !forcedNew
	return isSecondary, enableSingleInstanceLock
}

// shouldFocusOnSecondInstance 判定第二实例转发到主窗口时是否应立即弹出主窗口至前台。
func shouldFocusOnSecondInstance(tabMode string, ready bool, pathCount int) bool {
	return tabMode != tabModeSingle || !ready || pathCount == 0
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

// ReadSavedTabMode 读取 preferences.json 中的标签页模式，缺失或损坏时回退为多标签模式。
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

func (a *App) readLiveTabMode() string {
	return ReadSavedTabMode(a.dataDir)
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
	app.bringFrontOnStart = len(opts.Paths) > 0 || opts.ForceNewWindow()
	if isSecondary {
		app.sessionID = generateRandomHex(sessionIDByteLen)
	}
	return app
}

// DomReady 在窗口完成首次展示与 DOM 就绪后执行待应用的拖出位置贴合、跨窗口拖拽标记与前台弹出激活。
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
	a.initTabDragWindow()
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

// GetWindowSession 返回当前窗口会话元数据及交接草稿内容与令牌，不立即删除交接文件，须待前端落盘后调用 AckHandoff 确认清理。
func (a *App) GetWindowSession() WindowSessionInfo {
	a.mu.Lock()
	info := WindowSessionInfo{
		IsSecondary: a.isSecondary,
		SessionID:   a.sessionID,
	}
	token := a.handoffToken
	loaded := a.handoffConsumed
	cached := a.handoffDraft
	a.mu.Unlock()

	if loaded {
		info.HandoffDraft = cached
		if cached != "" {
			info.HandoffToken = token
		}
		return info
	}

	var draft string
	if token != "" {
		draft = a.readHandoffFile(token)
	}

	a.mu.Lock()
	if !a.handoffConsumed {
		a.handoffConsumed = true
		a.handoffDraft = draft
	}
	info.HandoffDraft = a.handoffDraft
	if info.HandoffDraft != "" {
		info.HandoffToken = token
	}
	a.mu.Unlock()

	return info
}

// AckHandoff 校验 32 位十六进制交接令牌并在前端确认草稿已落盘后删除对应的 handoffs/<token>.json，不存在时静默成功。
func (a *App) AckHandoff(token string) error {
	if !validHandoffTokenPattern.MatchString(token) {
		return errors.New(errInvalidKey)
	}
	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return err
	}
	handoffPath := filepath.Join(baseDir, handoffsDirName, token+".json")

	a.storeMu.Lock()
	defer a.storeMu.Unlock()

	if err := os.Remove(handoffPath); err != nil && !os.IsNotExist(err) {
		return errors.New("无法清理临时交接草稿文件。")
	}
	return nil
}

// ReadOrphanDrafts 非破坏性地读取待恢复的遗留草稿与超时未消费交接文件，绝不提前删除，须待前端落盘后逐项调用 AckOrphanDraft 清理。
func (a *App) ReadOrphanDrafts() ([]OrphanDraftItem, error) {
	a.mu.Lock()
	isSecondary := a.isSecondary
	alreadyRunning := a.alreadyRunning
	ownHandoff := a.handoffToken
	a.mu.Unlock()

	if isSecondary {
		return []OrphanDraftItem{}, nil
	}

	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return []OrphanDraftItem{}, err
	}

	now := a.sessionNow()
	a.storeMu.Lock()
	defer a.storeMu.Unlock()

	items := make([]OrphanDraftItem, 0)

	// 仅在当前进程为唯一启动的稿纸实例时扫描 drafts_*.json，避免误读其他仍在运行的副窗口草稿。
	if !alreadyRunning {
		entries, readErr := os.ReadDir(baseDir)
		if readErr != nil && !os.IsNotExist(readErr) {
			return []OrphanDraftItem{}, errors.New("无法扫描遗留草稿目录。")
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

		for _, name := range names {
			fullPath := filepath.Join(baseDir, name)
			raw, err := os.ReadFile(fullPath)
			if err == nil && len(bytesTrimSpace(raw)) > 0 {
				items = append(items, OrphanDraftItem{
					Kind: orphanKindDraft,
					Key:  strings.TrimSuffix(name, ".json"),
					Raw:  string(raw),
				})
			}
		}
	}

	// 扫描 handoffs/*.json：无其他实例时全部回收；有其他实例时仍回收超过 30 秒无人认领的废弃交接文件。
	handoffDir := filepath.Join(baseDir, handoffsDirName)
	handoffEntries, handoffErr := os.ReadDir(handoffDir)
	if handoffErr == nil {
		var handoffNames []string
		for _, entry := range handoffEntries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			if !strings.HasSuffix(name, ".json") {
				continue
			}
			token := strings.TrimSuffix(name, ".json")
			if token == ownHandoff || !validHandoffTokenPattern.MatchString(token) {
				continue
			}
			handoffNames = append(handoffNames, name)
		}
		sort.Strings(handoffNames)

		for _, name := range handoffNames {
			token := strings.TrimSuffix(name, ".json")
			fullPath := filepath.Join(handoffDir, name)
			if alreadyRunning {
				info, statErr := os.Stat(fullPath)
				if statErr != nil || now.Sub(info.ModTime()) <= abandonedHandoffAge {
					continue
				}
			}
			raw, err := os.ReadFile(fullPath)
			if err == nil && len(bytesTrimSpace(raw)) > 0 {
				items = append(items, OrphanDraftItem{
					Kind: orphanKindHandoff,
					Key:  token,
					Raw:  string(raw),
				})
			}
		}
	}

	return items, nil
}

// AckOrphanDraft 在前端确认遗留草稿已安全合并并落盘后，按类型清理对应的 drafts_*.json 或 handoffs/<token>.json。
func (a *App) AckOrphanDraft(kind string, key string) error {
	switch kind {
	case orphanKindHandoff:
		return a.AckHandoff(key)
	case orphanKindDraft:
		if !strings.HasPrefix(key, orphanDraftPrefix) {
			return errors.New(errInvalidKey)
		}
		return a.RemoveStore(key)
	default:
		return errors.New(errInvalidKey)
	}
}

// ConsumeOrphanDrafts 保留旧接口兼容：仅在唯一启动的主窗口首次调用时一次性读取并清理 drafts_*.json。
func (a *App) ConsumeOrphanDrafts() ([]string, error) {
	a.mu.Lock()
	canRecover := !a.isSecondary && !a.alreadyRunning && !a.orphanConsumed
	a.orphanConsumed = true
	a.mu.Unlock()

	if !canRecover {
		return []string{}, nil
	}

	items, err := a.ReadOrphanDrafts()
	if err != nil {
		return []string{}, err
	}
	drafts := make([]string, 0, len(items))
	for _, item := range items {
		drafts = append(drafts, item.Raw)
		_ = a.AckOrphanDraft(item.Kind, item.Key)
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

// writeHandoffDraft 将文档草稿原子写入 %AppData%\Foolscap\handoffs\<token>.json，供新窗口或跨窗口停靠两阶段消费。
func (a *App) writeHandoffDraft(draftJSON string) (token string, handoffPath string, err error) {
	if strings.TrimSpace(draftJSON) == "" {
		return "", "", errors.New(errEmptyHandoffDraft)
	}
	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return "", "", errors.New(errWriteHandoffFailed)
	}
	handoffDir := filepath.Join(baseDir, handoffsDirName)
	if err := os.MkdirAll(handoffDir, 0o755); err != nil {
		return "", "", errors.New(errWriteHandoffFailed)
	}

	token = generateRandomHex(handoffTokenByteLen)
	handoffPath = filepath.Join(handoffDir, token+".json")
	if _, err := writeFileAtomic(handoffPath, []byte(draftJSON)); err != nil {
		return "", "", errors.New(errWriteHandoffFailed)
	}
	return token, handoffPath, nil
}

// spawnWindowWithDraftAtPhysicalPos 按 Win32 物理屏幕像素坐标拉起承载指定草稿的新独立窗口。
func (a *App) spawnWindowWithDraftAtPhysicalPos(draftJSON string, physX, physY int) error {
	return a.SpawnWindowWithDraft(SpawnDraftWindowRequest{
		DraftJSON: draftJSON,
		ScreenX:   physX,
		ScreenY:   physY,
		HasPos:    true,
	})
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

	token, handoffPath, err := a.writeHandoffDraft(req.DraftJSON)
	if err != nil {
		return err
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

// readHandoffFile 非破坏性地读取交接草稿内容，保留文件直到前端落盘后调用 AckHandoff 清理。
func (a *App) readHandoffFile(token string) string {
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
	if err != nil {
		return ""
	}
	return string(raw)
}

func (a *App) sessionNow() time.Time {
	if a.sessionNowFn != nil {
		return a.sessionNowFn()
	}
	return time.Now()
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
		// 极端情况下回退使用固定长度十六进制，避免返回空令牌。
		return strings.Repeat("0", numBytes*2)
	}
	return hex.EncodeToString(buf)
}

func bytesTrimSpace(raw []byte) []byte {
	return []byte(strings.TrimSpace(string(raw)))
}
