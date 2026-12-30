// 本文件实现前端与桌面系统交互的全部绑定方法，仅读写原始字节，不参与文本编码转换。
package desktop

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

const (
	appDataDirName           = "Foolscap"
	maxFileBytes             = 100 * 1024 * 1024
	maxImageBytes            = 20 * 1024 * 1024
	eventBeforeClose         = "foolscap:before-close"
	eventOpenPaths           = "foolscap:open-paths"
	errFileTooLarge          = "文件超过 100 MB，暂不支持打开。"
	errInvalidKey            = "无效的数据键名。"
	errInvalidLinkURL        = "仅支持打开 http、https 或 mailto 链接。"
	errInvalidImage          = "无法加载本地图片。"
	errEmptyLocalLink        = "链接地址为空。"
	errUnsupportedLinkScheme = "不支持打开此类链接协议。"
	errUnsafeLocalLink       = "出于安全考虑，不支持打开网络共享或设备路径链接。"
	errUnsavedRelativeLink   = "请先保存当前文档，再打开相对路径链接。"
	errLocalLinkNotFound     = "链接指向的文件不存在。"
	errLocalLinkIsDir        = "暂不支持直接打开文件夹链接。"
	errLocalLinkNonRegular   = "暂不支持打开该类型的本地链接。"
	errLocalLinkExecutable   = "不支持在稿纸中打开可执行程序文件。"
	errLocalLinkDangerous    = "出于安全考虑，不允许从文档链接打开可执行程序或系统快捷方式。"
	errLocalLinkBinary       = "该链接指向图片或二进制文件，无法作为文本编辑。"
)

var (
	validStoreKeyPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
	urlSchemePrefix      = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*:`)
	allowedImageExts     = map[string]bool{
		".png":  true,
		".jpg":  true,
		".jpeg": true,
		".gif":  true,
		".webp": true,
		".svg":  true,
		".bmp":  true,
		".ico":  true,
		".avif": true,
	}
	blockedExecutableExts = map[string]bool{
		".exe": true,
		".msi": true,
		".dll": true,
		".sys": true,
		".scr": true,
		".com": true,
		".cpl": true,
		".ocx": true,
		".drv": true,
		".msp": true,
		".msu": true,
		".lnk": true,
		".pif": true,
	}
	// OpenLocalLink 严禁从文档链接直接启动或打开的高危二进制可执行程序、安装包、系统快捷方式与帮助容器。
	blockedDangerousLinkExts = map[string]bool{
		".exe":         true,
		".msi":         true,
		".msp":         true,
		".msu":         true,
		".dll":         true,
		".sys":         true,
		".drv":         true,
		".ocx":         true,
		".scr":         true,
		".com":         true,
		".cpl":         true,
		".pif":         true,
		".lnk":         true,
		".url":         true,
		".chm":         true,
		".hta":         true,
		".appx":        true,
		".msix":        true,
		".application": true,
		".gadget":      true,
		".scf":         true,
		".msc":         true,
		".jar":         true,
	}
	// htmlWebpageExts 默认在系统浏览器中渲染打开，按住修饰键（preferEditor=true）时可切回稿纸编辑源码。
	htmlWebpageExts = map[string]bool{
		".html":  true,
		".htm":   true,
		".xhtml": true,
	}
	// externalOnlyExts 仅允许通过系统查看器/播放器外部打开的安全非文本文件白名单。
	externalOnlyExts = map[string]bool{
		".pdf":  true,
		".epub": true,
		".xps":  true,
		".djvu": true,
		".mobi": true,
		".png":  true,
		".jpg":  true,
		".jpeg": true,
		".gif":  true,
		".webp": true,
		".bmp":  true,
		".ico":  true,
		".avif": true,
		".tif":  true,
		".tiff": true,
		".heic": true,
		".heif": true,
		".doc":  true,
		".docx": true,
		".xls":  true,
		".xlsx": true,
		".ppt":  true,
		".pptx": true,
		".odt":  true,
		".ods":  true,
		".odp":  true,
		".rtf":  true,
		".mp3":  true,
		".wav":  true,
		".flac": true,
		".ogg":  true,
		".m4a":  true,
		".aac":  true,
		".mp4":  true,
		".mkv":  true,
		".avi":  true,
		".mov":  true,
		".webm": true,
	}
	// 屏蔽常见光栅图片、压缩包、字体与二进制文档后缀，保留 .svg 等纯文本格式以便在编辑器中打开。
	blockedBinaryExts = map[string]bool{
		".png":     true,
		".jpg":     true,
		".jpeg":    true,
		".gif":     true,
		".webp":    true,
		".bmp":     true,
		".ico":     true,
		".avif":    true,
		".tif":     true,
		".tiff":    true,
		".heic":    true,
		".heif":    true,
		".psd":     true,
		".pdf":     true,
		".doc":     true,
		".docx":    true,
		".xls":     true,
		".xlsx":    true,
		".ppt":     true,
		".pptx":    true,
		".odt":     true,
		".ods":     true,
		".odp":     true,
		".zip":     true,
		".7z":      true,
		".rar":     true,
		".tar":     true,
		".gz":      true,
		".bz2":     true,
		".xz":      true,
		".tgz":     true,
		".zst":     true,
		".iso":     true,
		".cab":     true,
		".woff":    true,
		".woff2":   true,
		".ttf":     true,
		".otf":     true,
		".eot":     true,
		".mp3":     true,
		".wav":     true,
		".flac":    true,
		".ogg":     true,
		".m4a":     true,
		".aac":     true,
		".mp4":     true,
		".mkv":     true,
		".avi":     true,
		".mov":     true,
		".webm":    true,
		".wasm":    true,
		".pyc":     true,
		".class":   true,
		".jar":     true,
		".o":       true,
		".obj":     true,
		".lib":     true,
		".a":       true,
		".so":      true,
		".dylib":   true,
		".pdb":     true,
		".db":      true,
		".sqlite":  true,
		".sqlite3": true,
	}
	reservedWindowsDeviceNames = map[string]bool{
		"CON":  true,
		"PRN":  true,
		"AUX":  true,
		"NUL":  true,
		"COM1": true,
		"COM2": true,
		"COM3": true,
		"COM4": true,
		"COM5": true,
		"COM6": true,
		"COM7": true,
		"COM8": true,
		"COM9": true,
		"LPT1": true,
		"LPT2": true,
		"LPT3": true,
		"LPT4": true,
		"LPT5": true,
		"LPT6": true,
		"LPT7": true,
		"LPT8": true,
		"LPT9": true,
	}
)

// FilePayload 表示从磁盘读取的单个文件原始字节与元数据。
type FilePayload struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	Bytes     []byte `json:"bytes"`
	BlobToken string `json:"blobToken,omitempty"`
	ModTime   int64  `json:"modTime"`
}

// BatchFilesResult 表示批量打开或读取多个文件时的部分成功结果，保留全部可读文件并汇总失败原因。
type BatchFilesResult struct {
	Files  []FilePayload `json:"files"`
	Errors []string      `json:"errors,omitempty"`
}

// FileStatInfo 表示单个本地文件的存在性与修改元数据，用于窗口获焦时快速检测外部修改。
type FileStatInfo struct {
	Path    string `json:"path"`
	Exists  bool   `json:"exists"`
	ModTime int64  `json:"modTime"`
	Size    int64  `json:"size"`
}

// SaveRequest 表示前端发起的文件保存请求。
type SaveRequest struct {
	Name            string `json:"name"`
	Path            string `json:"path"`
	Bytes           []byte `json:"bytes"`
	BlobToken       string `json:"blobToken,omitempty"`
	SaveAs          bool   `json:"saveAs"`
	ExpectedModTime int64  `json:"expectedModTime"`
	Force           bool   `json:"force"`
	RenameTo        string `json:"renameTo,omitempty"`
	OverwriteDest   bool   `json:"overwriteDest,omitempty"`
}

// SaveResult 表示文件保存结果、外部修改冲突、重命名目标已存在或旧文件清理失败信息。
type SaveResult struct {
	Name                string `json:"name"`
	Path                string `json:"path"`
	ModTime             int64  `json:"modTime"`
	Conflict            bool   `json:"conflict"`
	DestExists          bool   `json:"destExists,omitempty"`
	OldFileRemoveFailed bool   `json:"oldFileRemoveFailed,omitempty"`
	OldFileName         string `json:"oldFileName,omitempty"`
}

// LocalLinkResult 表示解析或外部启动本地文档链接后的动作与目标路径。
type LocalLinkResult struct {
	Action string `json:"action"`
	Path   string `json:"path,omitempty"`
}

// App 持有窗口上下文、启动参数队列、多窗口会话、窗口状态、更新与字体配置。
type App struct {
	mu                  sync.Mutex
	storeMu             sync.Mutex
	fontMu              sync.Mutex
	blobMu              sync.Mutex
	ctx                 context.Context
	enableBlobBridge    bool
	pendingBlobs        map[string]pendingBlob
	uploadedBlobs       map[string]*uploadBlobSlot
	blobNowFn           func() time.Time
	maxBlobUploadBytes  int64
	blobReleaseTimer    releaseTimer
	blobReleaseDelay    time.Duration
	blobReleaseMemoryFn func()
	newReleaseTimer     func(d time.Duration, fn func()) releaseTimer
	sessionNowFn        func() time.Time
	storeNowFn          func() time.Time
	storeLockMutexName  string
	createBackupFileFn  func(baseDir string, raw []byte, now time.Time) (string, error)
	presentWindowFn     func(ctx context.Context)
	emitEventFn         func(ctx context.Context, eventName string, optionalData ...interface{})
	startupPaths        []string
	frontendReady       bool
	allowClose          bool
	alwaysOnTop         bool
	lastNearRight       bool
	hasRememberedSide   bool
	isSecondary         bool
	alreadyRunning      bool
	sessionID           string
	handoffToken        string
	handoffConsumed     bool
	handoffDraft        string
	orphanConsumed      bool
	hasInitialWinPos    bool
	initialWinX         int
	initialWinY         int
	bringFrontOnStart   bool
	dataDir             string
	updateAPIURL             string
	currentVersion           string
	updateDownloadDir        string
	downloadIdleTimeout      time.Duration
	pendingInstallerPath     string
	pendingInstallerVersion  string
	pendingInstallerSHA256   string
	pendingInstallerAssetURL string
	updateNowFn              func() time.Time
	openBrowser         func(ctx context.Context, url string)
	openExternalLocalFn func(targetPath, query, fragment string, preferBrowser bool) error
	setAlwaysOnTopFn    func(ctx context.Context, pinned bool)
	updateProxyFunc           func(*http.Request) (*url.URL, error)
	envProxyFunc              func(*http.Request) (*url.URL, error)
	readSystemProxyFn         func() (windowsProxyConfig, bool)
	allowUpdateURL            func(*url.URL) bool
	launchInstaller           func(installerPath, args, workDir string) (bool, error)
	readPreviousVersion       func() string
	managedFontCatalog        map[string]managedFontSpec
	allowFontURL              func(*url.URL) bool
	pickFontFile              func(ctx context.Context) (string, error)
	openMultipleFilesDialogFn func(ctx context.Context, opts runtime.OpenDialogOptions) ([]string, error)
	saveFileDialogFn          func(ctx context.Context, opts runtime.SaveDialogOptions) (string, error)
	writeFileAtomicFn         func(targetPath string, data []byte) (os.FileInfo, error)
	resolveSymlinkFn          func(targetPath string) (string, error)
	statFileFn                func(path string) (os.FileInfo, error)
	removeFileFn              func(path string) error
	revealInExplorerFn        func(cleanPath string) error
	bringFrontFn        func(keepAlwaysOnTop bool)
	hasOtherInstancesFn func() bool
	selfExecutableFn    func() (string, error)
	spawnProcessFn      func(exePath string, args []string) error

	// 标签页脱离拖拽幽灵窗口、跨窗口停靠子类化与有序事件投递状态。
	tabDragMu              sync.Mutex
	tabDragHwnd            uintptr
	tabDragSubclassed      bool
	tabDragClosing         bool
	tabDragSession         *tabDragSession
	tabDragEventMu         sync.Mutex
	tabDragEventQueue      []tabDragQueuedEvent
	tabDragEventDraining   bool
	tabDragCursorPosFn     func() (int32, int32, bool)
	tabDragFindTargetFn    func(x, y int32, selfHwnd, ghostHwnd uintptr) (uintptr, uint32, int, bool)
	tabDragSendDropFn      func(targetHwnd, senderHwnd uintptr, token string, clientX int) bool
	tabDragBringTargetFn   func(targetHwnd uintptr, targetPID uint32)
	tabDragMoveSelfFn      func(selfHwnd uintptr, targetX, targetY, cursorX, cursorY int32)
}

type tabDragQueuedEvent struct {
	ctx     context.Context
	name    string
	payload map[string]any
}

// NewApp 创建 App 实例并登记启动时的命令行文件路径。
func NewApp(startupPaths []string) *App {
	copied := make([]string, len(startupPaths))
	copy(copied, startupPaths)
	return &App{
		startupPaths: copied,
	}
}

// Startup 在窗口初始化完成时记录上下文并同步窗口拖拽标记与跨窗口停靠接收器。
func (a *App) Startup(ctx context.Context) {
	a.mu.Lock()
	a.ctx = ctx
	a.mu.Unlock()
	a.initTabDragWindow()
}

// Shutdown 在应用退出前停止标签拖拽会话并卸载窗口子类化与属性标记。
func (a *App) Shutdown(_ context.Context) {
	a.shutdownTabDragWindow()
}

// BeforeClose 在前端就绪后拦截直接关闭，通知前端先刷写草稿再调用 ConfirmClose。
func (a *App) BeforeClose(ctx context.Context) (prevent bool) {
	a.mu.Lock()
	shouldIntercept := !a.allowClose && a.frontendReady
	a.mu.Unlock()

	if !shouldIntercept {
		a.markWindowClosing()
		return false
	}
	if ctx != nil {
		runtime.EventsEmit(ctx, eventBeforeClose)
	}
	return true
}

// OnSecondInstanceLaunch 唤醒现有窗口，并将第二个实例携带的文件路径交给前端。
func (a *App) OnSecondInstanceLaunch(data options.SecondInstanceData) {
	paths := ResolveCLIPaths(data.Args, data.WorkingDirectory)

	a.mu.Lock()
	ctx := a.ctx
	ready := a.frontendReady
	presentFn := a.presentWindowFn
	emitFn := a.emitEventFn
	if !ready && len(paths) > 0 {
		a.startupPaths = appendUniquePaths(a.startupPaths, paths)
	}
	a.mu.Unlock()

	if ctx == nil && presentFn == nil && emitFn == nil {
		return
	}

	// 实时读取最新标签页模式：单标签模式收到外部文件且前端已就绪时，不抢先置前主窗口，交由前端决定复用空白页置前或新开独立窗口。
	tabMode := a.readLiveTabMode()
	if shouldFocusOnSecondInstance(tabMode, ready, len(paths)) {
		if presentFn != nil {
			presentFn(ctx)
		} else if ctx != nil {
			if runtime.WindowIsMinimised(ctx) {
				runtime.WindowUnminimise(ctx)
			}
			runtime.WindowShow(ctx)
		}
		a.BringWindowToFront()
	}
	if ready && len(paths) > 0 {
		if emitFn != nil {
			emitFn(ctx, eventOpenPaths, paths)
		} else if ctx != nil {
			runtime.EventsEmit(ctx, eventOpenPaths, paths)
		}
	}
}

// OpenFiles 弹出系统多选打开框并读取所选文件的原始字节；取消时返回空切片。
func (a *App) OpenFiles() ([]FilePayload, error) {
	paths, err := a.promptOpenMultipleFiles()
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return []FilePayload{}, nil
	}
	return a.ReadFiles(paths)
}

// OpenFilesBatch 弹出系统多选打开框并逐个读取文件，单个文件失败时保留其余正常文件并汇总错误列表；取消时返回空结果。
func (a *App) OpenFilesBatch() (*BatchFilesResult, error) {
	paths, err := a.promptOpenMultipleFiles()
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return &BatchFilesResult{Files: []FilePayload{}}, nil
	}
	return a.ReadFilesBatch(paths)
}

func (a *App) promptOpenMultipleFiles() ([]string, error) {
	ctx := a.currentContext()
	if ctx == nil && a.openMultipleFilesDialogFn == nil {
		return nil, errors.New("窗口尚未就绪。")
	}
	opts := runtime.OpenDialogOptions{
		Title: "打开文件",
	}
	var paths []string
	var err error
	if a.openMultipleFilesDialogFn != nil {
		paths, err = a.openMultipleFilesDialogFn(ctx, opts)
	} else {
		paths, err = runtime.OpenMultipleFilesDialog(ctx, opts)
	}
	if err != nil {
		return nil, errors.New("无法打开文件选择框。")
	}
	return paths, nil
}

// ReadFile 按路径读取单个文件；文件已不存在时返回 nil, nil。
func (a *App) ReadFile(path string) (*FilePayload, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("文件路径不能为空。")
	}
	cleanPath := filepath.Clean(path)
	info, err := os.Stat(cleanPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("无法读取“%s”，请检查文件权限。", filepath.Base(cleanPath))
	}
	if info.IsDir() {
		return nil, fmt.Errorf("“%s”是文件夹，无法打开。", filepath.Base(cleanPath))
	}
	return a.readFileWithInfo(cleanPath, info)
}

// ReadFiles 批量读取多个路径的原始字节，自动跳过文件夹。
func (a *App) ReadFiles(paths []string) ([]FilePayload, error) {
	results := make([]FilePayload, 0, len(paths))
	for _, rawPath := range paths {
		if strings.TrimSpace(rawPath) == "" {
			continue
		}
		cleanPath := filepath.Clean(rawPath)
		info, err := os.Stat(cleanPath)
		if err != nil {
			a.discardPendingBlobs(results)
			if os.IsNotExist(err) {
				return nil, fmt.Errorf("找不到“%s”，文件可能已被移动或删除。", filepath.Base(cleanPath))
			}
			return nil, fmt.Errorf("无法读取“%s”，请检查文件权限。", filepath.Base(cleanPath))
		}
		if info.IsDir() {
			continue
		}
		payload, err := a.readFileWithInfo(cleanPath, info)
		if err != nil {
			a.discardPendingBlobs(results)
			return nil, err
		}
		results = append(results, *payload)
	}
	return results, nil
}

// ReadFilesBatch 逐个读取多个路径的原始字节，单个文件失败不影响其余正常文件，按文件收集中文错误原因。
func (a *App) ReadFilesBatch(paths []string) (*BatchFilesResult, error) {
	candidates := make([]string, 0, len(paths))
	for _, rawPath := range paths {
		if trimmed := strings.TrimSpace(rawPath); trimmed != "" {
			candidates = append(candidates, trimmed)
		}
	}

	res := &BatchFilesResult{
		Files: make([]FilePayload, 0, len(candidates)),
	}
	singleTarget := len(candidates) == 1

	for _, rawPath := range candidates {
		cleanPath := filepath.Clean(rawPath)
		baseName := filepath.Base(cleanPath)
		info, err := os.Stat(cleanPath)
		if err != nil {
			if os.IsNotExist(err) {
				res.Errors = append(res.Errors, fmt.Sprintf("找不到“%s”，文件可能已被移动或删除。", baseName))
			} else {
				res.Errors = append(res.Errors, fmt.Sprintf("无法读取“%s”，请检查文件权限。", baseName))
			}
			continue
		}
		if info.IsDir() {
			continue
		}
		payload, err := a.readFileWithInfo(cleanPath, info)
		if err != nil {
			res.Errors = append(res.Errors, formatBatchReadError(baseName, err, singleTarget))
			continue
		}
		res.Files = append(res.Files, *payload)
	}
	return res, nil
}

func formatBatchReadError(baseName string, err error, singleTarget bool) string {
	msg := err.Error()
	if singleTarget {
		return msg
	}
	if msg == errFileTooLarge {
		return fmt.Sprintf("“%s”超过 100 MB，暂不支持打开。", baseName)
	}
	if strings.Contains(msg, baseName) {
		return msg
	}
	return fmt.Sprintf("无法打开“%s”：%s", baseName, msg)
}

// StatFiles 批量读取多个本地或合法 UNC 网络共享文件的存在性、修改时间（毫秒）与大小；自动跳过空路径、设备路径及文件夹。
func (a *App) StatFiles(paths []string) ([]FileStatInfo, error) {
	statFn := a.statFileFn
	if statFn == nil {
		statFn = os.Stat
	}
	results := make([]FileStatInfo, 0, len(paths))
	for _, rawPath := range paths {
		trimmed := strings.TrimSpace(rawPath)
		if trimmed == "" || hasWindowsReservedDeviceName(trimmed) {
			continue
		}
		isUNC := isValidUNCFilePath(trimmed)
		if !isUNC && isUnsafeLocalPath(trimmed) {
			continue
		}
		cleanPath := filepath.Clean(trimmed)
		if isUNC {
			if !isValidUNCFilePath(cleanPath) {
				continue
			}
		} else if isUnsafeLocalPath(cleanPath) || !filepath.IsAbs(cleanPath) {
			continue
		}
		info, err := statFn(cleanPath)
		if err != nil {
			if os.IsNotExist(err) {
				results = append(results, FileStatInfo{
					Path:   cleanPath,
					Exists: false,
				})
			}
			continue
		}
		if info.IsDir() || !info.Mode().IsRegular() {
			continue
		}
		results = append(results, FileStatInfo{
			Path:    cleanPath,
			Exists:  true,
			ModTime: info.ModTime().UnixMilli(),
			Size:    info.Size(),
		})
	}
	return results, nil
}

// RevealInExplorer 校验本地文件路径后在系统文件管理器中打开所在目录并选中该文件。
func (a *App) RevealInExplorer(filePath string) error {
	cleanPath, err := validateLocalRevealPath(filePath)
	if err != nil {
		return err
	}
	if a.revealInExplorerFn != nil {
		return a.revealInExplorerFn(cleanPath)
	}
	return revealFileInExplorerOS(cleanPath)
}

// validateLocalRevealPath 校验待在资源管理器中定位的目标为本机已存在的普通文件，拦截相对路径、UNC 与设备路径。
func validateLocalRevealPath(rawPath string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", errors.New("文件路径不能为空。")
	}
	if isUnsafeLocalPath(trimmed) || hasWindowsReservedDeviceName(trimmed) {
		return "", errors.New("仅支持定位本机已保存的文件。")
	}
	cleanPath := filepath.Clean(trimmed)
	if isUnsafeLocalPath(cleanPath) || !filepath.IsAbs(cleanPath) {
		return "", errors.New("仅支持定位本机已保存的文件。")
	}
	info, err := os.Stat(cleanPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", errors.New("找不到该文件，可能已被移动或删除。")
		}
		return "", errors.New("无法访问该文件，请检查权限。")
	}
	if info.IsDir() {
		return "", errors.New("暂不支持定位文件夹路径。")
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("仅支持定位本机普通文件。")
	}
	return cleanPath, nil
}

// SaveFile 原子写入原始字节到目标路径；支持按语言后缀设置保存框过滤器、外部修改冲突检测以及零数据丢失的同目录重命名保存。
func (a *App) SaveFile(req SaveRequest) (*SaveResult, error) {
	rawBytes := req.Bytes
	if req.BlobToken != "" {
		// 在弹出保存框前即取出已上传字节，既防止用户在对话框停留超时，也确保取消或冲突时立即释放内存。
		var err error
		rawBytes, err = a.popUploadedBlob(req.BlobToken)
		if err != nil {
			return nil, err
		}
		uploadedLen := int64(len(rawBytes))
		defer func() {
			rawBytes = nil
			a.scheduleLargeBlobMemoryRelease(uploadedLen)
		}()
	}

	targetPath := strings.TrimSpace(req.Path)
	chosenByDialog := false

	if targetPath == "" || req.SaveAs {
		ctx := a.currentContext()
		if ctx == nil && a.saveFileDialogFn == nil {
			return nil, errors.New("窗口尚未就绪。")
		}
		defaultDir := ""
		defaultName := req.Name
		if targetPath != "" {
			defaultDir = filepath.Dir(targetPath)
			if defaultName == "" {
				defaultName = filepath.Base(targetPath)
			}
		}
		dialogOpts := runtime.SaveDialogOptions{
			Title:            "保存文件",
			DefaultDirectory: defaultDir,
			DefaultFilename:  defaultName,
			Filters:          buildSaveDialogFilters(defaultName),
		}
		var selected string
		var err error
		if a.saveFileDialogFn != nil {
			selected, err = a.saveFileDialogFn(ctx, dialogOpts)
		} else {
			selected, err = runtime.SaveFileDialog(ctx, dialogOpts)
		}
		if err != nil {
			return nil, errors.New("无法打开保存对话框。")
		}
		if selected == "" {
			return nil, nil
		}
		targetPath = selected
		chosenByDialog = true
	}

	writeAtomic := a.writeFileAtomicFn
	if writeAtomic == nil {
		writeAtomic = writeFileAtomic
	}

	cleanOldPath := filepath.Clean(targetPath)
	var oldStat os.FileInfo
	if !chosenByDialog {
		stat, err := os.Stat(cleanOldPath)
		if err == nil {
			if stat.IsDir() {
				return nil, fmt.Errorf("“%s”是文件夹，无法覆盖保存。", filepath.Base(cleanOldPath))
			}
			if !req.Force && req.ExpectedModTime > 0 && stat.ModTime().UnixMilli() != req.ExpectedModTime {
				return &SaveResult{
					Name:     filepath.Base(cleanOldPath),
					Path:     cleanOldPath,
					ModTime:  stat.ModTime().UnixMilli(),
					Conflict: true,
				}, nil
			}
			oldStat = stat
		} else if !os.IsNotExist(err) {
			return nil, fmt.Errorf("无法检查“%s”的状态。", filepath.Base(cleanOldPath))
		}
	}

	// 同目录安全重命名保存：先检查目标是否冲突，再原子落盘新文件，最后清理旧文件，确保中途失败不丢数据。
	if !chosenByDialog && strings.TrimSpace(req.RenameTo) != "" {
		cleanNewName, err := validateSingleFileName(req.RenameTo)
		if err != nil {
			return nil, err
		}
		newPath := filepath.Join(filepath.Dir(cleanOldPath), cleanNewName)

		samePhysicalFile := false
		if destStat, err := os.Stat(newPath); err == nil {
			if destStat.IsDir() {
				return nil, fmt.Errorf("“%s”是文件夹，无法覆盖保存。", filepath.Base(newPath))
			}
			samePhysicalFile = oldStat != nil && os.SameFile(oldStat, destStat)
			if !samePhysicalFile && !req.OverwriteDest {
				return &SaveResult{
					Name:       filepath.Base(newPath),
					Path:       newPath,
					DestExists: true,
				}, nil
			}
		} else if !os.IsNotExist(err) {
			return nil, fmt.Errorf("无法检查“%s”的状态。", filepath.Base(newPath))
		}

		if samePhysicalFile {
			// Windows 下仅改大小写（如 note.TXT -> note.txt）指向同一物理文件：先原子写入内容，再显式 MoveFileEx 更新目录项大小写，绝不可删除原路径。
			finalStat, err := writeAtomic(cleanOldPath, rawBytes)
			if err != nil {
				return nil, formatSaveWriteError(newPath, err)
			}
			if cleanOldPath != newPath {
				if err := moveFileAtomic(cleanOldPath, newPath); err != nil {
					return nil, formatSaveWriteError(newPath, err)
				}
				if renamedStat, statErr := os.Stat(newPath); statErr == nil {
					finalStat = renamedStat
				}
			}
			return &SaveResult{
				Name:     filepath.Base(newPath),
				Path:     newPath,
				ModTime:  finalStat.ModTime().UnixMilli(),
				Conflict: false,
			}, nil
		}

		finalStat, err := writeAtomic(newPath, rawBytes)
		if err != nil {
			return nil, formatSaveWriteError(newPath, err)
		}
		// 仅在新文件已完整同步并原子替换落盘后，再清理旧文件；若旧文件被占用删除失败，保留成功状态并回报文件名供界面提示。
		removeOld := a.removeFileFn
		if removeOld == nil {
			removeOld = os.Remove
		}
		oldRemoveFailed := false
		oldFileName := ""
		if rmErr := removeOld(cleanOldPath); rmErr != nil && !os.IsNotExist(rmErr) {
			oldRemoveFailed = true
			oldFileName = filepath.Base(cleanOldPath)
		}

		return &SaveResult{
			Name:                filepath.Base(newPath),
			Path:                newPath,
			ModTime:             finalStat.ModTime().UnixMilli(),
			Conflict:            false,
			OldFileRemoveFailed: oldRemoveFailed,
			OldFileName:         oldFileName,
		}, nil
	}

	// 普通保存时若目标为符号链接，写入其解析后的真实文件，保持链接关系与界面展示路径不变。
	resolveSymlink := a.resolveSymlinkFn
	if resolveSymlink == nil {
		resolveSymlink = resolveSymlinkWriteTarget
	}
	writeTarget, resolveErr := resolveSymlink(cleanOldPath)
	if resolveErr != nil {
		return nil, formatSaveWriteError(cleanOldPath, resolveErr)
	}
	finalStat, err := writeAtomic(writeTarget, rawBytes)
	if err != nil {
		return nil, formatSaveWriteError(cleanOldPath, err)
	}

	return &SaveResult{
		Name:     filepath.Base(cleanOldPath),
		Path:     cleanOldPath,
		ModTime:  finalStat.ModTime().UnixMilli(),
		Conflict: false,
	}, nil
}

// buildSaveDialogFilters 根据默认文件名后缀构造系统保存框的文件类型过滤列表，确保 Windows 自动保留目标后缀。
func buildSaveDialogFilters(defaultName string) []runtime.FileFilter {
	base := filepath.Base(strings.TrimSpace(defaultName))
	ext := strings.ToLower(filepath.Ext(base))
	// 排除无后缀文件与纯前导点隐藏文件（如 .env），仅对明确后缀添加专属过滤项。
	if ext == "" || ext == "." || len(base) <= len(ext) || strings.ContainsAny(ext, `;*?/\"<>|:`) {
		return nil
	}
	label := strings.ToUpper(strings.TrimPrefix(ext, "."))
	return []runtime.FileFilter{
		{
			DisplayName: fmt.Sprintf("%s 文件 (*%s)", label, ext),
			Pattern:     "*" + ext,
		},
		{
			DisplayName: "所有文件 (*.*)",
			Pattern:     "*.*",
		},
	}
}

// validateSingleFileName 校验重命名目标为单个安全文件名，禁止目录分隔符、父目录跳转、冒号流与 Windows 保留设备名。
func validateSingleFileName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" ||
		name == "." ||
		strings.Contains(name, "..") ||
		strings.ContainsAny(name, `/\:`+"\x00") ||
		filepath.Base(name) != name ||
		filepath.VolumeName(name) != "" ||
		hasWindowsReservedDeviceName(name) {
		return "", errors.New("目标文件名无效，无法重命名保存。")
	}
	return name, nil
}

// atomicReplaceError 记录原子替换失败时目标文件的完整性以及为防止数据丢失而保留的磁盘副本路径。
type atomicReplaceError struct {
	Err           error
	DstIntact     bool
	RetainedPaths []string
}

func (e *atomicReplaceError) Error() string {
	if e == nil {
		return ""
	}
	if len(e.RetainedPaths) == 0 {
		if e.Err != nil {
			return e.Err.Error()
		}
		return "atomic file replace failed"
	}
	return fmt.Sprintf("%v (retained: %s)", e.Err, strings.Join(e.RetainedPaths, ", "))
}

func (e *atomicReplaceError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

func formatSaveWriteError(targetPath string, err error) error {
	var repErr *atomicReplaceError
	if errors.As(err, &repErr) && len(repErr.RetainedPaths) > 0 {
		pathsText := strings.Join(repErr.RetainedPaths, "、")
		if !repErr.DstIntact {
			return fmt.Errorf("保存“%s”时替换文件失败，未能自动恢复原文件，为防止数据丢失已保留文件：%s", filepath.Base(targetPath), pathsText)
		}
		return fmt.Errorf("无法保存“%s”，原文件未受影响，备份文件已保留在：%s", filepath.Base(targetPath), pathsText)
	}
	if os.IsPermission(err) {
		return fmt.Errorf("没有权限写入“%s”，文件可能为只读或正在被占用。", filepath.Base(targetPath))
	}
	return fmt.Errorf("无法保存“%s”，原文件未受影响。", filepath.Base(targetPath))
}

// Load 读取 %AppData%\Foolscap 下对应的 JSON 字符串；不存在时返回空字符串。
func (a *App) Load(key string) (string, error) {
	filePath, err := a.resolveStorePath(key)
	if err != nil {
		return "", err
	}

	a.storeMu.Lock()
	defer a.storeMu.Unlock()

	data, err := os.ReadFile(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", errors.New("无法读取应用数据。")
	}
	return string(data), nil
}

// Store 将 JSON 字符串原子写入 %AppData%\Foolscap，避免进程异常终止损坏草稿。
func (a *App) Store(key string, rawJSON string) error {
	filePath, err := a.resolveStorePath(key)
	if err != nil {
		return err
	}

	a.storeMu.Lock()
	if err := os.MkdirAll(filepath.Dir(filePath), 0o755); err != nil {
		a.storeMu.Unlock()
		return errors.New("无法创建应用数据目录。")
	}
	if _, err := writeFileAtomic(filePath, []byte(rawJSON)); err != nil {
		a.storeMu.Unlock()
		return errors.New("无法保存应用数据，磁盘空间可能不足。")
	}
	a.storeMu.Unlock()

	if key == "preferences" {
		a.syncWindowTabModeProp()
	}
	return nil
}

// OpenLink 校验协议白名单后调用系统默认浏览器或邮件客户端打开链接。
func (a *App) OpenLink(rawURL string) error {
	validURL, err := validateExternalURL(rawURL)
	if err != nil {
		return err
	}

	ctx := a.currentContext()
	if a.openBrowser != nil {
		a.openBrowser(ctx, validURL)
	} else if ctx != nil {
		runtime.BrowserOpenURL(ctx, validURL)
	}
	return nil
}

// ResolveLocalLink 安全解析 Markdown 阅读模式点击的本地相对路径或 file:// 链接，返回规范化绝对路径供编辑器打开。
func (a *App) ResolveLocalLink(markdownPath string, rawHref string) (string, error) {
	targetPath, err := resolveLocalLinkTarget(markdownPath, rawHref)
	if err != nil {
		return "", err
	}

	info, err := os.Stat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", errors.New(errLocalLinkNotFound)
		}
		return "", errors.New("无法访问链接指向的文件，请检查权限。")
	}
	if info.IsDir() {
		return "", errors.New(errLocalLinkIsDir)
	}
	if !info.Mode().IsRegular() {
		return "", errors.New(errLocalLinkNonRegular)
	}

	ext := strings.ToLower(filepath.Ext(targetPath))
	if blockedExecutableExts[ext] {
		return "", errors.New(errLocalLinkExecutable)
	}
	if blockedBinaryExts[ext] {
		return "", errors.New(errLocalLinkBinary)
	}
	if info.Size() > maxFileBytes {
		return "", errors.New(errFileTooLarge)
	}

	return filepath.Clean(targetPath), nil
}

// OpenLocalLink 按安全策略路由文档中的本地相对路径或 file:// 链接：
// 危险可执行/快捷方式一律拦截，HTML 按 preferEditor 决定浏览器渲染或编辑器打开，PDF/图片/办公/音视频保留 #fragment 外部打开，其余文本/脚本严格在编辑器内以纯文本打开。
func (a *App) OpenLocalLink(docPath string, rawHref string, preferEditor bool) (*LocalLinkResult, error) {
	targetPath, query, fragment, err := parseLocalLinkHref(docPath, rawHref)
	if err != nil {
		return nil, err
	}

	info, err := os.Stat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, errors.New(errLocalLinkNotFound)
		}
		return nil, errors.New("无法访问链接指向的文件，请检查权限。")
	}
	if info.IsDir() {
		return nil, errors.New(errLocalLinkIsDir)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New(errLocalLinkNonRegular)
	}

	cleanPath := filepath.Clean(targetPath)
	ext := strings.ToLower(filepath.Ext(cleanPath))

	if blockedDangerousLinkExts[ext] {
		return nil, errors.New(errLocalLinkDangerous)
	}
	// 防御符号链接伪装扩展名（例如 benign.pdf -> payload.exe），对真实目标后缀同样执行危险拦截。
	if realPath, evalErr := filepath.EvalSymlinks(cleanPath); evalErr == nil {
		if blockedDangerousLinkExts[strings.ToLower(filepath.Ext(realPath))] {
			return nil, errors.New(errLocalLinkDangerous)
		}
	}

	launchExternal := a.openExternalLocalFn
	if launchExternal == nil {
		launchExternal = openLocalFileExternal
	}

	if htmlWebpageExts[ext] {
		if preferEditor {
			if info.Size() > maxFileBytes {
				return nil, errors.New(errFileTooLarge)
			}
			return &LocalLinkResult{Action: "editor", Path: cleanPath}, nil
		}
		if err := launchExternal(cleanPath, query, fragment, true); err != nil {
			return nil, err
		}
		return &LocalLinkResult{Action: "external"}, nil
	}

	if externalOnlyExts[ext] {
		if err := launchExternal(cleanPath, query, fragment, false); err != nil {
			return nil, err
		}
		return &LocalLinkResult{Action: "external"}, nil
	}

	// 非白名单二进制（压缩包、字体、编译产物、数据库等）仍禁止作为文本打开，避免误打开乱码或损坏内容。
	if blockedBinaryExts[ext] {
		return nil, errors.New(errLocalLinkBinary)
	}
	if info.Size() > maxFileBytes {
		return nil, errors.New(errFileTooLarge)
	}
	if looksLikeBinaryFile(cleanPath) {
		return nil, errors.New(errLocalLinkBinary)
	}

	return &LocalLinkResult{Action: "editor", Path: cleanPath}, nil
}

// ReadLocalImage 按 Markdown 文档所在目录解析相对图片路径，校验扩展名与文件头后返回 Data URL。
func (a *App) ReadLocalImage(docPath string, relSrc string) (string, error) {
	trimmedDoc := strings.TrimSpace(docPath)
	trimmedSrc := strings.TrimSpace(relSrc)
	if trimmedDoc == "" || trimmedSrc == "" || !filepath.IsAbs(trimmedDoc) {
		return "", errors.New(errInvalidImage)
	}

	targetPath, ext, err := resolveRelativeImagePath(trimmedDoc, trimmedSrc)
	if err != nil {
		return "", err
	}

	info, err := os.Stat(targetPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxImageBytes {
		return "", errors.New(errInvalidImage)
	}

	data, err := os.ReadFile(targetPath)
	if err != nil || len(data) == 0 || len(data) > maxImageBytes {
		return "", errors.New(errInvalidImage)
	}

	mimeType, err := detectVerifiedImageMIME(ext, data)
	if err != nil {
		return "", err
	}

	return "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

// ConsumeStartupFiles 标记前端已就绪，并一次性读取启动队列中的命令行文件。
func (a *App) ConsumeStartupFiles() ([]FilePayload, error) {
	a.mu.Lock()
	a.frontendReady = true
	paths := a.startupPaths
	a.startupPaths = nil
	a.mu.Unlock()

	if len(paths) == 0 {
		return []FilePayload{}, nil
	}
	return a.ReadFiles(paths)
}

// ConsumeStartupFilesBatch 标记前端已就绪，并逐个读取启动队列中的命令行文件；个别失败不影响其余文件打开。
func (a *App) ConsumeStartupFilesBatch() (*BatchFilesResult, error) {
	a.mu.Lock()
	a.frontendReady = true
	paths := a.startupPaths
	a.startupPaths = nil
	a.mu.Unlock()

	if len(paths) == 0 {
		return &BatchFilesResult{Files: []FilePayload{}}, nil
	}
	return a.ReadFilesBatch(paths)
}

// ConfirmClose 在前端刷写草稿完毕后标记关闭状态、放行窗口关闭并退出应用。
func (a *App) ConfirmClose() {
	a.markWindowClosing()

	a.mu.Lock()
	a.allowClose = true
	ctx := a.ctx
	a.mu.Unlock()

	if ctx != nil {
		runtime.Quit(ctx)
	}
}

// dispatchTabDragEvent 按严格 FIFO 顺序向前端投递跨窗口标签拖拽事件，避免在 Win32 WM_COPYDATA 同步回调内重入 WebView2 COM。
func (a *App) dispatchTabDragEvent(name string, payload map[string]any) bool {
	a.mu.Lock()
	ctx := a.ctx
	ready := a.frontendReady
	emitFn := a.emitEventFn
	a.mu.Unlock()

	if emitFn != nil {
		emitFn(ctx, name, payload)
		return true
	}
	if ctx == nil || !ready {
		return false
	}

	a.tabDragEventMu.Lock()
	a.tabDragEventQueue = append(a.tabDragEventQueue, tabDragQueuedEvent{
		ctx:     ctx,
		name:    name,
		payload: payload,
	})
	shouldStart := !a.tabDragEventDraining
	if shouldStart {
		a.tabDragEventDraining = true
	}
	a.tabDragEventMu.Unlock()

	if shouldStart {
		go a.drainTabDragEvents()
	}
	return true
}

func (a *App) drainTabDragEvents() {
	for {
		a.tabDragEventMu.Lock()
		if len(a.tabDragEventQueue) == 0 {
			a.tabDragEventDraining = false
			a.tabDragEventMu.Unlock()
			return
		}
		ev := a.tabDragEventQueue[0]
		a.tabDragEventQueue[0] = tabDragQueuedEvent{}
		a.tabDragEventQueue = a.tabDragEventQueue[1:]
		a.tabDragEventMu.Unlock()

		runtime.EventsEmit(ev.ctx, ev.name, ev.payload)
	}
}

// SetAlwaysOnTop 切换窗口置顶状态并返回当前状态。
func (a *App) SetAlwaysOnTop(pinned bool) bool {
	a.mu.Lock()
	a.alwaysOnTop = pinned
	ctx := a.ctx
	fn := a.setAlwaysOnTopFn
	a.mu.Unlock()

	if fn != nil {
		fn(ctx, pinned)
	} else if ctx != nil {
		runtime.WindowSetAlwaysOnTop(ctx, pinned)
	}
	return pinned
}

// IsAlwaysOnTop 返回当前窗口是否处于置顶状态。
func (a *App) IsAlwaysOnTop() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.alwaysOnTop
}

func (a *App) currentContext() context.Context {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ctx
}

func (a *App) resolveDataBaseDir() (string, error) {
	baseDir := a.dataDir
	if baseDir == "" {
		cfgDir, err := os.UserConfigDir()
		if err != nil {
			return "", errors.New("无法定位用户配置目录。")
		}
		baseDir = filepath.Join(cfgDir, appDataDirName)
	}
	return baseDir, nil
}

func (a *App) resolveStorePath(key string) (string, error) {
	if !validStoreKeyPattern.MatchString(key) {
		return "", errors.New(errInvalidKey)
	}
	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(baseDir, key+".json"), nil
}

// readFileWithInfo 读取受大小上限保护的原始字节；启用二进制桥接且超过阈值时仅登记文件路径流式下发，避免在 Go 堆中整块读入大文件。
func (a *App) readFileWithInfo(cleanPath string, info os.FileInfo) (*FilePayload, error) {
	if info.Size() > maxFileBytes {
		return nil, errors.New(errFileTooLarge)
	}

	if a.isBlobBridgeEnabled() && info.Size() > blobTransferThreshold {
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("无法读取“%s”。", filepath.Base(cleanPath))
		}
		// 仅做 O(1) 句柄打开校验读权限，不向 Go 堆中预读大文件字节。
		f, err := os.Open(cleanPath)
		if err != nil {
			return nil, fmt.Errorf("无法读取“%s”，请检查文件权限。", filepath.Base(cleanPath))
		}
		_ = f.Close()

		token, err := a.registerFileBlob(cleanPath, info.Size())
		if err != nil {
			return nil, fmt.Errorf("无法读取“%s”。", filepath.Base(cleanPath))
		}
		return &FilePayload{
			Name:      info.Name(),
			Path:      cleanPath,
			Bytes:     nil,
			BlobToken: token,
			ModTime:   info.ModTime().UnixMilli(),
		}, nil
	}

	f, err := os.Open(cleanPath)
	if err != nil {
		return nil, fmt.Errorf("无法读取“%s”，请检查文件权限。", filepath.Base(cleanPath))
	}
	defer f.Close()

	// 多读 1 字节，防止 Stat 后文件增长超过 100 MB。
	data, err := io.ReadAll(io.LimitReader(f, maxFileBytes+1))
	if err != nil {
		return nil, fmt.Errorf("无法读取“%s”。", filepath.Base(cleanPath))
	}
	if int64(len(data)) > maxFileBytes {
		return nil, errors.New(errFileTooLarge)
	}
	if data == nil {
		data = []byte{}
	}

	if a.isBlobBridgeEnabled() && len(data) > blobTransferThreshold {
		token, err := a.registerFileBlob(cleanPath, int64(len(data)))
		if err != nil {
			return nil, fmt.Errorf("无法读取“%s”。", filepath.Base(cleanPath))
		}
		return &FilePayload{
			Name:      info.Name(),
			Path:      cleanPath,
			Bytes:     nil,
			BlobToken: token,
			ModTime:   info.ModTime().UnixMilli(),
		}, nil
	}

	return &FilePayload{
		Name:    info.Name(),
		Path:    cleanPath,
		Bytes:   data,
		ModTime: info.ModTime().UnixMilli(),
	}, nil
}

// resolveSymlinkWriteTarget 在目标本身是符号链接时解析其最终实体文件路径，防止原子替换把符号链接覆盖为普通文件。
func resolveSymlinkWriteTarget(targetPath string) (string, error) {
	return resolveSymlinkTargetWithFS(targetPath, os.Lstat, filepath.EvalSymlinks, os.Readlink)
}

func resolveSymlinkTargetWithFS(
	targetPath string,
	lstatFn func(string) (os.FileInfo, error),
	evalFn func(string) (string, error),
	readlinkFn func(string) (string, error),
) (string, error) {
	const maxSymlinkHops = 16
	current := filepath.Clean(targetPath)
	linfo, err := lstatFn(current)
	if err != nil {
		if os.IsNotExist(err) {
			return current, nil
		}
		return "", err
	}
	if linfo.Mode()&os.ModeSymlink == 0 {
		return current, nil
	}
	if resolved, evalErr := evalFn(current); evalErr == nil {
		return filepath.Clean(resolved), nil
	} else if !os.IsNotExist(evalErr) {
		return "", evalErr
	}

	// 悬空符号链接（目标文件被删除）：沿链接逐跳解析最终位置，以便重建真实目标文件而不破坏链接本身。
	for hop := 0; hop < maxSymlinkHops; hop++ {
		info, lerr := lstatFn(current)
		if lerr != nil {
			if os.IsNotExist(lerr) {
				return current, nil
			}
			return "", lerr
		}
		if info.Mode()&os.ModeSymlink == 0 {
			return current, nil
		}
		dest, rerr := readlinkFn(current)
		if rerr != nil {
			return "", rerr
		}
		if !filepath.IsAbs(dest) {
			dest = filepath.Join(filepath.Dir(current), dest)
		}
		current = filepath.Clean(dest)
	}
	return "", errors.New("too many symlink levels")
}

// writeFileAtomic 先解析目标符号链接并在真实目标所在目录创建临时文件落盘，再原子替换目标文件。
func writeFileAtomic(targetPath string, data []byte) (os.FileInfo, error) {
	return writeFileAtomicWith(targetPath, data, replaceFileAtomic, os.Lstat)
}

func writeFileAtomicWith(
	targetPath string,
	data []byte,
	replaceFn func(src, dst string) error,
	lstatFn func(string) (os.FileInfo, error),
) (os.FileInfo, error) {
	if replaceFn == nil {
		replaceFn = replaceFileAtomic
	}
	if lstatFn == nil {
		lstatFn = os.Lstat
	}
	writeTarget, err := resolveSymlinkWriteTarget(targetPath)
	if err != nil {
		return nil, err
	}

	perm := os.FileMode(0o666)
	existedBefore := false
	if existing, err := os.Stat(writeTarget); err == nil {
		if existing.IsDir() {
			return nil, fmt.Errorf("target %s is a directory", writeTarget)
		}
		perm = existing.Mode().Perm()
		existedBefore = true
	} else if !os.IsNotExist(err) {
		return nil, err
	}

	dir := filepath.Dir(writeTarget)
	tmpFile, err := os.CreateTemp(dir, ".foolscap-tmp-*")
	if err != nil {
		return nil, err
	}
	tmpPath := tmpFile.Name()
	committed := false
	keepTemp := false
	defer func() {
		if !committed {
			_ = tmpFile.Close()
			if !keepTemp {
				_ = os.Remove(tmpPath)
			}
		}
	}()

	if len(data) > 0 {
		if _, err := tmpFile.Write(data); err != nil {
			return nil, err
		}
	}
	if err := tmpFile.Sync(); err != nil {
		return nil, err
	}
	if err := tmpFile.Close(); err != nil {
		return nil, err
	}
	_ = os.Chmod(tmpPath, perm)

	if err := replaceFn(tmpPath, writeTarget); err != nil {
		var repErr *atomicReplaceError
		if errors.As(err, &repErr) {
			// 仅当明确确认原文件完好且临时文件不在保留列表中时，才允许删除临时文件。
			if !repErr.DstIntact || containsFilePath(repErr.RetainedPaths, tmpPath) {
				keepTemp = true
			}
			return nil, err
		}
		if existedBefore {
			// 未返回结构化状态时自行核查磁盘：无法确认原文件完好则保留临时文件并告知路径。
			if _, stErr := lstatFn(writeTarget); stErr != nil {
				keepTemp = true
				return nil, &atomicReplaceError{
					Err:           err,
					DstIntact:     false,
					RetainedPaths: []string{tmpPath},
				}
			}
		}
		return nil, err
	}
	committed = true

	return os.Stat(writeTarget)
}

func containsFilePath(paths []string, target string) bool {
	cleanTarget := filepath.Clean(target)
	for _, p := range paths {
		if strings.EqualFold(filepath.Clean(p), cleanTarget) {
			return true
		}
	}
	return false
}

// validateExternalURL 只允许 http、https 和 mailto 协议。
func validateExternalURL(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", errors.New(errInvalidLinkURL)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", errors.New(errInvalidLinkURL)
	}

	switch strings.ToLower(parsed.Scheme) {
	case "http", "https":
		if parsed.Host == "" {
			return "", errors.New(errInvalidLinkURL)
		}
		return trimmed, nil
	case "mailto":
		if parsed.Opaque == "" && parsed.Path == "" && parsed.RawQuery == "" {
			return "", errors.New(errInvalidLinkURL)
		}
		return trimmed, nil
	default:
		return "", errors.New(errInvalidLinkURL)
	}
}

// parseLocalLinkHref 解析本地链接路径，同时独立提取并校验可选的 ?query 与 #fragment 供外部查看器或浏览器定位。
func parseLocalLinkHref(docPath string, rawHref string) (targetPath, query, fragment string, err error) {
	trimmedHref := strings.TrimSpace(rawHref)
	if trimmedHref == "" {
		return "", "", "", errors.New(errEmptyLocalLink)
	}
	if strings.ContainsRune(trimmedHref, 0) {
		return "", "", "", errors.New(errUnsafeLocalLink)
	}

	beforeHash, rawFrag, _ := strings.Cut(trimmedHref, "#")
	beforeQuery, rawQuery, _ := strings.Cut(beforeHash, "?")
	if hasASCIIControlChar(rawFrag) || hasASCIIControlChar(rawQuery) {
		return "", "", "", errors.New(errUnsafeLocalLink)
	}

	targetPath, err = resolveLocalLinkTarget(docPath, beforeQuery)
	if err != nil {
		return "", "", "", err
	}
	return targetPath, strings.TrimSpace(rawQuery), strings.TrimSpace(rawFrag), nil
}

// hasASCIIControlChar 判断字符串是否包含控制字符（含换行、制表与 NUL），防止向外部命令或 URI 注入非法参数。
func hasASCIIControlChar(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7F {
			return true
		}
	}
	return false
}

// looksLikeBinaryFile 对未知后缀文件采样前 8 KB 检测 NUL 字节，放行带 UTF-16 BOM 的合法文本文件。
func looksLikeBinaryFile(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()

	var buf [8192]byte
	n, err := f.Read(buf[:])
	if (err != nil && !errors.Is(err, io.EOF)) || n == 0 {
		return false
	}
	head := buf[:n]
	// UTF-16 LE/BE 带 BOM 的纯文本天然包含 NUL 字节，允许交由编辑器按编码解码打开。
	if n >= 2 && ((head[0] == 0xFF && head[1] == 0xFE) || (head[0] == 0xFE && head[1] == 0xFF)) {
		return false
	}
	return bytes.IndexByte(head, 0) >= 0
}

// buildLocalFileURL 将规范化本机绝对路径与可选 query/fragment 编码为标准 RFC 3986 file:/// URI。
func buildLocalFileURL(cleanPath, query, fragment string) string {
	slashed := filepath.ToSlash(filepath.Clean(cleanPath))
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	segments := strings.Split(slashed, "/")
	for i, seg := range segments {
		if i == 1 && len(seg) == 2 && isASCIILetter(seg[0]) && seg[1] == ':' {
			continue
		}
		segments[i] = url.PathEscape(seg)
	}

	var b strings.Builder
	b.WriteString("file://")
	b.WriteString(strings.Join(segments, "/"))
	if q := encodeURISuffix(query); q != "" {
		b.WriteByte('?')
		b.WriteString(q)
	}
	if f := encodeURISuffix(fragment); f != "" {
		b.WriteByte('#')
		b.WriteString(f)
	}
	return b.String()
}

// encodeURISuffix 按 RFC 3986 对 query/fragment 中的非安全字符与 UTF-8 字节做百分号编码，保留既有合法 %XX 避免双重转义。
func encodeURISuffix(raw string) string {
	if raw == "" {
		return ""
	}
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c == '%' && i+2 < len(raw) && isASCIIHex(raw[i+1]) && isASCIIHex(raw[i+2]) {
			b.WriteString(raw[i : i+3])
			i += 2
			continue
		}
		if isURISuffixSafe(c) {
			b.WriteByte(c)
			continue
		}
		b.WriteByte('%')
		b.WriteByte(hexDigits[c>>4])
		b.WriteByte(hexDigits[c&0x0F])
	}
	return b.String()
}

func isASCIIHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func isURISuffixSafe(c byte) bool {
	if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
		return true
	}
	switch c {
	case '-', '.', '_', '~', '!', '$', '&', '\'', '(', ')', '*', '+', ',', ';', '=', ':', '@', '/', '?':
		return true
	default:
		return false
	}
}

// resolveLocalLinkTarget 解析相对路径、本地盘符路径与 file:// URI，并拦截网络共享、设备路径及远端协议。
func resolveLocalLinkTarget(markdownPath string, rawHref string) (string, error) {
	trimmedHref := strings.TrimSpace(rawHref)
	if trimmedHref == "" {
		return "", errors.New(errEmptyLocalLink)
	}
	if strings.ContainsRune(trimmedHref, 0) {
		return "", errors.New(errUnsafeLocalLink)
	}

	// 先剥离 #fragment 与 ?query 再做百分号解码，保证文件名中的 %23 / %3F / + 均被正确保留。
	cleanHref, _, _ := strings.Cut(trimmedHref, "#")
	cleanHref, _, _ = strings.Cut(cleanHref, "?")
	cleanHref = strings.TrimSpace(cleanHref)
	if cleanHref == "" {
		return "", errors.New("链接未指向本地文件。")
	}

	if isUnsafeLocalPath(cleanHref) {
		return "", errors.New(errUnsafeLocalLink)
	}

	var targetPath string
	lowerHref := strings.ToLower(cleanHref)
	switch {
	case strings.HasPrefix(lowerHref, "file:"):
		resolved, err := resolveFileURI(cleanHref)
		if err != nil {
			return "", err
		}
		targetPath = resolved
	case isWindowsDriveAbsPath(cleanHref):
		unescaped, err := url.PathUnescape(cleanHref)
		if err != nil {
			return "", errors.New("无法解析链接路径。")
		}
		if isUnsafeLocalPath(unescaped) {
			return "", errors.New(errUnsafeLocalLink)
		}
		targetPath = filepath.Clean(filepath.FromSlash(unescaped))
	case urlSchemePrefix.MatchString(cleanHref):
		return "", errors.New(errUnsupportedLinkScheme)
	default:
		if strings.HasPrefix(cleanHref, "/") || strings.HasPrefix(cleanHref, `\`) {
			return "", errors.New(errUnsafeLocalLink)
		}
		unescaped, err := url.PathUnescape(cleanHref)
		if err != nil {
			return "", errors.New("无法解析链接路径。")
		}
		unescaped = strings.TrimSpace(unescaped)
		if unescaped == "" || isUnsafeLocalPath(unescaped) || isNonRelativeReference(unescaped) {
			return "", errors.New(errUnsafeLocalLink)
		}
		osRel := filepath.FromSlash(unescaped)
		if filepath.IsAbs(osRel) || filepath.VolumeName(osRel) != "" {
			return "", errors.New(errUnsafeLocalLink)
		}

		trimmedDoc := strings.TrimSpace(markdownPath)
		if trimmedDoc == "" || !filepath.IsAbs(trimmedDoc) {
			return "", errors.New(errUnsavedRelativeLink)
		}
		cleanDoc := filepath.Clean(trimmedDoc)
		if isUnsafeLocalPath(cleanDoc) {
			return "", errors.New(errUnsafeLocalLink)
		}
		targetPath = filepath.Join(filepath.Dir(cleanDoc), osRel)
	}

	targetPath = filepath.Clean(targetPath)
	if isUnsafeLocalPath(targetPath) || hasWindowsReservedDeviceName(targetPath) {
		return "", errors.New(errUnsafeLocalLink)
	}
	if !filepath.IsAbs(targetPath) {
		return "", errors.New(errUnsafeLocalLink)
	}
	if abs, err := filepath.Abs(targetPath); err == nil {
		targetPath = filepath.Clean(abs)
	}
	return targetPath, nil
}

// resolveFileURI 仅放行指向本机的 file:///... 与 file://localhost/...，禁止任意远端主机以防 SMB/NTLM 凭据泄漏。
func resolveFileURI(rawURI string) (string, error) {
	parsed, err := url.Parse(rawURI)
	if err != nil || !strings.EqualFold(parsed.Scheme, "file") || parsed.Opaque != "" {
		return "", errors.New(errUnsupportedLinkScheme)
	}
	if parsed.Host != "" && !strings.EqualFold(parsed.Host, "localhost") {
		return "", errors.New(errUnsafeLocalLink)
	}

	rawPath := parsed.Path
	if rawPath == "" || strings.ContainsRune(rawPath, 0) {
		return "", errors.New(errUnsafeLocalLink)
	}
	// Windows 风格 file:///D:/foo/bar.md 的 Path 带有前导斜杠，需剥离后再转为本机路径。
	if len(rawPath) >= 3 && rawPath[0] == '/' && isASCIILetter(rawPath[1]) && rawPath[2] == ':' {
		rawPath = rawPath[1:]
		if !isWindowsDriveAbsPath(rawPath) {
			return "", errors.New(errUnsafeLocalLink)
		}
	}
	if isUnsafeLocalPath(rawPath) {
		return "", errors.New(errUnsafeLocalLink)
	}

	osPath := filepath.Clean(filepath.FromSlash(rawPath))
	if isUnsafeLocalPath(osPath) || !filepath.IsAbs(osPath) {
		return "", errors.New(errUnsafeLocalLink)
	}
	return osPath, nil
}

func isUnsafeLocalPath(p string) bool {
	if p == "" || strings.ContainsRune(p, 0) {
		return true
	}
	normalized := strings.ReplaceAll(p, `\`, `/`)
	return strings.HasPrefix(normalized, "//") ||
		strings.HasPrefix(normalized, "/?/") ||
		strings.HasPrefix(normalized, "/./")
}

// isValidUNCFilePath 判定路径是否为合法的 Windows UNC 文件路径（\\server\share\path...），排除设备路径、缺失共享名及保留设备名。
func isValidUNCFilePath(p string) bool {
	if p == "" || strings.ContainsRune(p, 0) || hasWindowsReservedDeviceName(p) {
		return false
	}
	normalized := strings.ReplaceAll(p, `\`, `/`)
	if !strings.HasPrefix(normalized, "//") || strings.HasPrefix(normalized, "///") {
		return false
	}
	parts := strings.Split(normalized[2:], "/")
	if len(parts) < 3 {
		return false
	}
	server := strings.TrimSpace(parts[0])
	share := strings.TrimSpace(parts[1])
	if server == "" || share == "" || server == "." || server == ".." || server == "?" || share == "." || share == ".." {
		return false
	}
	if strings.ContainsAny(server, `:*?"<>|`) || strings.ContainsAny(share, `:*?"<>|`) {
		return false
	}
	for _, seg := range parts[2:] {
		if seg != "" && seg != "." && seg != ".." {
			return true
		}
	}
	return false
}

func hasWindowsReservedDeviceName(p string) bool {
	normalized := strings.ReplaceAll(p, `\`, `/`)
	for _, seg := range strings.Split(normalized, "/") {
		trimmed := strings.TrimRight(strings.TrimSpace(seg), ". ")
		if trimmed == "" {
			continue
		}
		base, _, _ := strings.Cut(trimmed, ".")
		base = strings.ToUpper(strings.TrimSpace(base))
		if reservedWindowsDeviceNames[base] {
			return true
		}
	}
	return false
}

func isWindowsDriveAbsPath(p string) bool {
	return len(p) >= 3 && isASCIILetter(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/')
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// resolveRelativeImagePath 过滤协议、网络共享和绝对路径，将相对引用解析到文档所在目录。
func resolveRelativeImagePath(docPath string, relSrc string) (string, string, error) {
	if isNonRelativeReference(relSrc) {
		return "", "", errors.New(errInvalidImage)
	}

	cleanSrc, _, _ := strings.Cut(relSrc, "#")
	cleanSrc, _, _ = strings.Cut(cleanSrc, "?")
	unescaped, err := url.PathUnescape(cleanSrc)
	if err != nil {
		return "", "", errors.New(errInvalidImage)
	}
	unescaped = strings.TrimSpace(unescaped)
	if unescaped == "" || strings.ContainsRune(unescaped, 0) || isNonRelativeReference(unescaped) {
		return "", "", errors.New(errInvalidImage)
	}

	osRel := filepath.FromSlash(unescaped)
	if filepath.IsAbs(osRel) || filepath.VolumeName(osRel) != "" {
		return "", "", errors.New(errInvalidImage)
	}

	targetPath := filepath.Join(filepath.Dir(docPath), osRel)
	ext := strings.ToLower(filepath.Ext(targetPath))
	if !allowedImageExts[ext] {
		return "", "", errors.New(errInvalidImage)
	}
	return targetPath, ext, nil
}

func isNonRelativeReference(ref string) bool {
	if strings.HasPrefix(ref, "/") || strings.HasPrefix(ref, `\`) {
		return true
	}
	if urlSchemePrefix.MatchString(ref) {
		return true
	}
	return filepath.VolumeName(ref) != ""
}

// detectVerifiedImageMIME 结合文件头魔数验证真实图片格式，防止非图片文件伪装成图片后缀被读取。
func detectVerifiedImageMIME(ext string, data []byte) (string, error) {
	if ext == ".svg" {
		if !isValidSVG(data) {
			return "", errors.New(errInvalidImage)
		}
		return "image/svg+xml", nil
	}

	if ext == ".avif" && isValidAVIF(data) {
		return "image/avif", nil
	}

	detected := http.DetectContentType(data)
	mediaType, _, _ := strings.Cut(detected, ";")
	mediaType = strings.TrimSpace(strings.ToLower(mediaType))
	if !strings.HasPrefix(mediaType, "image/") {
		return "", errors.New(errInvalidImage)
	}
	return mediaType, nil
}

func isValidSVG(data []byte) bool {
	trimmed := bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	decoder := xml.NewDecoder(bytes.NewReader(trimmed))
	for {
		tok, err := decoder.Token()
		if err != nil {
			return false
		}
		if start, ok := tok.(xml.StartElement); ok {
			return strings.EqualFold(start.Name.Local, "svg")
		}
	}
}

func isValidAVIF(data []byte) bool {
	if len(data) < 12 || string(data[4:8]) != "ftyp" {
		return false
	}
	majorBrand := string(data[8:12])
	if majorBrand == "avif" || majorBrand == "avis" {
		return true
	}
	// 部分编码器将 major brand 设为 mif1，并在 compatible brands 中声明 avif。
	boxSize := int(uint32(data[0])<<24 | uint32(data[1])<<16 | uint32(data[2])<<8 | uint32(data[3]))
	if boxSize < 16 || boxSize > len(data) {
		boxSize = min(len(data), 64)
	}
	for offset := 16; offset+4 <= boxSize; offset += 4 {
		brand := string(data[offset : offset+4])
		if brand == "avif" || brand == "avis" {
			return true
		}
	}
	return false
}

// ResolveCLIPaths 将命令行参数过滤掉选项开关后解析为去重的绝对路径。
func ResolveCLIPaths(args []string, workingDir string) []string {
	if len(args) == 0 {
		return nil
	}
	baseDir := strings.TrimSpace(workingDir)
	if baseDir == "" {
		baseDir, _ = os.Getwd()
	}

	resolved := make([]string, 0, len(args))
	for _, arg := range args {
		if arg == "" || strings.HasPrefix(arg, "-") {
			continue
		}
		candidate := arg
		if !filepath.IsAbs(candidate) && baseDir != "" {
			candidate = filepath.Join(baseDir, candidate)
		} else {
			candidate = filepath.Clean(candidate)
		}
		if abs, err := filepath.Abs(candidate); err == nil {
			candidate = abs
		}
		resolved = appendUniquePaths(resolved, []string{candidate})
	}
	return resolved
}

func appendUniquePaths(existing []string, incoming []string) []string {
	seen := make(map[string]struct{}, len(existing)+len(incoming))
	for _, p := range existing {
		seen[strings.ToLower(filepath.Clean(p))] = struct{}{}
	}
	for _, p := range incoming {
		clean := filepath.Clean(p)
		key := strings.ToLower(clean)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		existing = append(existing, clean)
	}
	return existing
}
