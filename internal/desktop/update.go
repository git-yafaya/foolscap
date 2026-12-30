// 本文件实现基于 GitHub Releases 的版本检查、代理失败直连回退、安装包完整性校验与提权更新启动。
package desktop

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"foolscap/internal/setup"
)

const (
	defaultUpdateAPIURL    = "https://api.github.com/repos/git-yafaya/foolscap/releases/latest"
	githubReleaseHost      = "github.com"
	githubReleasePathStart = "/git-yafaya/foolscap/releases/download/"
	githubObjectsHost      = "objects.githubusercontent.com"
	githubReleaseAssetHost = "release-assets.githubusercontent.com"
	installerAssetSuffix   = "-amd64-installer.exe"

	updateAPITimeout           = 10 * time.Second
	defaultDownloadIdleTimeout = 30 * time.Second
	updateDialTimeout          = 5 * time.Second
	maxResponseHdrTimeout      = 15 * time.Second
	maxUpdateRedirects         = 5
	maxUpdateResponseBytes     = 2 * 1024 * 1024
	maxInstallerBytes          = 200 * 1024 * 1024
	sha256HexLength            = 64
	updateTempFilePrefix       = "foolscap-update-"
	staleInstallerMaxAge       = 24 * time.Hour
)

var (
	errUntrustedUpdateURL  = errors.New("更新安装包来源不受信任，已拒绝下载。")
	errTooManyUpdateRedirs = errors.New("更新下载重定向次数过多。")
	errDownloadIdleTimeout = errors.New("下载长时间无响应，请检查网络后重试。")
	errOtherWindowOpen     = errors.New("请先关闭其他已打开的稿纸窗口，再执行更新。")
)

// UpdateInfo 表示 GitHub Releases 最新版本的检查结果与安装包下载信息。
type UpdateInfo struct {
	HasUpdate      bool   `json:"hasUpdate"`
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion"`
	PublishedAt    string `json:"publishedAt"`
	Notes          string `json:"notes"`
	AssetURL       string `json:"assetUrl"`
	AssetName      string `json:"assetName"`
	SHA256         string `json:"sha256"`
	ReleaseURL     string `json:"releaseUrl"`
}

type githubRelease struct {
	TagName     string        `json:"tag_name"`
	HTMLURL     string        `json:"html_url"`
	PublishedAt string        `json:"published_at"`
	Body        string        `json:"body"`
	Assets      []githubAsset `json:"assets"`
}

type githubAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Digest             string `json:"digest"`
}

type semVer struct {
	major      int
	minor      int
	patch      int
	prerelease string
}

// GetAppVersion 返回当前应用的规范版本号（不含前缀 v）。
func (a *App) GetAppVersion() string {
	return cleanVersionTag(a.effectiveVersion())
}

// GetPreviousVersion 返回安装程序在升级前记录的上一版本号（不含前缀 v），首次安装或未记录时返回空字符串。
func (a *App) GetPreviousVersion() string {
	a.mu.Lock()
	fn := a.readPreviousVersion
	a.mu.Unlock()

	if fn != nil {
		return cleanVersionTag(fn())
	}
	return cleanVersionTag(readInstalledPreviousVersion())
}

// CheckForUpdate 查询 GitHub Releases 最新版本，比对 SemVer 并返回可用安装包的元数据。
func (a *App) CheckForUpdate() (*UpdateInfo, error) {
	currentVer := cleanVersionTag(a.effectiveVersion())
	apiURL := strings.TrimSpace(a.updateAPIURL)
	if apiURL == "" {
		apiURL = defaultUpdateAPIURL
	}

	headers := map[string]string{
		"Accept":               "application/vnd.github+json",
		"User-Agent":           "Foolscap/" + currentVer,
		"X-GitHub-Api-Version": "2022-11-28",
	}

	resp, closeIdle, err := a.doHTTPWithProxyFallback(context.Background(), http.MethodGet, apiURL, headers, updateAPITimeout, nil)
	if err != nil {
		return nil, errors.New("无法连接更新服务器，请检查网络后重试。")
	}
	defer closeIdle()
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
		return nil, errors.New("检查更新请求过于频繁，请稍后再试。")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("检查更新失败（服务器返回 %d）。", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxUpdateResponseBytes+1))
	if err != nil {
		return nil, errors.New("读取版本信息失败，请稍后再试。")
	}
	if len(body) > maxUpdateResponseBytes {
		return nil, errors.New("版本信息响应异常，无法解析更新。")
	}

	var rel githubRelease
	if err := json.Unmarshal(body, &rel); err != nil {
		return nil, errors.New("无法解析更新服务器返回的版本信息。")
	}

	latestVer := cleanVersionTag(rel.TagName)
	assetName, assetURL, assetSHA256 := selectInstallerAsset(rel.Assets)
	hasUpdate := isNewerSemVer(currentVer, latestVer) && assetURL != ""

	return &UpdateInfo{
		HasUpdate:      hasUpdate,
		CurrentVersion: currentVer,
		LatestVersion:  latestVer,
		PublishedAt:    formatReleaseDate(rel.PublishedAt),
		Notes:          rel.Body,
		AssetURL:       assetURL,
		AssetName:      assetName,
		SHA256:         assetSHA256,
		ReleaseURL:     rel.HTMLURL,
	}, nil
}

// DownloadUpdate 校验下载地址并流式下载更新安装包至唯一临时文件，核验 SHA-256 后缓存待安装；已下载且校验一致时直接复用。
func (a *App) DownloadUpdate(info UpdateInfo) error {
	if a.hasOtherInstances() {
		return errOtherWindowOpen
	}
	if _, err := validateUpdateURL(info.AssetURL, a.allowUpdateURL); err != nil {
		return err
	}

	expectedSHA256 := ""
	if strings.TrimSpace(info.SHA256) != "" {
		expectedSHA256 = extractSHA256Digest(info.SHA256)
		if expectedSHA256 == "" {
			return errors.New("更新安装包的校验摘要格式无效。")
		}
	}

	cleanVer := cleanVersionTag(info.LatestVersion)
	trimmedAssetURL := strings.TrimSpace(info.AssetURL)

	// 若同版本安装包已在本次会话中下载且磁盘完整性校验通过，直接复用（取消 UAC 后重试无需重复下载）。
	a.mu.Lock()
	cachedPath := a.pendingInstallerPath
	cachedVer := a.pendingInstallerVersion
	cachedSHA := a.pendingInstallerSHA256
	cachedURL := a.pendingInstallerAssetURL
	a.mu.Unlock()

	if cachedPath != "" && cleanVer != "" && cachedVer == cleanVer && cachedURL == trimmedAssetURL {
		verifyHash := expectedSHA256
		if verifyHash == "" {
			verifyHash = cachedSHA
		}
		if verifyHash != "" && verifyFileSHA256(cachedPath, verifyHash) == nil {
			a.pruneStaleUpdateInstallers(filepath.Dir(cachedPath), cachedPath)
			return nil
		}
	}

	headers := map[string]string{
		"Accept":     "application/octet-stream",
		"User-Agent": "Foolscap/" + cleanVersionTag(a.effectiveVersion()),
	}
	checkRedirect := func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxUpdateRedirects {
			return errTooManyUpdateRedirs
		}
		if _, err := validateUpdateURL(req.URL.String(), a.allowUpdateURL); err != nil {
			return err
		}
		return nil
	}

	// 安装包下载不设总时长上限，仅约束连接、握手、响应头与连续无数据空闲超时，避免慢速网络下载到一半中断。
	downloadCtx, cancelDownload := context.WithCancel(context.Background())
	defer cancelDownload()

	resp, closeIdle, err := a.doHTTPWithProxyFallbackOptions(
		downloadCtx,
		http.MethodGet,
		info.AssetURL,
		headers,
		0,
		maxResponseHdrTimeout,
		checkRedirect,
	)
	if err != nil {
		if errors.Is(err, errUntrustedUpdateURL) {
			return errUntrustedUpdateURL
		}
		if errors.Is(err, errTooManyUpdateRedirs) {
			return errTooManyUpdateRedirs
		}
		return errors.New("下载更新安装包失败，请检查网络后重试。")
	}
	defer closeIdle()
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载更新安装包失败（服务器返回 %d）。", resp.StatusCode)
	}

	targetDir := a.updateDownloadDir
	if targetDir == "" {
		targetDir = os.TempDir()
	}
	safeVer := sanitizeVersionForFilename(info.LatestVersion)
	outFile, err := os.CreateTemp(targetDir, fmt.Sprintf("%s%s-*.exe", updateTempFilePrefix, safeVer))
	if err != nil {
		return errors.New("无法在临时目录创建更新安装程序。")
	}
	installerPath := outFile.Name()

	completed := false
	defer func() {
		if !completed {
			_ = outFile.Close()
			_ = os.Remove(installerPath)
		}
	}()

	idleReader := newIdleTimeoutReader(resp.Body, cancelDownload, a.effectiveDownloadIdleTimeout())
	defer idleReader.Stop()

	hasher := sha256.New()
	written, err := io.Copy(io.MultiWriter(outFile, hasher), io.LimitReader(idleReader, maxInstallerBytes+1))
	if err != nil {
		if errors.Is(err, errDownloadIdleTimeout) {
			return errors.New("下载更新安装包长时间无响应，请检查网络后重试。")
		}
		return errors.New("下载更新安装包中断，请稍后重试。")
	}
	if written == 0 || written > maxInstallerBytes {
		return errors.New("下载的更新安装包大小异常，已中止安装。")
	}
	if err := outFile.Close(); err != nil {
		return errors.New("写入更新安装包失败，请检查磁盘空间。")
	}

	actualSHA256 := hex.EncodeToString(hasher.Sum(nil))
	if expectedSHA256 != "" && !strings.EqualFold(actualSHA256, expectedSHA256) {
		_ = os.Remove(installerPath)
		return errors.New("更新安装包 SHA-256 校验未通过，已自动删除。")
	}
	completed = true

	// 下载完成后切换缓存指针，并清理上一份旧待安装临时文件与超过 24 小时的历史残留安装包。
	a.mu.Lock()
	oldPendingPath := a.pendingInstallerPath
	a.pendingInstallerPath = installerPath
	a.pendingInstallerVersion = cleanVer
	a.pendingInstallerSHA256 = actualSHA256
	a.pendingInstallerAssetURL = trimmedAssetURL
	a.mu.Unlock()

	if oldPendingPath != "" && oldPendingPath != installerPath {
		_ = os.Remove(oldPendingPath)
	}
	a.pruneStaleUpdateInstallers(targetDir, installerPath)
	return nil
}

// ApplyDownloadedUpdate 校验已缓存安装包后通过 UAC 提权启动静默更新；用户取消授权时保留缓存以支持秒级重试。
func (a *App) ApplyDownloadedUpdate() (bool, error) {
	if a.hasOtherInstances() {
		return false, errOtherWindowOpen
	}

	a.mu.Lock()
	installerPath := a.pendingInstallerPath
	expectedSHA256 := a.pendingInstallerSHA256
	a.mu.Unlock()

	if strings.TrimSpace(installerPath) == "" {
		return false, errors.New("未找到已下载的更新安装包，请重新下载。")
	}

	info, statErr := os.Stat(installerPath)
	if statErr != nil || info.IsDir() || !info.Mode().IsRegular() || info.Size() <= 0 {
		a.clearPendingInstaller(installerPath, false)
		return false, errors.New("未找到已下载的更新安装包，请重新下载。")
	}
	if expectedSHA256 != "" && verifyFileSHA256(installerPath, expectedSHA256) != nil {
		a.clearPendingInstaller(installerPath, true)
		return false, errors.New("更新安装包 SHA-256 校验未通过，已自动删除。")
	}

	args := a.buildUpdateInstallerArgs()
	launcher := a.launchInstaller
	if launcher == nil {
		launcher = launchInstallerElevated
	}
	started, launchErr := launcher(installerPath, args, filepath.Dir(installerPath))
	if started {
		a.clearPendingInstaller(installerPath, false)
		return true, nil
	}
	if launchErr != nil {
		a.clearPendingInstaller(installerPath, true)
		return false, launchErr
	}
	// 用户取消 UAC 授权时保留已校验的临时安装包，方便再次点击直接拉起安装。
	return false, nil
}

// DownloadAndApplyUpdate 保留旧版一步下载并启动更新接口以兼容既有调用方与测试。
func (a *App) DownloadAndApplyUpdate(info UpdateInfo) (bool, error) {
	if err := a.DownloadUpdate(info); err != nil {
		return false, err
	}
	return a.ApplyDownloadedUpdate()
}

func (a *App) clearPendingInstaller(expectedPath string, removeFile bool) {
	a.mu.Lock()
	if expectedPath == "" || a.pendingInstallerPath == expectedPath {
		a.pendingInstallerPath = ""
		a.pendingInstallerVersion = ""
		a.pendingInstallerSHA256 = ""
		a.pendingInstallerAssetURL = ""
	}
	a.mu.Unlock()
	if removeFile && expectedPath != "" {
		_ = os.Remove(expectedPath)
	}
}

func (a *App) buildUpdateInstallerArgs() string {
	args := fmt.Sprintf("/S --wait-pid=%d --relaunch", os.Getpid())
	if targetDir := a.detectRunningInstallDir(); targetDir != "" {
		// 去除末尾反斜杠，避免 Windows CommandLineToArgvW 把 \" 解析为转义引号。
		cleanDir := strings.TrimRight(filepath.Clean(targetDir), `\`)
		if cleanDir != "" && !strings.ContainsAny(cleanDir, "\"\r\n") {
			args += fmt.Sprintf(` --target-dir="%s"`, cleanDir)
		}
	}
	return args
}

// detectRunningInstallDir 仅当当前运行的程序目录存在常规 uninstall.exe 时返回该精确目录，避免把散落便携版目录当作安装目录。
func (a *App) detectRunningInstallDir() string {
	exePath, err := a.resolveSelfExecutable()
	if err != nil || strings.TrimSpace(exePath) == "" {
		return ""
	}
	exeDir := filepath.Clean(filepath.Dir(exePath))
	if exeDir == "" || !filepath.IsAbs(exeDir) {
		return ""
	}
	uninstInfo, err := os.Stat(filepath.Join(exeDir, setup.UninstallExeName))
	if err != nil || uninstInfo.IsDir() || !uninstInfo.Mode().IsRegular() {
		return ""
	}
	return exeDir
}

func (a *App) updateNow() time.Time {
	if a.updateNowFn != nil {
		return a.updateNowFn()
	}
	return time.Now()
}

// pruneStaleUpdateInstallers 尽力清理临时目录中超过 24 小时的历史更新安装包，忽略被占用的文件。
func (a *App) pruneStaleUpdateInstallers(dir string, keepPath string) {
	if strings.TrimSpace(dir) == "" {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	now := a.updateNow()
	cleanKeep := ""
	if keepPath != "" {
		cleanKeep = filepath.Clean(keepPath)
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		lower := strings.ToLower(name)
		if !strings.HasPrefix(lower, updateTempFilePrefix) || !strings.HasSuffix(lower, ".exe") {
			continue
		}
		fullPath := filepath.Clean(filepath.Join(dir, name))
		if cleanKeep != "" && strings.EqualFold(fullPath, cleanKeep) {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr != nil || !info.Mode().IsRegular() {
			continue
		}
		if now.Sub(info.ModTime()) > staleInstallerMaxAge {
			_ = os.Remove(fullPath)
		}
	}
}

func verifyFileSHA256(filePath string, expectedHex string) error {
	info, err := os.Stat(filePath)
	if err != nil {
		return err
	}
	if info.IsDir() || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxInstallerBytes {
		return errors.New("invalid installer file")
	}
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()

	hasher := sha256.New()
	written, err := io.Copy(hasher, io.LimitReader(f, maxInstallerBytes+1))
	if err != nil || written <= 0 || written > maxInstallerBytes {
		return errors.New("failed to hash installer file")
	}
	if expectedHex != "" {
		actual := hex.EncodeToString(hasher.Sum(nil))
		if !strings.EqualFold(actual, expectedHex) {
			return errors.New("sha256 mismatch")
		}
	}
	return nil
}

func (a *App) effectiveVersion() string {
	if strings.TrimSpace(a.currentVersion) != "" {
		return a.currentVersion
	}
	return setup.Version
}

func (a *App) effectiveDownloadIdleTimeout() time.Duration {
	if a.downloadIdleTimeout > 0 {
		return a.downloadIdleTimeout
	}
	return defaultDownloadIdleTimeout
}

func (a *App) hasOtherInstances() bool {
	if a.hasOtherInstancesFn != nil {
		return a.hasOtherInstancesFn()
	}
	return hasOtherAppInstancesOS()
}

// idleTimeoutReader 监控响应体读取期间的连续无数据空闲时长；有数据即重置计时，持续停滞时取消请求上下文以解除阻塞。
type idleTimeoutReader struct {
	r        io.Reader
	timeout  time.Duration
	mu       sync.Mutex
	timer    *time.Timer
	timedOut bool
	closed   bool
}

func newIdleTimeoutReader(r io.Reader, cancel context.CancelFunc, timeout time.Duration) *idleTimeoutReader {
	if timeout <= 0 {
		timeout = defaultDownloadIdleTimeout
	}
	ir := &idleTimeoutReader{
		r:       r,
		timeout: timeout,
	}
	ir.timer = time.AfterFunc(timeout, func() {
		ir.mu.Lock()
		if ir.closed {
			ir.mu.Unlock()
			return
		}
		ir.timedOut = true
		ir.mu.Unlock()
		if cancel != nil {
			cancel()
		}
	})
	return ir
}

func (ir *idleTimeoutReader) Read(p []byte) (int, error) {
	n, err := ir.r.Read(p)
	if n > 0 {
		ir.mu.Lock()
		if !ir.closed && ir.timer != nil {
			ir.timer.Reset(ir.timeout)
		}
		ir.mu.Unlock()
	}
	if err != nil && !errors.Is(err, io.EOF) {
		ir.mu.Lock()
		wasTimedOut := ir.timedOut
		ir.mu.Unlock()
		if wasTimedOut {
			return n, errDownloadIdleTimeout
		}
	}
	return n, err
}

func (ir *idleTimeoutReader) Stop() {
	ir.mu.Lock()
	ir.closed = true
	t := ir.timer
	ir.timer = nil
	ir.mu.Unlock()
	if t != nil {
		t.Stop()
	}
}

// doHTTPWithProxyFallback 优先按环境变量代理发起请求；若代理连接失败则自动回退直连重试一次。
func (a *App) doHTTPWithProxyFallback(
	ctx context.Context,
	method string,
	rawURL string,
	headers map[string]string,
	timeout time.Duration,
	checkRedirect func(*http.Request, []*http.Request) error,
) (*http.Response, func(), error) {
	return a.doHTTPWithProxyFallbackOptions(ctx, method, rawURL, headers, timeout, maxResponseHdrTimeout, checkRedirect)
}

func (a *App) doHTTPWithProxyFallbackOptions(
	ctx context.Context,
	method string,
	rawURL string,
	headers map[string]string,
	timeout time.Duration,
	headerTimeout time.Duration,
	checkRedirect func(*http.Request, []*http.Request) error,
) (*http.Response, func(), error) {
	proxyFunc := a.updateProxyFunc
	if proxyFunc == nil {
		envProxyFn := a.envProxyFunc
		readSysProxy := a.readSystemProxyFn
		proxyFunc = func(req *http.Request) (*url.URL, error) {
			return resolveProxyWithSystemFallback(req, envProxyFn, readSysProxy)
		}
	}

	probeReq, err := buildUpdateRequest(ctx, method, rawURL, headers)
	if err != nil {
		return nil, func() {}, err
	}

	proxyURL, _ := proxyFunc(probeReq)
	if proxyURL != nil {
		proxyTransport := newUpdateTransport(proxyFunc, timeout, headerTimeout)
		proxyClient := &http.Client{
			Transport:     proxyTransport,
			Timeout:       timeout,
			CheckRedirect: checkRedirect,
		}
		resp, reqErr := proxyClient.Do(probeReq)
		if reqErr == nil {
			return resp, proxyTransport.CloseIdleConnections, nil
		}
		proxyTransport.CloseIdleConnections()
		if ctx.Err() != nil ||
			errors.Is(reqErr, errUntrustedUpdateURL) ||
			errors.Is(reqErr, errTooManyUpdateRedirs) ||
			errors.Is(reqErr, errUntrustedFontURL) ||
			errors.Is(reqErr, errTooManyFontRedirs) {
			return nil, func() {}, reqErr
		}
		// 代理阶段发生任意传输错误（如本机代理未启动、localhost 解析差异或 CONNECT 502/EOF）时自动回退直连重试一次。
	}

	directReq, err := buildUpdateRequest(ctx, method, rawURL, headers)
	if err != nil {
		return nil, func() {}, err
	}
	directTransport := newUpdateTransport(nil, timeout, headerTimeout)
	directClient := &http.Client{
		Transport:     directTransport,
		Timeout:       timeout,
		CheckRedirect: checkRedirect,
	}
	resp, err := directClient.Do(directReq)
	if err != nil {
		directTransport.CloseIdleConnections()
		return nil, func() {}, err
	}
	return resp, directTransport.CloseIdleConnections, nil
}

func buildUpdateRequest(ctx context.Context, method, rawURL string, headers map[string]string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, rawURL, nil)
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	return req, nil
}

func newUpdateTransport(proxyFunc func(*http.Request) (*url.URL, error), timeout time.Duration, maxHdrTimeout time.Duration) *http.Transport {
	if maxHdrTimeout <= 0 {
		maxHdrTimeout = maxResponseHdrTimeout
	}
	// 当 timeout == 0（流式下载不设总时长上限）时仍保留 ResponseHeaderTimeout，避免响应头阶段无限阻塞。
	headerTimeout := maxHdrTimeout
	if timeout > 0 {
		headerTimeout = min(timeout, maxHdrTimeout)
	}
	return &http.Transport{
		Proxy: proxyFunc,
		DialContext: (&net.Dialer{
			Timeout:   updateDialTimeout,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout:   updateDialTimeout,
		ResponseHeaderTimeout: headerTimeout,
		ForceAttemptHTTP2:     true,
	}
}

// validateUpdateURL 校验更新下载地址是否属于受信任的 GitHub 官方发布地址白名单。
func validateUpdateURL(rawURL string, extraAllow func(*url.URL) bool) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, errors.New("更新安装包下载地址为空。")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, errors.New("更新安装包下载地址无效。")
	}
	if extraAllow != nil && extraAllow(parsed) {
		return parsed, nil
	}
	if !isAllowedGitHubUpdateURL(parsed) {
		return nil, errUntrustedUpdateURL
	}
	return parsed, nil
}

func isAllowedGitHubUpdateURL(u *url.URL) bool {
	if u == nil || !strings.EqualFold(u.Scheme, "https") || u.Opaque != "" || u.User != nil || u.Port() != "" {
		return false
	}
	if strings.Contains(u.Path, "..") || strings.Contains(u.RawPath, "..") ||
		strings.Contains(u.Path, `\`) || strings.Contains(u.RawPath, `\`) {
		return false
	}

	host := strings.ToLower(u.Hostname())
	cleanPath := path.Clean(u.Path)
	switch host {
	case githubReleaseHost:
		return strings.HasPrefix(cleanPath, githubReleasePathStart) && len(cleanPath) > len(githubReleasePathStart)
	case githubObjectsHost, githubReleaseAssetHost:
		return strings.HasPrefix(cleanPath, "/") && cleanPath != "/"
	default:
		return false
	}
}

func selectInstallerAsset(assets []githubAsset) (name, downloadURL, sha256Hex string) {
	for _, asset := range assets {
		if !strings.HasSuffix(strings.ToLower(strings.TrimSpace(asset.Name)), installerAssetSuffix) {
			continue
		}
		return strings.TrimSpace(asset.Name), strings.TrimSpace(asset.BrowserDownloadURL), extractSHA256Digest(asset.Digest)
	}
	return "", "", ""
}

func extractSHA256Digest(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "sha256:") {
		trimmed = strings.TrimSpace(trimmed[len("sha256:"):])
	}
	if !isValidSHA256Hex(trimmed) {
		return ""
	}
	return strings.ToLower(trimmed)
}

func isValidSHA256Hex(s string) bool {
	if len(s) != sha256HexLength {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func cleanVersionTag(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "v") || strings.HasPrefix(trimmed, "V") {
		return trimmed[1:]
	}
	return trimmed
}

// formatReleaseDate 从 GitHub Release 的 published_at 时间戳中提取 YYYY-MM-DD 日期，无效时返回空串。
func formatReleaseDate(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if ts, err := time.Parse(time.RFC3339, trimmed); err == nil {
		return ts.Format("2006-01-02")
	}
	if d, err := time.Parse("2006-01-02", trimmed); err == nil {
		return d.Format("2006-01-02")
	}
	return ""
}

func sanitizeVersionForFilename(ver string) string {
	cleaned := cleanVersionTag(ver)
	var b strings.Builder
	for i := 0; i < len(cleaned); i++ {
		c := cleaned[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '.' || c == '_' || c == '-' {
			b.WriteByte(c)
		}
	}
	result := strings.Trim(b.String(), "._-")
	if result == "" {
		return "latest"
	}
	return result
}

func parseSemVer(raw string) (semVer, bool) {
	core := cleanVersionTag(raw)
	if core == "" {
		return semVer{}, false
	}
	core, _, _ = strings.Cut(core, "+")
	core, pre, _ := strings.Cut(core, "-")
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return semVer{}, false
	}
	var nums [3]int
	for i, part := range parts {
		if part == "" {
			return semVer{}, false
		}
		for j := 0; j < len(part); j++ {
			if part[j] < '0' || part[j] > '9' {
				return semVer{}, false
			}
		}
		val, err := strconv.Atoi(part)
		if err != nil || val < 0 {
			return semVer{}, false
		}
		nums[i] = val
	}
	return semVer{
		major:      nums[0],
		minor:      nums[1],
		patch:      nums[2],
		prerelease: pre,
	}, true
}

// isNewerSemVer 比较语义化版本号，仅当 latest 严格高于 current 时返回 true。
func isNewerSemVer(current, latest string) bool {
	cur, okCur := parseSemVer(current)
	lat, okLat := parseSemVer(latest)
	if !okCur || !okLat {
		return false
	}
	if lat.major != cur.major {
		return lat.major > cur.major
	}
	if lat.minor != cur.minor {
		return lat.minor > cur.minor
	}
	if lat.patch != cur.patch {
		return lat.patch > cur.patch
	}
	// 同主次修订号下，正式版高于预发布版；其余情况不视为更新。
	return cur.prerelease != "" && lat.prerelease == ""
}
