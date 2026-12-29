// 本文件测试系统字体枚举、多镜像托管字体下载与 .tgz 解包容灾、魔数校验、URL 白名单、SFNT 字体名解析及本地导入/读取/移除流程。
package desktop

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/binary"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
)

type sfntTestNameRecord struct {
	nameID uint16
	langID uint16
	text   string
}

// buildMinimalSFNTWithRecords 构造带有多条 name 记录的最小测试 TTF 字节流。
func buildMinimalSFNTWithRecords(records []sfntTestNameRecord, extraSalt string) []byte {
	encoded := make([][]byte, len(records))
	for i, rec := range records {
		u16 := utf16.Encode([]rune(rec.text))
		b := make([]byte, len(u16)*2)
		for j, code := range u16 {
			binary.BigEndian.PutUint16(b[j*2:j*2+2], code)
		}
		encoded[i] = b
	}

	storageOff := uint16(6 + len(records)*12)
	var nameBuf bytes.Buffer
	_ = binary.Write(&nameBuf, binary.BigEndian, uint16(0)) // format
	_ = binary.Write(&nameBuf, binary.BigEndian, uint16(len(records)))
	_ = binary.Write(&nameBuf, binary.BigEndian, storageOff)

	strOffset := uint16(0)
	for i, rec := range records {
		_ = binary.Write(&nameBuf, binary.BigEndian, uint16(3)) // platformID: Windows
		_ = binary.Write(&nameBuf, binary.BigEndian, uint16(1)) // encodingID: Unicode BMP
		_ = binary.Write(&nameBuf, binary.BigEndian, rec.langID)
		_ = binary.Write(&nameBuf, binary.BigEndian, rec.nameID)
		_ = binary.Write(&nameBuf, binary.BigEndian, uint16(len(encoded[i])))
		_ = binary.Write(&nameBuf, binary.BigEndian, strOffset)
		strOffset += uint16(len(encoded[i]))
	}
	for _, b := range encoded {
		nameBuf.Write(b)
	}
	nameTable := nameBuf.Bytes()

	tableOffset := uint32(12 + 16)
	var out bytes.Buffer
	out.Write([]byte{0x00, 0x01, 0x00, 0x00})             // sfntVersion (TrueType)
	_ = binary.Write(&out, binary.BigEndian, uint16(1))   // numTables
	_ = binary.Write(&out, binary.BigEndian, uint16(16))  // searchRange
	_ = binary.Write(&out, binary.BigEndian, uint16(0))   // entrySelector
	_ = binary.Write(&out, binary.BigEndian, uint16(0))   // rangeShift
	out.Write([]byte("name"))                             // table tag
	_ = binary.Write(&out, binary.BigEndian, uint32(0))   // checksum
	_ = binary.Write(&out, binary.BigEndian, tableOffset) // offset
	_ = binary.Write(&out, binary.BigEndian, uint32(len(nameTable)))
	out.Write(nameTable)
	if extraSalt != "" {
		out.WriteString(extraSalt)
	}
	return out.Bytes()
}

// buildMinimalSFNTWithName 构造带有合法 SFNT 头与 name 表的最小测试 TTF 字节流。
func buildMinimalSFNTWithName(familyName string, langID uint16, nameID uint16) []byte {
	return buildMinimalSFNTWithRecords([]sfntTestNameRecord{
		{nameID: nameID, langID: langID, text: familyName},
	}, "")
}

// buildTestTarGz 构造包含给定文件的最小 .tar.gz 字节流，供 npmmirror 镜像提取测试使用。
func buildTestTarGz(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, content := range files {
		hdr := &tar.Header{
			Name:     name,
			Mode:     0o644,
			Size:     int64(len(content)),
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("tar WriteHeader failed: %v", err)
		}
		if _, err := tw.Write(content); err != nil {
			t.Fatalf("tar Write failed: %v", err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar Close failed: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("gzip Close failed: %v", err)
	}
	return buf.Bytes()
}

func TestListSystemFonts(t *testing.T) {
	app := NewApp(nil)
	fonts, err := app.ListSystemFonts()
	if err != nil {
		t.Fatalf("ListSystemFonts failed: %v", err)
	}
	if fonts == nil {
		t.Fatalf("expected non-nil font slice")
	}

	if runtime.GOOS == "windows" {
		if len(fonts) == 0 {
			t.Fatalf("expected non-empty system font list on Windows")
		}
		foundStandard := false
		seen := make(map[string]bool, len(fonts))
		for i, name := range fonts {
			if strings.TrimSpace(name) == "" {
				t.Fatalf("unexpected empty font name at index %d", i)
			}
			if strings.HasPrefix(name, "@") {
				t.Fatalf("vertical @-prefixed font should be filtered out: %q", name)
			}
			lower := strings.ToLower(name)
			if lower == "consolas" || lower == "segoe ui" || lower == "arial" {
				foundStandard = true
			}
			if seen[lower] {
				t.Fatalf("duplicate font name %q", name)
			}
			seen[lower] = true
			if i > 0 {
				prevLower := strings.ToLower(fonts[i-1])
				if prevLower > lower || (prevLower == lower && fonts[i-1] > name) {
					t.Fatalf("font list is not sorted at %d: %q > %q", i, fonts[i-1], name)
				}
			}
		}
		if !foundStandard {
			t.Fatalf("expected at least one standard Windows font (Consolas/Segoe UI/Arial) in %d enumerated fonts", len(fonts))
		}
		t.Logf("enumerated %d Windows system fonts", len(fonts))
	}
}

func TestDetectFontFormatAndSFNTNameParsing(t *testing.T) {
	ttf := buildMinimalSFNTWithName("霞鹜文楷等宽", 0x0804, 16)
	if fmtName, ext, ok := detectFontFormat(ttf); !ok || fmtName != fontFormatTrueType || ext != ".ttf" {
		t.Fatalf("unexpected TTF detection: %q %q %v", fmtName, ext, ok)
	}
	if got := parseSFNTFamilyName(ttf); got != "霞鹜文楷等宽" {
		t.Fatalf("parseSFNTFamilyName(zh-CN) = %q, want 霞鹜文楷等宽", got)
	}

	otf := append([]byte("OTTO"), make([]byte, 16)...)
	if fmtName, ext, ok := detectFontFormat(otf); !ok || fmtName != fontFormatOpenType || ext != ".otf" {
		t.Fatalf("unexpected OTF detection: %q %q %v", fmtName, ext, ok)
	}

	woff2 := append([]byte("wOF2"), []byte("payload-bytes")...)
	if fmtName, ext, ok := detectFontFormat(woff2); !ok || fmtName != fontFormatWOFF2 || ext != ".woff2" {
		t.Fatalf("unexpected WOFF2 detection: %q %q %v", fmtName, ext, ok)
	}
	if got := extractFontDisplayName(woff2, `D:\Fonts\JetBrains_Mono_Regular.woff2`); got != "JetBrains Mono Regular" {
		t.Fatalf("WOFF2 filename fallback = %q, want JetBrains Mono Regular", got)
	}

	// 伪装成字体的 HTML / EXE / 截断文件必须被拦截。
	for _, invalid := range [][]byte{
		nil,
		[]byte("123"),
		[]byte("<html><body>404 Not Found</body></html>"),
		[]byte("MZ\x90\x00executable"),
		[]byte("PK\x03\x04ziparchive"),
	} {
		if _, _, ok := detectFontFormat(invalid); ok {
			t.Fatalf("expected invalid header %q to be rejected", invalid)
		}
	}

	// 畸形 SFNT 字节不应 panic。
	if got := parseSFNTFamilyName([]byte{0x00, 0x01, 0x00, 0x00, 0xFF, 0xFF, 0, 0, 0, 0, 0, 0}); got != "" {
		t.Fatalf("malformed SFNT should return empty string, got %q", got)
	}
}

func TestFontDownloadURLAllowlist(t *testing.T) {
	for id, spec := range defaultManagedFontCatalog {
		if len(spec.Sources) == 0 {
			t.Fatalf("managed font %q has no mirror sources", id)
		}
		for _, src := range spec.Sources {
			if err := validateFontDownloadURL(src.URL, false, nil); err != nil {
				t.Errorf("built-in origin URL for %q failed allowlist: %q (%v)", id, src.URL, err)
			}
		}
	}

	// CDN 跳转目标主机仅允许在重定向阶段放行，不得作为初始源地址。
	redirectOnly := []string{
		"https://cdn.npmmirror.com/packages/lxgw-neo-zhisong-webfont/1.0.0/lxgw-neo-zhisong-webfont-1.0.0.tgz",
		"https://cdn.npmmirror.com/packages/%40ibm/plex-mono/2.5.0/plex-mono-2.5.0.tgz",
		"https://files.npmmirror.com/packages/jetbrains-mono/1.0.6/jetbrains-mono-1.0.6.tgz",
		"https://objects.githubusercontent.com/github-production-release-asset-123/LXGWNeoZhiSong.ttf",
		"https://release-assets.githubusercontent.com/github-production-release-asset-123/LXGWNeoZhiSong.ttf",
	}
	for _, raw := range redirectOnly {
		if err := validateFontDownloadURL(raw, false, nil); err == nil {
			t.Errorf("redirect-only URL %q must be rejected as origin URL", raw)
		}
		if err := validateFontDownloadURL(raw, true, nil); err != nil {
			t.Errorf("redirect-only URL %q should be allowed on redirect, got %v", raw, err)
		}
	}

	rejected := []string{
		"",
		"http://cdn.jsdelivr.net/gh/JetBrains/JetBrainsMono@v2.304/fonts/webfonts/JetBrainsMono-Regular.woff2",
		"https://evil.example.com/font.ttf",
		"https://cdn.jsdelivr.net/gh/evil-org/repo/font.ttf",
		"https://testingcf.jsdelivr.net/npm/evil-pkg@1.0.0/font.woff2",
		"https://unpkg.com/evil-pkg@1.0.0/font.woff2",
		"https://registry.npmmirror.com/evil-pkg/-/evil-pkg-1.0.0.tgz",
		"https://cdn.npmmirror.com/packages/evil-pkg/1.0.0/evil-pkg-1.0.0.tgz",
		"https://github.com/evil-org/repo/releases/download/v1/font.ttf",
		"https://cdn.jsdelivr.net:8443/gh/JetBrains/JetBrainsMono@v2.304/a.woff2",
		"https://cdn.jsdelivr.net/gh/lxgw/LxgwWenKai-Lite@v1.530/../../evil/a.ttf",
		"https://raw.githubusercontent.com/other/repo/main/a.ttf",
		"file:///C:/Windows/Fonts/arial.ttf",
	}
	for _, raw := range rejected {
		if err := validateFontDownloadURL(raw, true, nil); err == nil {
			t.Errorf("expected untrusted font URL %q to be rejected even on redirect", raw)
		}
	}
}

func TestExtractFontFromTarGzBoundsAndValidation(t *testing.T) {
	validWOFF2 := append([]byte("wOF2"), []byte("zhisong-woff2-body-bytes")...)
	tgz := buildTestTarGz(t, map[string][]byte{
		"package/package.json":             []byte(`{"name":"lxgw-neo-zhisong-webfont"}`),
		"package/fonts/LXGWNeoZhiSong.woff2": validWOFF2,
	})

	got, err := extractFontFromTarGz(bytes.NewReader(tgz), "package/fonts/LXGWNeoZhiSong.woff2", 1024)
	if err != nil || !bytes.Equal(got, validWOFF2) {
		t.Fatalf("extractFontFromTarGz valid failed: err=%v got=%q", err, got)
	}

	// 条目超出体积限制必须拒绝。
	if _, err := extractFontFromTarGz(bytes.NewReader(tgz), "package/fonts/LXGWNeoZhiSong.woff2", 8); err == nil {
		t.Fatalf("expected oversized tar entry to be rejected")
	}

	// 不存在的条目或越界路径必须拒绝。
	if _, err := extractFontFromTarGz(bytes.NewReader(tgz), "package/fonts/missing.woff2", 1024); err == nil {
		t.Fatalf("expected missing tar entry to fail")
	}
	if _, err := extractFontFromTarGz(bytes.NewReader(tgz), "../escape.woff2", 1024); err == nil {
		t.Fatalf("expected traversal tar entry to be rejected")
	}

	// 非 gzip 伪装数据必须拒绝。
	if _, err := extractFontFromTarGz(bytes.NewReader([]byte("not-gzip-data")), "package/fonts/LXGWNeoZhiSong.woff2", 1024); err == nil {
		t.Fatalf("expected invalid gzip stream to fail")
	}
}

func TestManagedFontDownloadFallbackTarGzRejectFakeAndOfflineCache(t *testing.T) {
	validWOFF2 := append([]byte("wOF2"), []byte("valid-jetbrains-mono-data")...)
	validNeoSongWOFF2 := append([]byte("wOF2"), []byte("valid-lxgw-neozhisong-data")...)
	validNeoSongTgz := buildTestTarGz(t, map[string][]byte{
		"package/style.css":                  []byte("/* css */"),
		"package/fonts/LXGWNeoZhiSong.woff2": validNeoSongWOFF2,
	})
	fakeTgzWithHTML := buildTestTarGz(t, map[string][]byte{
		"package/fonts/LXGWNeoZhiSong.woff2": []byte("<html>not a woff2</html>"),
	})
	fakeHTML := []byte("<!DOCTYPE html><html>captive portal</html>")
	fakeEXE := []byte("MZ\x90\x00\x03\x00\x00\x00")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/primary-502":
			w.WriteHeader(http.StatusBadGateway)
		case "/fake-html":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(fakeHTML)
		case "/fake-exe":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(fakeEXE)
		case "/valid.woff2":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(validWOFF2)
		case "/fake-tgz":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(fakeTgzWithHTML)
		case "/neozhisong.tgz":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(validNeoSongTgz)
		case "/redirect-evil":
			http.Redirect(w, r, "https://evil.example.com/bad.ttf", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	srvURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	allowTestHost := func(u *url.URL) bool {
		return u != nil && u.Host == srvURL.Host
	}

	app := NewApp(nil)
	app.dataDir = filepath.Join(t.TempDir(), "Foolscap")
	app.allowFontURL = allowTestHost
	app.managedFontCatalog = map[string]managedFontSpec{
		"jetbrains-mono": {
			ID:     "jetbrains-mono",
			Label:  "JetBrains Mono",
			Family: "JetBrains Mono",
			// 首选 502 -> 次选假 HTML 被魔数拦截 -> 第三镜像有效 WOFF2 成功下载。
			Sources: []managedFontSource{
				{URL: srv.URL + "/primary-502"},
				{URL: srv.URL + "/fake-html"},
				{URL: srv.URL + "/valid.woff2"},
			},
		},
		"lxgw-neozhisong": {
			ID:     "lxgw-neozhisong",
			Label:  "霞鹜新致宋",
			Family: "LXGW Neo ZhiSong",
			// 首选归档内含伪装 HTML 被魔数拦截 -> 次选归档含合法 WOFF2 成功提取缓存。
			Sources: []managedFontSource{
				{URL: srv.URL + "/fake-tgz", TarEntry: "package/fonts/LXGWNeoZhiSong.woff2"},
				{URL: srv.URL + "/neozhisong.tgz", TarEntry: "package/fonts/LXGWNeoZhiSong.woff2"},
			},
		},
		"bad-exe": {
			ID:      "bad-exe",
			Label:   "Bad",
			Family:  "Bad",
			Sources: []managedFontSource{{URL: srv.URL + "/fake-exe"}},
		},
		"bad-redirect": {
			ID:      "bad-redirect",
			Label:   "BadRedir",
			Family:  "BadRedir",
			Sources: []managedFontSource{{URL: srv.URL + "/redirect-evil"}},
		},
	}

	// 初始状态无已下载字体。
	state0, err := app.GetFontsState()
	if err != nil {
		t.Fatalf("GetFontsState failed: %v", err)
	}
	if len(state0.DownloadedIDs) != 0 || len(state0.Imported) != 0 {
		t.Fatalf("expected empty initial font state, got %+v", state0)
	}

	// 未知 ID 必须拒绝。
	if _, err := app.DownloadManagedFont("unknown-font"); err == nil {
		t.Fatalf("expected unknown font ID to be rejected")
	}

	// 伪装 EXE 必须被魔数拒绝且不得落盘。
	if _, err := app.DownloadManagedFont("bad-exe"); err == nil {
		t.Fatalf("expected EXE payload to be rejected")
	}
	if findCachedManagedFontPath(filepath.Join(app.dataDir, "fonts", "managed"), "bad-exe") != "" {
		t.Fatalf("rejected font must not be written to cache")
	}

	// 重定向到非白名单主机必须被拦截。
	if _, err := app.DownloadManagedFont("bad-redirect"); err != errUntrustedFontURL {
		t.Fatalf("expected errUntrustedFontURL on evil redirect, got %v", err)
	}

	// 主链 502 + 假 HTML 拦截后自动回退到第三个镜像下载并缓存。
	payload, err := app.DownloadManagedFont("jetbrains-mono")
	if err != nil {
		t.Fatalf("DownloadManagedFont fallback failed: %v", err)
	}
	if payload.ID != "jetbrains-mono" || payload.Family != "JetBrains Mono" || payload.Format != fontFormatWOFF2 {
		t.Fatalf("unexpected downloaded payload metadata: %+v", payload)
	}
	decoded, err := base64.StdEncoding.DecodeString(payload.Base64Data)
	if err != nil || !bytes.Equal(decoded, validWOFF2) {
		t.Fatalf("decoded downloaded payload mismatch: err=%v len=%d", err, len(decoded))
	}

	// 模拟旧版 .ttf 缓存，验证从 .tgz 下载 .woff2 后自动替换旧后缀并支持离线读取。
	oldTTF := filepath.Join(app.dataDir, "fonts", "managed", "lxgw-neozhisong.ttf")
	if err := os.WriteFile(oldTTF, buildMinimalSFNTWithName("Old", 0x0409, 1), 0o644); err != nil {
		t.Fatal(err)
	}
	songPayload, err := app.DownloadManagedFont("lxgw-neozhisong")
	if err != nil {
		t.Fatalf("DownloadManagedFont(tgz) failed: %v", err)
	}
	songBytes, err := base64.StdEncoding.DecodeString(songPayload.Base64Data)
	if err != nil || !bytes.Equal(songBytes, validNeoSongWOFF2) || songPayload.Format != fontFormatWOFF2 {
		t.Fatalf("tgz extracted font mismatch: fmt=%q err=%v", songPayload.Format, err)
	}
	if _, statErr := os.Stat(oldTTF); !os.IsNotExist(statErr) {
		t.Fatalf("expected stale .ttf cache to be cleaned after .woff2 replacement")
	}

	// GetFontsState 应报告 2 款已缓存字体。
	state1, err := app.GetFontsState()
	if err != nil {
		t.Fatalf("GetFontsState after download failed: %v", err)
	}
	if len(state1.DownloadedIDs) != 2 {
		t.Fatalf("unexpected DownloadedIDs: %+v", state1.DownloadedIDs)
	}

	// LoadCachedFont 离线读取完全不依赖网络。
	cached, err := app.LoadCachedFont("managed", "lxgw-neozhisong")
	if err != nil {
		t.Fatalf("LoadCachedFont(managed) failed: %v", err)
	}
	if cached.Base64Data != songPayload.Base64Data || cached.Family != "LXGW Neo ZhiSong" {
		t.Fatalf("cached font mismatch: %+v", cached)
	}

	// 验证失效本机代理配置下，下载字体自动回退直连成功。
	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen failed: %v", err)
	}
	deadProxyAddr := deadLn.Addr().String()
	_ = deadLn.Close()
	deadProxyURL, err := url.Parse("http://" + deadProxyAddr)
	if err != nil {
		t.Fatalf("url.Parse failed: %v", err)
	}
	app.updateProxyFunc = func(_ *http.Request) (*url.URL, error) {
		return deadProxyURL, nil
	}
	directPayload, err := app.DownloadManagedFont("jetbrains-mono")
	if err != nil || directPayload.Base64Data != payload.Base64Data {
		t.Fatalf("expected dead-proxy direct fallback to succeed, got err=%v", err)
	}
}

func TestManagedFontIdleTimeoutSlowSteadyAndMirrorFailover(t *testing.T) {
	chunk := []byte("0123456789abcdef")
	validSlowWOFF2 := append([]byte("wOF2"), bytes.Repeat(chunk, 7)...)
	validMirror2WOFF2 := append([]byte("wOF2"), []byte("mirror2-recovered-font")...)

	stallRelease := make(chan struct{})
	defer close(stallRelease)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		switch r.URL.Path {
		case "/slow-steady.woff2":
			w.WriteHeader(http.StatusOK)
			for off := 0; off < len(validSlowWOFF2); off += 16 {
				end := min(off+16, len(validSlowWOFF2))
				if _, err := w.Write(validSlowWOFF2[off:end]); err != nil {
					return
				}
				if flusher != nil {
					flusher.Flush()
				}
				time.Sleep(25 * time.Millisecond)
			}
		case "/stalled-mirror.woff2":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("wOF2"))
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-stallRelease:
			}
		case "/backup-mirror.woff2":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(validMirror2WOFF2)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	srvURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	allowTestHost := func(u *url.URL) bool {
		return u != nil && u.Host == srvURL.Host
	}

	app := NewApp(nil)
	app.dataDir = filepath.Join(t.TempDir(), "Foolscap")
	app.allowFontURL = allowTestHost
	app.downloadIdleTimeout = 70 * time.Millisecond
	app.managedFontCatalog = map[string]managedFontSpec{
		"slow-font": {
			ID:      "slow-font",
			Label:   "Slow Font",
			Family:  "Slow Font",
			Sources: []managedFontSource{{URL: srv.URL + "/slow-steady.woff2"}},
		},
		"stalled-failover": {
			ID:     "stalled-failover",
			Label:  "Failover Font",
			Family: "Failover Font",
			Sources: []managedFontSource{
				{URL: srv.URL + "/stalled-mirror.woff2"},
				{URL: srv.URL + "/backup-mirror.woff2"},
			},
		},
	}

	// 慢速但稳定持续传输（~200ms > 70ms 空闲上限）必须成功。
	slowPayload, err := app.DownloadManagedFont("slow-font")
	if err != nil {
		t.Fatalf("slow steady font download failed: %v", err)
	}
	gotSlow, err := base64.StdEncoding.DecodeString(slowPayload.Base64Data)
	if err != nil || !bytes.Equal(gotSlow, validSlowWOFF2) {
		t.Fatalf("slow steady font bytes mismatch: err=%v len=%d", err, len(gotSlow))
	}

	// 主镜像在读取响应体中途停滞后，应触发空闲超时取消并自动切换到备用镜像下载成功。
	failoverPayload, err := app.DownloadManagedFont("stalled-failover")
	if err != nil {
		t.Fatalf("stalled mirror failover failed: %v", err)
	}
	gotFailover, err := base64.StdEncoding.DecodeString(failoverPayload.Base64Data)
	if err != nil || !bytes.Equal(gotFailover, validMirror2WOFF2) {
		t.Fatalf("failover font bytes mismatch: err=%v got=%q", err, gotFailover)
	}
}

func TestImportLoadAndRemoveLocalFontRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	app := NewApp(nil)
	app.dataDir = filepath.Join(tmp, "Foolscap")

	// 取消选择框返回 (nil, nil)。
	app.pickFontFile = func(context.Context) (string, error) {
		return "", nil
	}
	cancelled, err := app.ImportLocalFont()
	if err != nil || cancelled != nil {
		t.Fatalf("expected (nil, nil) on cancelled dialog, got (%+v, %v)", cancelled, err)
	}

	// 非法文件必须被拒绝。
	badPath := filepath.Join(tmp, "fake.ttf")
	if err := os.WriteFile(badPath, []byte("not-a-font-file"), 0o644); err != nil {
		t.Fatal(err)
	}
	app.pickFontFile = func(context.Context) (string, error) {
		return badPath, nil
	}
	if _, err := app.ImportLocalFont(); err == nil {
		t.Fatalf("expected fake.ttf import to fail")
	}

	// 合法 TTF 导入、SFNT 名称提取、重复导入幂等、离线读取与移除全流程。
	ttfBytes := buildMinimalSFNTWithName("霞鹜楷体测试", 0x0804, 1)
	ttfPath := filepath.Join(tmp, "my_font.ttf")
	if err := os.WriteFile(ttfPath, ttfBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	app.pickFontFile = func(context.Context) (string, error) {
		return ttfPath, nil
	}

	imported, err := app.ImportLocalFont()
	if err != nil || imported == nil {
		t.Fatalf("ImportLocalFont failed: payload=%+v err=%v", imported, err)
	}
	if imported.Label != "霞鹜楷体测试" || imported.Family != "霞鹜楷体测试" || imported.Format != fontFormatTrueType {
		t.Fatalf("unexpected imported metadata: %+v", imported)
	}
	rawBack, err := base64.StdEncoding.DecodeString(imported.Base64Data)
	if err != nil || !bytes.Equal(rawBack, ttfBytes) {
		t.Fatalf("imported font bytes mismatch")
	}

	// 重复导入同一文件应保持稳定 ID 不产生重复条目。
	importedAgain, err := app.ImportLocalFont()
	if err != nil || importedAgain == nil || importedAgain.ID != imported.ID {
		t.Fatalf("re-import should produce stable ID: first=%q second=%+v err=%v", imported.ID, importedAgain, err)
	}

	state, err := app.GetFontsState()
	if err != nil {
		t.Fatalf("GetFontsState failed: %v", err)
	}
	if len(state.Imported) != 1 || state.Imported[0].ID != imported.ID || state.Imported[0].Label != "霞鹜楷体测试" {
		t.Fatalf("unexpected imported state: %+v", state.Imported)
	}

	// 离线 LoadCachedFont("imported", id) 成功读取。
	loaded, err := app.LoadCachedFont("imported", imported.ID)
	if err != nil {
		t.Fatalf("LoadCachedFont(imported) failed: %v", err)
	}
	if loaded.Base64Data != imported.Base64Data || loaded.Family != imported.Family {
		t.Fatalf("loaded imported font mismatch")
	}

	// 非法 ID 越界路径必须被拦截。
	if _, err := app.LoadCachedFont("imported", "../secret"); err == nil {
		t.Fatalf("expected path traversal ID to be rejected")
	}
	if err := app.RemoveImportedFont("../secret"); err == nil {
		t.Fatalf("expected RemoveImportedFont traversal ID to be rejected")
	}

	// 移除已导入字体后，文件与清单均清空。
	if err := app.RemoveImportedFont(imported.ID); err != nil {
		t.Fatalf("RemoveImportedFont failed: %v", err)
	}
	stateAfter, err := app.GetFontsState()
	if err != nil {
		t.Fatalf("GetFontsState after remove failed: %v", err)
	}
	if len(stateAfter.Imported) != 0 {
		t.Fatalf("expected 0 imported fonts after remove, got %+v", stateAfter.Imported)
	}
	if _, err := app.LoadCachedFont("imported", imported.ID); err == nil {
		t.Fatalf("expected removed font to fail LoadCachedFont")
	}

	// 验证手动删掉已导入文件后，GetFontsState 自动过滤失效清单条目；且损坏的托管缓存文件不会被计入已下载。
	imported2, err := app.ImportLocalFont()
	if err != nil || imported2 == nil {
		t.Fatalf("second ImportLocalFont failed: %v", err)
	}
	importedFile := filepath.Join(app.dataDir, "fonts", "imported", imported2.ID+".ttf")
	if err := os.Remove(importedFile); err != nil {
		t.Fatalf("os.Remove failed: %v", err)
	}
	managedCorrupt := filepath.Join(app.dataDir, "fonts", "managed", "jetbrains-mono.woff2")
	if err := os.MkdirAll(filepath.Dir(managedCorrupt), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(managedCorrupt, []byte("corrupt-not-woff2"), 0o644); err != nil {
		t.Fatal(err)
	}
	stateFiltered, err := app.GetFontsState()
	if err != nil {
		t.Fatalf("GetFontsState(filtered) failed: %v", err)
	}
	if len(stateFiltered.Imported) != 0 || len(stateFiltered.DownloadedIDs) != 0 {
		t.Fatalf("expected stale imported and corrupt managed fonts to be filtered out, got %+v", stateFiltered)
	}
}

func TestImportSameFamilyDifferentWeightsProduceDistinctLabelsAndIDs(t *testing.T) {
	tmp := t.TempDir()
	app := NewApp(nil)
	app.dataDir = filepath.Join(tmp, "Foolscap")

	// 1. 标准 Full Font Name（nameID 4）：Arial Regular 与 Arial Bold 各自得到清晰可区分的名称。
	arialRegBytes := buildMinimalSFNTWithRecords([]sfntTestNameRecord{
		{nameID: 1, langID: 0x0409, text: "Arial"},
		{nameID: 2, langID: 0x0409, text: "Regular"},
		{nameID: 4, langID: 0x0409, text: "Arial"},
	}, "reg")
	arialBoldBytes := buildMinimalSFNTWithRecords([]sfntTestNameRecord{
		{nameID: 1, langID: 0x0409, text: "Arial"},
		{nameID: 2, langID: 0x0409, text: "Bold"},
		{nameID: 4, langID: 0x0409, text: "Arial Bold"},
	}, "bold")

	arialRegPath := filepath.Join(tmp, "Arial.ttf")
	arialBoldPath := filepath.Join(tmp, "Arial Bold.ttf")
	if err := os.WriteFile(arialRegPath, arialRegBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(arialBoldPath, arialBoldBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	regPayload, err := app.importLocalFontFromPath(arialRegPath)
	if err != nil {
		t.Fatalf("import Arial Regular failed: %v", err)
	}
	boldPayload, err := app.importLocalFontFromPath(arialBoldPath)
	if err != nil {
		t.Fatalf("import Arial Bold failed: %v", err)
	}
	if regPayload.ID == boldPayload.ID {
		t.Fatalf("expected distinct IDs for different weights, both %q", regPayload.ID)
	}
	if regPayload.Label != "Arial" || boldPayload.Label != "Arial Bold" {
		t.Fatalf("expected distinct labels Arial vs Arial Bold, got %q vs %q", regPayload.Label, boldPayload.Label)
	}
	if regPayload.Family == boldPayload.Family {
		t.Fatalf("expected distinct families for different weights, both %q", regPayload.Family)
	}

	// 2. 缺少 nameID 4 时组合 Typographic Family/Subfamily（16 + 17）。
	lightBytes := buildMinimalSFNTWithRecords([]sfntTestNameRecord{
		{nameID: 16, langID: 0x0409, text: "Source Han Sans"},
		{nameID: 17, langID: 0x0409, text: "Light"},
	}, "light")
	heavyBytes := buildMinimalSFNTWithRecords([]sfntTestNameRecord{
		{nameID: 16, langID: 0x0409, text: "Source Han Sans"},
		{nameID: 17, langID: 0x0409, text: "Heavy"},
	}, "heavy")
	if got := parseSFNTFamilyName(lightBytes); got != "Source Han Sans Light" {
		t.Fatalf("expected 'Source Han Sans Light', got %q", got)
	}
	if got := parseSFNTFamilyName(heavyBytes); got != "Source Han Sans Heavy" {
		t.Fatalf("expected 'Source Han Sans Heavy', got %q", got)
	}

	// 3. 当两个不同字体文件仅有完全相同的 nameID 1（无字重元数据）时，自动通过文件名主干与 ID 去重，绝不同名冲突或覆盖。
	sameMeta1 := buildMinimalSFNTWithRecords([]sfntTestNameRecord{
		{nameID: 1, langID: 0x0409, text: "PlainFamily"},
	}, "weight-400")
	sameMeta2 := buildMinimalSFNTWithRecords([]sfntTestNameRecord{
		{nameID: 1, langID: 0x0409, text: "PlainFamily"},
	}, "weight-700")
	sameMeta3 := buildMinimalSFNTWithRecords([]sfntTestNameRecord{
		{nameID: 1, langID: 0x0409, text: "PlainFamily"},
	}, "weight-900")

	p1 := filepath.Join(tmp, "PlainFamily-Regular.ttf")
	p2 := filepath.Join(tmp, "PlainFamily-Bold.ttf")
	subDir := filepath.Join(tmp, "extra")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	p3 := filepath.Join(subDir, "PlainFamily-Bold.ttf")
	for p, data := range map[string][]byte{p1: sameMeta1, p2: sameMeta2, p3: sameMeta3} {
		if err := os.WriteFile(p, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	m1, err := app.importLocalFontFromPath(p1)
	if err != nil {
		t.Fatal(err)
	}
	m2, err := app.importLocalFontFromPath(p2)
	if err != nil {
		t.Fatal(err)
	}
	m3, err := app.importLocalFontFromPath(p3)
	if err != nil {
		t.Fatal(err)
	}
	if m1.Label == m2.Label || m1.Label == m3.Label || m2.Label == m3.Label {
		t.Fatalf("expected all 3 colliding font imports to get distinct labels: %q, %q, %q", m1.Label, m2.Label, m3.Label)
	}
	if m1.ID == m2.ID || m2.ID == m3.ID || m1.ID == m3.ID {
		t.Fatalf("expected all 3 colliding font imports to get distinct IDs: %q, %q, %q", m1.ID, m2.ID, m3.ID)
	}

	// 重复导入同一文件仍保持幂等，不产生新条目。
	m2Again, err := app.importLocalFontFromPath(p2)
	if err != nil || m2Again.ID != m2.ID || m2Again.Label != m2.Label {
		t.Fatalf("re-import should stay idempotent: first=(%q,%q) second=(%q,%q) err=%v", m2.ID, m2.Label, m2Again.ID, m2Again.Label, err)
	}

	state, err := app.GetFontsState()
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Imported) != 5 {
		t.Fatalf("expected 5 distinct imported fonts in manifest, got %d: %+v", len(state.Imported), state.Imported)
	}
}
