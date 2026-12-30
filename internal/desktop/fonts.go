// 本文件实现字体目录状态查询、多镜像按需下载免费商用开源字体、本地字体缓存读取以及用户本地字体文件的导入与移除。
package desktop

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

const (
	fontsDirName                = "fonts"
	managedFontsDirName         = "managed"
	importedFontsDirName        = "imported"
	importedManifestName        = "manifest.json"
	fontResponseHeaderTimeout   = 8 * time.Second
	maxManagedFontBytes         = 45 * 1024 * 1024
	maxImportedFontBytes        = 50 * 1024 * 1024
	maxFontTarballBytes         = 25 * 1024 * 1024
	maxFontTarballExpandedBytes = 64 * 1024 * 1024
	maxFontRedirects            = 5
	fontMagicHeaderBytes        = 4
	importedIDHashHexLen        = 12
	maxFontDisplayNameRune      = 80

	fontFormatTrueType = "truetype"
	fontFormatOpenType = "opentype"
	fontFormatWOFF2    = "woff2"
)

var (
	errUntrustedFontURL  = errors.New("字体下载地址不受信任，已拒绝下载。")
	errTooManyFontRedirs = errors.New("字体下载重定向次数过多。")
	errInvalidFontFile   = errors.New("所选文件不是有效的字体文件（仅支持 TTF、OTF 或 WOFF2）。")

	cachedManagedExts = []string{".woff2", ".ttf", ".otf", ".ttc"}
)

// ImportedFontMeta 表示用户手动导入并缓存在本地目录中的字体元数据。
type ImportedFontMeta struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Family   string `json:"family"`
	FileName string `json:"fileName"`
	Format   string `json:"format"`
}

// FontCatalogState 表示本机已下载托管字体与已导入本地字体的当前状态。
type FontCatalogState struct {
	DownloadedIDs []string           `json:"downloadedIds"`
	Imported      []ImportedFontMeta `json:"imported"`
}

// FontBinaryPayload 表示返回给前端通过 FontFace 注册的字体元数据与内容；读取较大的缓存字体时以 BlobToken 代替 Base64。
type FontBinaryPayload struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	Family     string `json:"family"`
	Format     string `json:"format"`
	Base64Data string `json:"base64Data,omitempty"`
	BlobToken  string `json:"blobToken,omitempty"`
}

type managedFontSource struct {
	URL      string
	TarEntry string
}

type managedFontSpec struct {
	ID      string
	Label   string
	Family  string
	Sources []managedFontSource
}

var managedFontOrder = []string{
	"lxgw-wenkai-mono",
	"lxgw-neozhisong",
	"jetbrains-mono",
	"ibm-plex-mono",
}

// defaultManagedFontCatalog 定义 4 款经无代理实测核验的免费商用开源字体（SIL OFL 1.1）及多镜像容灾地址白名单。
var defaultManagedFontCatalog = map[string]managedFontSpec{
	"lxgw-wenkai-mono": {
		ID:     "lxgw-wenkai-mono",
		Label:  "霞鹜文楷等宽",
		Family: "LXGW WenKai Mono",
		Sources: []managedFontSource{
			{URL: "https://cdn.jsdelivr.net/gh/lxgw/LxgwWenKai-Lite@v1.530/fonts/TTF/LXGWWenKaiMonoLite-Regular.ttf"},
			{URL: "https://testingcf.jsdelivr.net/gh/lxgw/LxgwWenKai-Lite@v1.530/fonts/TTF/LXGWWenKaiMonoLite-Regular.ttf"},
			{URL: "https://fastly.jsdelivr.net/gh/lxgw/LxgwWenKai-Lite@v1.530/fonts/TTF/LXGWWenKaiMonoLite-Regular.ttf"},
			{URL: "https://gcore.jsdelivr.net/gh/lxgw/LxgwWenKai-Lite@v1.530/fonts/TTF/LXGWWenKaiMonoLite-Regular.ttf"},
			{URL: "https://github.com/lxgw/LxgwWenKai-Lite/releases/download/v1.530/LXGWWenKaiMonoLite-Regular.ttf"},
			{URL: "https://raw.githubusercontent.com/lxgw/LxgwWenKai-Lite/v1.530/fonts/TTF/LXGWWenKaiMonoLite-Regular.ttf"},
		},
	},
	"lxgw-neozhisong": {
		ID:     "lxgw-neozhisong",
		Label:  "霞鹜新致宋",
		Family: "LXGW Neo ZhiSong",
		Sources: []managedFontSource{
			{
				URL:      "https://registry.npmmirror.com/lxgw-neo-zhisong-webfont/-/lxgw-neo-zhisong-webfont-1.0.0.tgz",
				TarEntry: "package/fonts/LXGWNeoZhiSong.woff2",
			},
			{URL: "https://cdn.jsdelivr.net/npm/lxgw-neo-zhisong-webfont@1.0.0/fonts/LXGWNeoZhiSong.woff2"},
			{URL: "https://fastly.jsdelivr.net/npm/lxgw-neo-zhisong-webfont@1.0.0/fonts/LXGWNeoZhiSong.woff2"},
			{URL: "https://testingcf.jsdelivr.net/npm/lxgw-neo-zhisong-webfont@1.0.0/fonts/LXGWNeoZhiSong.woff2"},
			{URL: "https://unpkg.com/lxgw-neo-zhisong-webfont@1.0.0/fonts/LXGWNeoZhiSong.woff2"},
			{URL: "https://github.com/lxgw/LxgwNeoZhiSong/releases/download/v1.071/LXGWNeoZhiSong.ttf"},
		},
	},
	"jetbrains-mono": {
		ID:     "jetbrains-mono",
		Label:  "JetBrains Mono",
		Family: "JetBrains Mono",
		Sources: []managedFontSource{
			{URL: "https://cdn.jsdelivr.net/gh/JetBrains/JetBrainsMono@v2.304/fonts/webfonts/JetBrainsMono-Regular.woff2"},
			{URL: "https://fastly.jsdelivr.net/gh/JetBrains/JetBrainsMono@v2.304/fonts/webfonts/JetBrainsMono-Regular.woff2"},
			{URL: "https://testingcf.jsdelivr.net/gh/JetBrains/JetBrainsMono@v2.304/fonts/webfonts/JetBrainsMono-Regular.woff2"},
			{URL: "https://unpkg.com/jetbrains-mono@1.0.6/fonts/webfonts/JetBrainsMono-Regular.woff2"},
			{
				URL:      "https://registry.npmmirror.com/jetbrains-mono/-/jetbrains-mono-1.0.6.tgz",
				TarEntry: "package/fonts/webfonts/JetBrainsMono-Regular.woff2",
			},
			{URL: "https://raw.githubusercontent.com/JetBrains/JetBrainsMono/v2.304/fonts/webfonts/JetBrainsMono-Regular.woff2"},
		},
	},
	"ibm-plex-mono": {
		ID:     "ibm-plex-mono",
		Label:  "IBM Plex Mono",
		Family: "IBM Plex Mono",
		Sources: []managedFontSource{
			{URL: "https://cdn.jsdelivr.net/npm/@ibm/plex-mono@2.5.0/fonts/complete/woff2/IBMPlexMono-Regular.woff2"},
			{URL: "https://fastly.jsdelivr.net/npm/@ibm/plex-mono@2.5.0/fonts/complete/woff2/IBMPlexMono-Regular.woff2"},
			{URL: "https://testingcf.jsdelivr.net/npm/@ibm/plex-mono@2.5.0/fonts/complete/woff2/IBMPlexMono-Regular.woff2"},
			{URL: "https://unpkg.com/@ibm/plex-mono@2.5.0/fonts/complete/woff2/IBMPlexMono-Regular.woff2"},
			{
				URL:      "https://registry.npmmirror.com/@ibm/plex-mono/-/plex-mono-2.5.0.tgz",
				TarEntry: "package/fonts/complete/woff2/IBMPlexMono-Regular.woff2",
			},
			{URL: "https://raw.githubusercontent.com/IBM/plex/master/packages/plex-mono/fonts/complete/woff2/IBMPlexMono-Regular.woff2"},
		},
	},
}

// ListSystemFonts 枚举本机已安装的系统字体名称列表（排除竖排 @ 字体，去重并排序）。
func (a *App) ListSystemFonts() ([]string, error) {
	return listSystemFontsOS()
}

// GetFontsState 扫描 %AppData%\Foolscap\fonts，返回已缓存的托管字体 ID 与有效导入字体列表。
func (a *App) GetFontsState() (*FontCatalogState, error) {
	fontsDir, err := a.resolveFontsBaseDir()
	if err != nil {
		return nil, err
	}

	a.fontMu.Lock()
	defer a.fontMu.Unlock()

	catalog := a.effectiveManagedCatalog()
	managedDir := filepath.Join(fontsDir, managedFontsDirName)
	downloaded := make([]string, 0, len(managedFontOrder))
	seen := make(map[string]bool, len(managedFontOrder))

	checkManaged := func(spec managedFontSpec) {
		if seen[spec.ID] {
			return
		}
		seen[spec.ID] = true
		if findCachedManagedFontPath(managedDir, spec.ID) != "" {
			downloaded = append(downloaded, spec.ID)
		}
	}
	for _, id := range managedFontOrder {
		if spec, ok := catalog[id]; ok {
			checkManaged(spec)
		}
	}
	for _, spec := range catalog {
		checkManaged(spec)
	}

	importedDir := filepath.Join(fontsDir, importedFontsDirName)
	imported := loadValidImportedManifest(importedDir)

	return &FontCatalogState{
		DownloadedIDs: downloaded,
		Imported:      imported,
	}, nil
}

// DownloadManagedFont 按白名单多镜像容灾下载指定免费商用开源字体，校验文件头后原子缓存到本地并返回 Base64 数据。
func (a *App) DownloadManagedFont(fontID string) (*FontBinaryPayload, error) {
	id := strings.TrimSpace(fontID)
	spec, ok := a.effectiveManagedCatalog()[id]
	if !ok {
		return nil, errors.New("不支持下载该字体。")
	}

	fontsDir, err := a.resolveFontsBaseDir()
	if err != nil {
		return nil, err
	}

	headers := map[string]string{
		"Accept":     "application/octet-stream,*/*",
		"User-Agent": "Foolscap/" + cleanVersionTag(a.effectiveVersion()),
	}
	checkRedirect := func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxFontRedirects {
			return errTooManyFontRedirs
		}
		if err := validateFontDownloadURL(req.URL.String(), true, a.allowFontURL); err != nil {
			return err
		}
		return nil
	}

	var data []byte
	var format string
	var canonicalExt string
	var lastErr error
	for _, src := range spec.Sources {
		if err := validateFontDownloadURL(src.URL, false, a.allowFontURL); err != nil {
			lastErr = err
			continue
		}
		body, readErr := a.fetchManagedFontSource(src, headers, checkRedirect)
		if readErr != nil {
			lastErr = readErr
			continue
		}
		detectedFmt, detectedExt, valid := detectFontFormat(body)
		if !valid {
			lastErr = errors.New("下载的字体文件校验未通过，请稍后重试。")
			continue
		}
		data = body
		format = detectedFmt
		canonicalExt = detectedExt
		lastErr = nil
		break
	}

	if lastErr != nil || len(data) == 0 {
		if errors.Is(lastErr, errUntrustedFontURL) {
			return nil, errUntrustedFontURL
		}
		if errors.Is(lastErr, errTooManyFontRedirs) {
			return nil, errTooManyFontRedirs
		}
		return nil, errors.New("下载字体失败，请检查网络连接后重试。")
	}

	a.fontMu.Lock()
	defer a.fontMu.Unlock()

	managedDir := filepath.Join(fontsDir, managedFontsDirName)
	if err := os.MkdirAll(managedDir, 0o755); err != nil {
		return nil, errors.New("无法创建字体缓存目录。")
	}
	targetPath := filepath.Join(managedDir, spec.ID+canonicalExt)
	if _, err := writeFileAtomic(targetPath, data); err != nil {
		return nil, errors.New("无法保存字体缓存，磁盘空间可能不足。")
	}
	// 清理同一托管字体遗留的旧格式缓存文件（例如旧版 .ttf 替换为新版 .woff2）。
	for _, ext := range cachedManagedExts {
		if ext == canonicalExt {
			continue
		}
		_ = os.Remove(filepath.Join(managedDir, spec.ID+ext))
	}

	return &FontBinaryPayload{
		ID:         spec.ID,
		Label:      spec.Label,
		Family:     spec.Family,
		Format:     format,
		Base64Data: base64.StdEncoding.EncodeToString(data),
	}, nil
}

// LoadCachedFont 从本地缓存目录读取已下载的托管字体或已导入的本地字体，支持完全离线加载。
func (a *App) LoadCachedFont(source string, id string) (*FontBinaryPayload, error) {
	fontsDir, err := a.resolveFontsBaseDir()
	if err != nil {
		return nil, err
	}

	cleanSource := strings.ToLower(strings.TrimSpace(source))
	cleanID := strings.TrimSpace(id)

	a.fontMu.Lock()
	defer a.fontMu.Unlock()

	switch cleanSource {
	case managedFontsDirName:
		spec, ok := a.effectiveManagedCatalog()[cleanID]
		if !ok {
			return nil, errors.New("未找到对应的托管字体。")
		}
		managedDir := filepath.Join(fontsDir, managedFontsDirName)
		filePath := findCachedManagedFontPath(managedDir, spec.ID)
		if filePath == "" {
			return nil, errors.New("该字体尚未下载。")
		}
		payload := &FontBinaryPayload{ID: spec.ID, Label: spec.Label, Family: spec.Family}
		if err := a.fillCachedFontContent(payload, filePath, maxManagedFontBytes); err != nil {
			return nil, errors.New("无法读取已缓存的字体文件，请重新下载。")
		}
		return payload, nil

	case importedFontsDirName:
		if !validStoreKeyPattern.MatchString(cleanID) {
			return nil, errors.New("无效的字体标识。")
		}
		importedDir := filepath.Join(fontsDir, importedFontsDirName)
		entries := loadValidImportedManifest(importedDir)
		for _, entry := range entries {
			if entry.ID != cleanID {
				continue
			}
			filePath := filepath.Join(importedDir, entry.FileName)
			payload := &FontBinaryPayload{ID: entry.ID, Label: entry.Label, Family: entry.Family}
			if err := a.fillCachedFontContent(payload, filePath, maxImportedFontBytes); err != nil {
				return nil, errors.New("无法读取已导入的本地字体文件。")
			}
			return payload, nil
		}
		return nil, errors.New("未找到已导入的字体文件。")

	default:
		return nil, errors.New("不支持的字体来源类型。")
	}
}

// ImportLocalFont 弹出系统文件选择框导入本地 TTF/OTF/WOFF2 字体，校验后缓存到应用数据目录；取消时返回 nil, nil。
func (a *App) ImportLocalFont() (*FontBinaryPayload, error) {
	ctx := a.currentContext()
	var selected string
	var err error
	if a.pickFontFile != nil {
		selected, err = a.pickFontFile(ctx)
	} else {
		if ctx == nil {
			return nil, errors.New("窗口尚未就绪。")
		}
		selected, err = runtime.OpenFileDialog(ctx, runtime.OpenDialogOptions{
			Title: "导入字体文件",
			Filters: []runtime.FileFilter{
				{
					DisplayName: "字体文件 (*.ttf;*.otf;*.woff2)",
					Pattern:     "*.ttf;*.otf;*.woff2",
				},
			},
		})
	}
	if err != nil {
		return nil, errors.New("无法打开字体文件选择框。")
	}
	if strings.TrimSpace(selected) == "" {
		return nil, nil
	}
	return a.importLocalFontFromPath(selected)
}

// importLocalFontFromPath 校验指定路径的本地字体文件、提取字体族名称并原子写入缓存目录与清单。
func (a *App) importLocalFontFromPath(srcPath string) (*FontBinaryPayload, error) {
	cleanSrc := filepath.Clean(strings.TrimSpace(srcPath))
	if cleanSrc == "" {
		return nil, errors.New("字体文件路径不能为空。")
	}

	info, err := os.Stat(cleanSrc)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, errors.New("找不到所选的字体文件。")
		}
		return nil, errors.New("无法读取所选字体文件，请检查权限。")
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 {
		return nil, errInvalidFontFile
	}
	if info.Size() > maxImportedFontBytes {
		return nil, errors.New("字体文件超过 50 MB，暂不支持导入。")
	}

	f, err := os.Open(cleanSrc)
	if err != nil {
		return nil, errors.New("无法打开所选字体文件，请检查权限。")
	}
	data, readErr := io.ReadAll(io.LimitReader(f, maxImportedFontBytes+1))
	_ = f.Close()
	if readErr != nil {
		return nil, errors.New("读取所选字体文件失败。")
	}
	if int64(len(data)) > maxImportedFontBytes {
		return nil, errors.New("字体文件超过 50 MB，暂不支持导入。")
	}

	format, canonicalExt, valid := detectFontFormat(data)
	if !valid {
		return nil, errInvalidFontFile
	}

	sum := sha256.Sum256(data)
	id := "imp-" + hex.EncodeToString(sum[:])[:importedIDHashHexLen]
	fileName := id + canonicalExt

	label := extractFontDisplayName(data, cleanSrc)

	fontsDir, err := a.resolveFontsBaseDir()
	if err != nil {
		return nil, err
	}

	a.fontMu.Lock()
	defer a.fontMu.Unlock()

	importedDir := filepath.Join(fontsDir, importedFontsDirName)
	if err := os.MkdirAll(importedDir, 0o755); err != nil {
		return nil, errors.New("无法创建本地字体缓存目录。")
	}

	entries := loadValidImportedManifest(importedDir)
	label = disambiguateImportedFontLabel(label, cleanSrc, id, entries)
	family := sanitizeCSSFamilyName(label, id)

	targetPath := filepath.Join(importedDir, fileName)
	if _, err := writeFileAtomic(targetPath, data); err != nil {
		return nil, errors.New("无法保存导入的字体文件，磁盘空间可能不足。")
	}

	meta := ImportedFontMeta{
		ID:       id,
		Label:    label,
		Family:   family,
		FileName: fileName,
		Format:   format,
	}
	updated := false
	for i := range entries {
		if entries[i].ID == id {
			entries[i] = meta
			updated = true
			break
		}
	}
	if !updated {
		entries = append(entries, meta)
	}
	if err := saveImportedManifest(importedDir, entries); err != nil {
		return nil, errors.New("无法更新已导入字体清单。")
	}

	return &FontBinaryPayload{
		ID:         meta.ID,
		Label:      meta.Label,
		Family:     meta.Family,
		Format:     meta.Format,
		Base64Data: base64.StdEncoding.EncodeToString(data),
	}, nil
}

// RemoveImportedFont 删除指定已导入本地字体文件并原子更新清单。
func (a *App) RemoveImportedFont(id string) error {
	cleanID := strings.TrimSpace(id)
	if !validStoreKeyPattern.MatchString(cleanID) {
		return errors.New("无效的字体标识。")
	}

	fontsDir, err := a.resolveFontsBaseDir()
	if err != nil {
		return err
	}

	a.fontMu.Lock()
	defer a.fontMu.Unlock()

	importedDir := filepath.Join(fontsDir, importedFontsDirName)
	entries := loadRawImportedManifest(importedDir)
	remaining := make([]ImportedFontMeta, 0, len(entries))
	for _, entry := range entries {
		if entry.ID == cleanID {
			if isSafeImportedFileName(entry.FileName) {
				_ = os.Remove(filepath.Join(importedDir, entry.FileName))
			}
			continue
		}
		if isSafeImportedFileName(entry.FileName) && validStoreKeyPattern.MatchString(entry.ID) {
			if _, statErr := os.Stat(filepath.Join(importedDir, entry.FileName)); statErr == nil {
				remaining = append(remaining, entry)
			}
		}
	}

	if _, err := os.Stat(importedDir); os.IsNotExist(err) {
		return nil
	}
	if err := saveImportedManifest(importedDir, remaining); err != nil {
		return errors.New("无法更新已导入字体清单。")
	}
	return nil
}

func (a *App) resolveFontsBaseDir() (string, error) {
	baseDir := a.dataDir
	if baseDir == "" {
		cfgDir, err := os.UserConfigDir()
		if err != nil {
			return "", errors.New("无法定位用户配置目录。")
		}
		baseDir = filepath.Join(cfgDir, appDataDirName)
	}
	return filepath.Join(baseDir, fontsDirName), nil
}

func (a *App) effectiveManagedCatalog() map[string]managedFontSpec {
	if a.managedFontCatalog != nil {
		return a.managedFontCatalog
	}
	return defaultManagedFontCatalog
}

func findCachedManagedFontPath(managedDir, id string) string {
	for _, ext := range cachedManagedExts {
		candidate := filepath.Join(managedDir, id+ext)
		if isValidCachedFontFile(candidate, maxManagedFontBytes) {
			return candidate
		}
	}
	return ""
}

// fetchManagedFontSource 对单个字体镜像发起无总时长上限的流式下载，使用空闲读超时确保慢速稳定传输成功、停滞镜像及时切换。
func (a *App) fetchManagedFontSource(
	src managedFontSource,
	headers map[string]string,
	checkRedirect func(*http.Request, []*http.Request) error,
) ([]byte, error) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	resp, closeIdle, reqErr := a.doHTTPWithProxyFallbackOptions(
		ctx,
		http.MethodGet,
		src.URL,
		headers,
		0,
		fontResponseHeaderTimeout,
		checkRedirect,
	)
	if reqErr != nil {
		return nil, reqErr
	}
	defer closeIdle()
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("服务器返回异常状态码 %d", resp.StatusCode)
	}

	idleReader := newIdleTimeoutReader(resp.Body, cancel, a.effectiveDownloadIdleTimeout())
	defer idleReader.Stop()

	if src.TarEntry != "" {
		return extractFontFromTarGz(idleReader, src.TarEntry, maxManagedFontBytes)
	}
	return readBoundedFontReader(idleReader, maxManagedFontBytes)
}

func readBoundedFontReader(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if len(data) < fontMagicHeaderBytes || int64(len(data)) > limit {
		return nil, errors.New("字体文件大小异常")
	}
	return data, nil
}

func extractFontFromTarGz(r io.Reader, targetEntry string, maxFontBytes int64) ([]byte, error) {
	cleanTarget := strings.TrimPrefix(path.Clean(targetEntry), "/")
	if cleanTarget == "" || cleanTarget == "." || strings.Contains(cleanTarget, "..") {
		return nil, errors.New("无效的归档字体路径")
	}

	limitedCompressed := io.LimitReader(r, maxFontTarballBytes+1)
	gz, err := gzip.NewReader(limitedCompressed)
	if err != nil {
		return nil, errors.New("无法解压镜像字体归档")
	}
	defer gz.Close()

	// 限制解压后总字节数，拦截畸形压缩包导致的内存放大攻击。
	tr := tar.NewReader(io.LimitReader(gz, maxFontTarballExpandedBytes+1))
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, errors.New("读取镜像字体归档失败")
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		entryName := strings.TrimPrefix(path.Clean(hdr.Name), "/")
		if entryName != cleanTarget {
			continue
		}
		if hdr.Size < fontMagicHeaderBytes || hdr.Size > maxFontBytes {
			return nil, errors.New("归档内字体文件大小异常")
		}
		data, err := io.ReadAll(io.LimitReader(tr, maxFontBytes+1))
		if err != nil {
			return nil, errors.New("提取归档内字体文件失败")
		}
		if len(data) < fontMagicHeaderBytes || int64(len(data)) > maxFontBytes {
			return nil, errors.New("归档内字体文件大小异常")
		}
		return data, nil
	}
	return nil, errors.New("镜像归档中未找到目标字体文件")
}

func validateFontDownloadURL(rawURL string, isRedirect bool, extraAllow func(*url.URL) bool) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return errUntrustedFontURL
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return errUntrustedFontURL
	}
	if extraAllow != nil && extraAllow(parsed) {
		return nil
	}
	if !isAllowedFontDownloadURL(parsed, isRedirect) {
		return errUntrustedFontURL
	}
	return nil
}

// isAllowedFontDownloadURL 仅放行官方托管仓库与可信国内/国际 CDN 的 HTTPS 字体地址；CDN 落盘跳转主机仅在重定向阶段放行。
func isAllowedFontDownloadURL(u *url.URL, isRedirect bool) bool {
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
	case "cdn.jsdelivr.net", "fastly.jsdelivr.net", "testingcf.jsdelivr.net", "gcore.jsdelivr.net":
		return strings.HasPrefix(cleanPath, "/gh/lxgw/LxgwWenKai-Lite@") ||
			strings.HasPrefix(cleanPath, "/gh/JetBrains/JetBrainsMono@") ||
			strings.HasPrefix(cleanPath, "/npm/lxgw-neo-zhisong-webfont@") ||
			strings.HasPrefix(cleanPath, "/npm/@ibm/plex-mono@")
	case "unpkg.com":
		return strings.HasPrefix(cleanPath, "/lxgw-neo-zhisong-webfont@") ||
			strings.HasPrefix(cleanPath, "/jetbrains-mono@") ||
			strings.HasPrefix(cleanPath, "/@ibm/plex-mono@")
	case "registry.npmmirror.com":
		return strings.HasPrefix(cleanPath, "/lxgw-neo-zhisong-webfont/-/") ||
			strings.HasPrefix(cleanPath, "/jetbrains-mono/-/") ||
			strings.HasPrefix(cleanPath, "/@ibm/plex-mono/-/")
	case "github.com":
		return strings.HasPrefix(cleanPath, "/lxgw/LxgwWenKai-Lite/releases/") ||
			strings.HasPrefix(cleanPath, "/lxgw/LxgwNeoZhiSong/releases/")
	case "raw.githubusercontent.com":
		return strings.HasPrefix(cleanPath, "/lxgw/LxgwWenKai-Lite/") ||
			strings.HasPrefix(cleanPath, "/JetBrains/JetBrainsMono/") ||
			strings.HasPrefix(cleanPath, "/IBM/plex/")
	case "cdn.npmmirror.com", "files.npmmirror.com":
		if !isRedirect {
			return false
		}
		return strings.HasPrefix(cleanPath, "/packages/lxgw-neo-zhisong-webfont/") ||
			strings.HasPrefix(cleanPath, "/packages/jetbrains-mono/") ||
			strings.HasPrefix(cleanPath, "/packages/@ibm/plex-mono/")
	case githubObjectsHost, githubReleaseAssetHost:
		if !isRedirect {
			return false
		}
		return strings.HasPrefix(cleanPath, "/") && cleanPath != "/"
	default:
		return false
	}
}

// detectFontFormat 通过魔数头识别 TTF、OTF、TTC 与 WOFF2 字体，拦截 HTML/EXE 等伪装文件。
func detectFontFormat(data []byte) (format string, canonicalExt string, ok bool) {
	if len(data) < fontMagicHeaderBytes {
		return "", "", false
	}
	head := data[:4]
	switch {
	case bytes.Equal(head, []byte{0x00, 0x01, 0x00, 0x00}), bytes.Equal(head, []byte("true")):
		return fontFormatTrueType, ".ttf", true
	case bytes.Equal(head, []byte("OTTO")):
		return fontFormatOpenType, ".otf", true
	case bytes.Equal(head, []byte("ttcf")):
		return fontFormatTrueType, ".ttc", true
	case bytes.Equal(head, []byte("wOF2")):
		return fontFormatWOFF2, ".woff2", true
	default:
		return "", "", false
	}
}

// fillCachedFontContent 填入字体格式与内容；较大的字体只登记下载令牌，由前端经二进制通道读取，避免拖慢启动。
func (a *App) fillCachedFontContent(payload *FontBinaryPayload, filePath string, maxBytes int64) error {
	info, err := os.Stat(filePath)
	if err != nil {
		return err
	}
	if info.Size() <= blobTransferThreshold || !a.isBlobBridgeEnabled() {
		data, format, err := readVerifiedFontFile(filePath, maxBytes)
		if err != nil {
			return err
		}
		payload.Format = format
		payload.Base64Data = base64.StdEncoding.EncodeToString(data)
		return nil
	}

	format, ok := cachedFontFormat(filePath, maxBytes)
	if !ok {
		return errInvalidFontFile
	}
	token, err := a.registerFileBlob(filePath, info.Size())
	if err != nil {
		return err
	}
	payload.Format = format
	payload.BlobToken = token
	return nil
}

func isValidCachedFontFile(filePath string, maxBytes int64) bool {
	_, ok := cachedFontFormat(filePath, maxBytes)
	return ok
}

// cachedFontFormat 只读取文件头，返回大小合规的字体文件格式。
func cachedFontFormat(filePath string, maxBytes int64) (string, bool) {
	info, err := os.Stat(filePath)
	if err != nil || !info.Mode().IsRegular() || info.Size() < fontMagicHeaderBytes || info.Size() > maxBytes {
		return "", false
	}
	f, err := os.Open(filePath)
	if err != nil {
		return "", false
	}
	var head [fontMagicHeaderBytes]byte
	_, readErr := io.ReadFull(f, head[:])
	_ = f.Close()
	if readErr != nil {
		return "", false
	}
	format, _, ok := detectFontFormat(head[:])
	return format, ok
}

func readVerifiedFontFile(filePath string, maxBytes int64) ([]byte, string, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return nil, "", err
	}
	if !info.Mode().IsRegular() || info.Size() < fontMagicHeaderBytes || info.Size() > maxBytes {
		return nil, "", errInvalidFontFile
	}
	f, err := os.Open(filePath)
	if err != nil {
		return nil, "", err
	}
	data, readErr := io.ReadAll(io.LimitReader(f, maxBytes+1))
	_ = f.Close()
	if readErr != nil {
		return nil, "", readErr
	}
	if int64(len(data)) > maxBytes {
		return nil, "", errInvalidFontFile
	}
	format, _, valid := detectFontFormat(data)
	if !valid {
		return nil, "", errInvalidFontFile
	}
	return data, format, nil
}

func loadRawImportedManifest(importedDir string) []ImportedFontMeta {
	manifestPath := filepath.Join(importedDir, importedManifestName)
	raw, err := os.ReadFile(manifestPath)
	if err != nil || len(raw) == 0 {
		return []ImportedFontMeta{}
	}
	var entries []ImportedFontMeta
	if err := json.Unmarshal(raw, &entries); err != nil {
		return []ImportedFontMeta{}
	}
	return entries
}

func loadValidImportedManifest(importedDir string) []ImportedFontMeta {
	rawEntries := loadRawImportedManifest(importedDir)
	valid := make([]ImportedFontMeta, 0, len(rawEntries))
	seen := make(map[string]bool, len(rawEntries))
	for _, entry := range rawEntries {
		if seen[entry.ID] || !validStoreKeyPattern.MatchString(entry.ID) || !isSafeImportedFileName(entry.FileName) {
			continue
		}
		filePath := filepath.Join(importedDir, entry.FileName)
		if !isValidCachedFontFile(filePath, maxImportedFontBytes) {
			continue
		}
		seen[entry.ID] = true
		valid = append(valid, entry)
	}
	return valid
}

func saveImportedManifest(importedDir string, entries []ImportedFontMeta) error {
	if entries == nil {
		entries = []ImportedFontMeta{}
	}
	raw, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return err
	}
	manifestPath := filepath.Join(importedDir, importedManifestName)
	_, err = writeFileAtomic(manifestPath, raw)
	return err
}

func isSafeImportedFileName(name string) bool {
	if name == "" || strings.ContainsAny(name, `/\`) || name == "." || name == ".." {
		return false
	}
	return filepath.Base(name) == name
}

// extractFontDisplayName 优先从 SFNT name 表解析含字重/样式的完整字体名称，失败或 WOFF2 时回退到清理后的文件名主干。
func extractFontDisplayName(data []byte, srcPath string) string {
	if parsed := sanitizeFontDisplayName(parseSFNTFamilyName(data)); parsed != "" {
		return parsed
	}
	if fallback := fontFileStem(srcPath); fallback != "" {
		return fallback
	}
	return "自定义字体"
}

func fontFileStem(srcPath string) string {
	stem := strings.TrimSuffix(filepath.Base(srcPath), filepath.Ext(srcPath))
	stem = strings.ReplaceAll(stem, "_", " ")
	return sanitizeFontDisplayName(stem)
}

// disambiguateImportedFontLabel 当新导入的不同字体文件与既有条目重名时，用文件名主干或唯一 ID 区分显示名称，避免列表同名冲突。
func disambiguateImportedFontLabel(label string, srcPath string, id string, existing []ImportedFontMeta) string {
	collides := func(candidate string) bool {
		candFamily := sanitizeCSSFamilyName(candidate, id)
		for _, entry := range existing {
			if entry.ID == id {
				continue
			}
			if strings.EqualFold(entry.Label, candidate) || strings.EqualFold(entry.Family, candFamily) {
				return true
			}
		}
		return false
	}

	if !collides(label) {
		return label
	}

	if stem := fontFileStem(srcPath); stem != "" && !strings.EqualFold(stem, label) {
		var candidate string
		if strings.Contains(strings.ToLower(stem), strings.ToLower(label)) {
			candidate = stem
		} else {
			candidate = sanitizeFontDisplayName(fmt.Sprintf("%s (%s)", label, stem))
		}
		if candidate != "" && !collides(candidate) {
			return candidate
		}
	}

	return sanitizeFontDisplayName(fmt.Sprintf("%s (%s)", label, id))
}

// parseSFNTFamilyName 安全解析 TTF/OTF/TTC 字体内的 SFNT name 表，优先提取含字重的完整名称（nameID 4）或家族+子族组合（16/17、1/2）。
func parseSFNTFamilyName(data []byte) string {
	if len(data) < 12 {
		return ""
	}
	sfntOffset := uint32(0)
	if bytes.Equal(data[:4], []byte("ttcf")) {
		if len(data) < 16 {
			return ""
		}
		numFonts := binary.BigEndian.Uint32(data[8:12])
		if numFonts == 0 {
			return ""
		}
		sfntOffset = binary.BigEndian.Uint32(data[12:16])
	}
	if uint64(sfntOffset)+12 > uint64(len(data)) {
		return ""
	}

	sfnt := data[sfntOffset:]
	tag := sfnt[:4]
	if !bytes.Equal(tag, []byte{0x00, 0x01, 0x00, 0x00}) &&
		!bytes.Equal(tag, []byte("true")) &&
		!bytes.Equal(tag, []byte("OTTO")) {
		return ""
	}

	numTables := int(binary.BigEndian.Uint16(sfnt[4:6]))
	if numTables <= 0 || 12+numTables*16 > len(sfnt) {
		return ""
	}

	var nameTableOffset, nameTableLength uint32
	found := false
	for i := 0; i < numTables; i++ {
		rec := sfnt[12+i*16 : 12+(i+1)*16]
		if bytes.Equal(rec[:4], []byte("name")) {
			nameTableOffset = binary.BigEndian.Uint32(rec[8:12])
			nameTableLength = binary.BigEndian.Uint32(rec[12:16])
			found = true
			break
		}
	}
	if !found || nameTableLength < 6 || uint64(nameTableOffset)+uint64(nameTableLength) > uint64(len(data)) {
		return ""
	}

	nameTable := data[nameTableOffset : nameTableOffset+nameTableLength]
	count := int(binary.BigEndian.Uint16(nameTable[2:4]))
	storageOffset := int(binary.BigEndian.Uint16(nameTable[4:6]))
	if storageOffset > len(nameTable) || 6+count*12 > len(nameTable) {
		return ""
	}

	type scoredName struct {
		text  string
		score int
	}
	bestByID := make(map[uint16]scoredName, 5)
	for i := 0; i < count; i++ {
		rec := nameTable[6+i*12 : 6+(i+1)*12]
		platformID := binary.BigEndian.Uint16(rec[0:2])
		encodingID := binary.BigEndian.Uint16(rec[2:4])
		languageID := binary.BigEndian.Uint16(rec[4:6])
		nameID := binary.BigEndian.Uint16(rec[6:8])
		strLen := int(binary.BigEndian.Uint16(rec[8:10]))
		strOff := int(binary.BigEndian.Uint16(rec[10:12]))

		// 提取完整字体名（4）、排版家族/子族（16/17）与兼容家族/子族（1/2）。
		if nameID != 1 && nameID != 2 && nameID != 4 && nameID != 16 && nameID != 17 {
			continue
		}
		start := storageOffset + strOff
		end := start + strLen
		if strLen <= 0 || start < storageOffset || end > len(nameTable) {
			continue
		}

		decoded := decodeSFNTNameString(platformID, encodingID, nameTable[start:end])
		decoded = sanitizeFontDisplayName(decoded)
		if decoded == "" {
			continue
		}

		score := scoreSFNTPlatformLang(platformID, encodingID, languageID)
		if cur, exists := bestByID[nameID]; !exists || score > cur.score {
			bestByID[nameID] = scoredName{text: decoded, score: score}
		}
	}

	baseFamily, baseScore := bestByID[16].text, bestByID[16].score
	if baseFamily == "" {
		baseFamily, baseScore = bestByID[1].text, bestByID[1].score
	}
	subfamily := bestByID[17].text
	if subfamily == "" {
		subfamily = bestByID[2].text
	}
	fullName, fullScore := bestByID[4].text, bestByID[4].score

	if fullName != "" {
		// 若字体仅提供了英文 nameID 4 但有中文排版家族名（16），优先拼装中文家族名与字重。
		if baseFamily != "" && baseScore > fullScore {
			return appendSFNTSubfamily(baseFamily, subfamily)
		}
		return appendSFNTSubfamily(fullName, subfamily)
	}
	if baseFamily != "" {
		return appendSFNTSubfamily(baseFamily, subfamily)
	}
	return ""
}

func appendSFNTSubfamily(base string, subfamily string) string {
	if subfamily == "" || isDefaultFontSubfamily(subfamily) {
		return base
	}
	if strings.Contains(strings.ToLower(base), strings.ToLower(subfamily)) {
		return base
	}
	return sanitizeFontDisplayName(base + " " + subfamily)
}

func isDefaultFontSubfamily(sub string) bool {
	switch strings.ToLower(strings.TrimSpace(sub)) {
	case "regular", "normal", "常规", "标准":
		return true
	default:
		return false
	}
}

func decodeSFNTNameString(platformID, encodingID uint16, raw []byte) string {
	switch {
	case platformID == 0 || (platformID == 3 && (encodingID == 1 || encodingID == 10)):
		if len(raw) < 2 || len(raw)%2 != 0 {
			return ""
		}
		u16 := make([]uint16, len(raw)/2)
		for i := range u16 {
			u16[i] = binary.BigEndian.Uint16(raw[i*2 : i*2+2])
		}
		return string(utf16.Decode(u16))
	case platformID == 1 && encodingID == 0:
		// Macintosh Roman 仅提取可见 ASCII，避免非 UTF-8 高字节乱码。
		var b strings.Builder
		for _, ch := range raw {
			if ch >= 0x20 && ch <= 0x7E {
				b.WriteByte(ch)
			}
		}
		return b.String()
	default:
		return ""
	}
}

func scoreSFNTPlatformLang(platformID, encodingID, languageID uint16) int {
	score := 0
	switch platformID {
	case 3: // Windows Unicode
		if encodingID == 1 || encodingID == 10 {
			score += 30
		}
		switch languageID {
		case 0x0804: // zh-CN
			score += 25
		case 0x0409: // en-US
			score += 20
		default:
			score += 10
		}
	case 0: // Unicode
		score += 15
	case 1: // Macintosh Roman
		score += 5
	}
	return score
}

func sanitizeFontDisplayName(raw string) string {
	var b strings.Builder
	lastSpace := false
	runes := 0
	for _, r := range strings.TrimSpace(raw) {
		if r < 0x20 || r == 0x7F {
			continue
		}
		if r == ' ' || r == '\t' {
			if !lastSpace && b.Len() > 0 {
				b.WriteByte(' ')
				lastSpace = true
				runes++
			}
			continue
		}
		lastSpace = false
		b.WriteRune(r)
		runes++
		if runes >= maxFontDisplayNameRune {
			break
		}
	}
	return strings.TrimSpace(b.String())
}

func sanitizeCSSFamilyName(label string, fallbackID string) string {
	var b strings.Builder
	for _, r := range label {
		switch r {
		case '"', '\'', '\\', ';', '{', '}', '<', '>', '\r', '\n':
			continue
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.TrimSpace(b.String())
	if cleaned == "" {
		return "FoolscapFont-" + fallbackID
	}
	return cleaned
}
