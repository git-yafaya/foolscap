// 本文件测试窗口置顶状态，以及自动更新的 SemVer、代理回退、URL 白名单、SHA-256 与安装器启动逻辑。
package desktop

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"foolscap/internal/setup"
)

func TestSetAlwaysOnTopAndIsAlwaysOnTop(t *testing.T) {
	app := NewApp(nil)
	if app.IsAlwaysOnTop() {
		t.Fatalf("expected initial IsAlwaysOnTop=false")
	}

	var calls []bool
	app.setAlwaysOnTopFn = func(_ context.Context, pinned bool) {
		calls = append(calls, pinned)
	}

	if got := app.SetAlwaysOnTop(true); !got || !app.IsAlwaysOnTop() {
		t.Fatalf("expected pinned=true after SetAlwaysOnTop(true), got %v/%v", got, app.IsAlwaysOnTop())
	}
	if got := app.SetAlwaysOnTop(false); got || app.IsAlwaysOnTop() {
		t.Fatalf("expected pinned=false after SetAlwaysOnTop(false), got %v/%v", got, app.IsAlwaysOnTop())
	}
	if len(calls) != 2 || !calls[0] || calls[1] {
		t.Fatalf("unexpected setAlwaysOnTopFn calls: %+v", calls)
	}

	// 未初始化上下文且未注入钩子时调用 SetAlwaysOnTop 不应 panic
	plainApp := NewApp(nil)
	if !plainApp.SetAlwaysOnTop(true) || !plainApp.IsAlwaysOnTop() {
		t.Fatalf("expected plainApp.SetAlwaysOnTop(true) to update state without ctx")
	}
	// 无 GUI 窗口时调用 RememberWindowSide / SnapNearestHalf 应跨平台安全无 panic
	plainApp.RememberWindowSide()
	if side := plainApp.SnapNearestHalf(); side != "left" && side != "right" {
		t.Fatalf("unexpected snap side %q", side)
	}
}

func TestGetAppVersionAndFormatReleaseDate(t *testing.T) {
	app := NewApp(nil)
	if got := app.GetAppVersion(); got != setup.Version {
		t.Fatalf("default GetAppVersion() = %q, want %q", got, setup.Version)
	}

	app.currentVersion = " v0.3.1 "
	if got := app.GetAppVersion(); got != "0.3.1" {
		t.Fatalf("trimmed GetAppVersion() = %q, want 0.3.1", got)
	}

	app.readPreviousVersion = func() string { return " v0.2.0 " }
	if got := app.GetPreviousVersion(); got != "0.2.0" {
		t.Fatalf("GetPreviousVersion() = %q, want 0.2.0", got)
	}

	app.readPreviousVersion = func() string { return "   " }
	if got := app.GetPreviousVersion(); got != "" {
		t.Fatalf("empty GetPreviousVersion() = %q, want empty", got)
	}

	// 默认路径（未注入钩子）读取系统注册表不应 panic。
	_ = NewApp(nil).GetPreviousVersion()

	dateCases := []struct {
		in   string
		want string
	}{
		{"2026-12-29T08:30:00Z", "2026-12-29"},
		{"2026-12-29T16:45:12.500+08:00", "2026-12-29"},
		{"2026-05-01", "2026-05-01"},
		{"", ""},
		{"   ", ""},
		{"not-a-date", ""},
		{"2026-99-99T00:00:00Z", ""},
	}
	for _, tc := range dateCases {
		if got := formatReleaseDate(tc.in); got != tc.want {
			t.Errorf("formatReleaseDate(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestSemVerComparison(t *testing.T) {
	cases := []struct {
		current string
		latest  string
		want    bool
	}{
		{"0.2.0", "v0.2.1", true},
		{"0.2.0", "0.3.0", true},
		{"0.2.9", "1.0.0", true},
		{"v0.2.1", "v0.2.1", false},
		{"0.2.1", "0.2.0", false},
		{"1.0.0", "0.9.9", false},
		{"0.2.1-beta.1", "0.2.1", true},
		{"0.2.1", "0.2.1-rc.1", false},
		{"0.2.0", "invalid", false},
		{"bad", "0.2.1", false},
		{"0.2.0", "0.2", false},
	}

	for _, tc := range cases {
		got := isNewerSemVer(tc.current, tc.latest)
		if got != tc.want {
			t.Errorf("isNewerSemVer(%q, %q) = %v, want %v", tc.current, tc.latest, got, tc.want)
		}
	}
}

func TestCheckForUpdateReleasesAndAssetSelection(t *testing.T) {
	expectedDigest := strings.Repeat("ab", 32)
	var gotAccept, gotUA string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAccept = r.Header.Get("Accept")
		gotUA = r.Header.Get("User-Agent")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(githubRelease{
			TagName:     "v0.3.0",
			HTMLURL:     "https://github.com/git-yafaya/foolscap/releases/tag/v0.3.0",
			PublishedAt: "2026-12-29T09:15:30Z",
			Body:        "新增置顶、半屏贴靠与自动更新。",
			Assets: []githubAsset{
				{
					Name:               "SHA256SUMS.txt",
					BrowserDownloadURL: "https://github.com/git-yafaya/foolscap/releases/download/v0.3.0/SHA256SUMS.txt",
				},
				{
					Name:               "foolscap-0.3.0-amd64-installer.exe",
					BrowserDownloadURL: "https://github.com/git-yafaya/foolscap/releases/download/v0.3.0/foolscap-0.3.0-amd64-installer.exe",
					Digest:             "sha256:" + strings.ToUpper(expectedDigest),
				},
			},
		})
	}))
	defer srv.Close()

	app := NewApp(nil)
	app.currentVersion = "0.2.0"
	app.updateAPIURL = srv.URL

	info, err := app.CheckForUpdate()
	if err != nil {
		t.Fatalf("CheckForUpdate failed: %v", err)
	}
	if gotAccept != "application/vnd.github+json" {
		t.Fatalf("unexpected Accept header: %q", gotAccept)
	}
	if !strings.HasPrefix(gotUA, "Foolscap/") {
		t.Fatalf("unexpected User-Agent header: %q", gotUA)
	}
	if !info.HasUpdate {
		t.Fatalf("expected HasUpdate=true, got %+v", info)
	}
	if info.CurrentVersion != "0.2.0" || info.LatestVersion != "0.3.0" {
		t.Fatalf("unexpected versions: %+v", info)
	}
	if info.PublishedAt != "2026-12-29" {
		t.Fatalf("unexpected PublishedAt: %q, want 2026-12-29", info.PublishedAt)
	}
	marshaled, err := json.Marshal(info)
	if err != nil {
		t.Fatalf("json.Marshal(UpdateInfo) failed: %v", err)
	}
	if !bytes.Contains(marshaled, []byte(`"publishedAt":"2026-12-29"`)) {
		t.Fatalf("expected publishedAt JSON field, got %s", marshaled)
	}
	if info.AssetName != "foolscap-0.3.0-amd64-installer.exe" || info.SHA256 != expectedDigest {
		t.Fatalf("unexpected asset metadata: %+v", info)
	}
	if info.ReleaseURL != "https://github.com/git-yafaya/foolscap/releases/tag/v0.3.0" {
		t.Fatalf("unexpected ReleaseURL: %q", info.ReleaseURL)
	}

	// 当前版本已不低于最新版本时，HasUpdate 应为 false
	app.currentVersion = "0.3.0"
	sameInfo, err := app.CheckForUpdate()
	if err != nil {
		t.Fatalf("CheckForUpdate same version failed: %v", err)
	}
	if sameInfo.HasUpdate {
		t.Fatalf("expected HasUpdate=false when already at latest version, got %+v", sameInfo)
	}
}

func TestCheckForUpdateProxyFallback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(githubRelease{
			TagName: "v0.9.0",
			HTMLURL: "https://github.com/git-yafaya/foolscap/releases/tag/v0.9.0",
			Assets: []githubAsset{
				{
					Name:               "foolscap-0.9.0-amd64-installer.exe",
					BrowserDownloadURL: "https://github.com/git-yafaya/foolscap/releases/download/v0.9.0/foolscap-0.9.0-amd64-installer.exe",
				},
			},
		})
	}))
	defer srv.Close()

	// 申请一个本机端口并立即关闭，模拟本机代理（如 127.0.0.1:8080）未启动时的连接拒绝。
	deadListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen failed: %v", err)
	}
	deadProxyAddr := deadListener.Addr().String()
	_ = deadListener.Close()

	deadProxyURL, err := url.Parse("http://" + deadProxyAddr)
	if err != nil {
		t.Fatalf("url.Parse failed: %v", err)
	}

	proxyCalls := 0
	app := NewApp(nil)
	app.currentVersion = "0.2.0"
	app.updateAPIURL = srv.URL
	app.updateProxyFunc = func(_ *http.Request) (*url.URL, error) {
		proxyCalls++
		return deadProxyURL, nil
	}

	info, err := app.CheckForUpdate()
	if err != nil {
		t.Fatalf("expected proxy fallback to direct succeed, got err: %v", err)
	}
	if proxyCalls == 0 {
		t.Fatalf("expected proxyFunc to be consulted before falling back to direct")
	}
	if !info.HasUpdate || info.LatestVersion != "0.9.0" {
		t.Fatalf("unexpected fallback UpdateInfo: %+v", info)
	}

	// 使用 localhost 形式的失效代理同样应自动回退直连成功
	_, port, err := net.SplitHostPort(deadProxyAddr)
	if err != nil {
		t.Fatalf("SplitHostPort failed: %v", err)
	}
	localhostProxyURL, err := url.Parse("http://localhost:" + port)
	if err != nil {
		t.Fatalf("url.Parse failed: %v", err)
	}
	app.updateProxyFunc = func(_ *http.Request) (*url.URL, error) {
		return localhostProxyURL, nil
	}
	info2, err := app.CheckForUpdate()
	if err != nil || !info2.HasUpdate || info2.LatestVersion != "0.9.0" {
		t.Fatalf("expected localhost proxy fallback to succeed, got info=%+v err=%v", info2, err)
	}
}

func TestCheckForUpdateErrorAndMissingAsset(t *testing.T) {
	t.Run("rate_limit_returns_friendly_error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusTooManyRequests)
		}))
		defer srv.Close()

		app := NewApp(nil)
		app.updateAPIURL = srv.URL
		if _, err := app.CheckForUpdate(); err == nil || !strings.Contains(err.Error(), "频繁") {
			t.Fatalf("expected rate limit error, got %v", err)
		}
	})

	t.Run("newer_release_without_installer_asset_marks_no_update", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(githubRelease{
				TagName: "v9.9.9",
				HTMLURL: "https://github.com/git-yafaya/foolscap/releases/tag/v9.9.9",
				Assets: []githubAsset{
					{Name: "SHA256SUMS.txt", BrowserDownloadURL: "https://github.com/git-yafaya/foolscap/releases/download/v9.9.9/SHA256SUMS.txt"},
				},
			})
		}))
		defer srv.Close()

		app := NewApp(nil)
		app.currentVersion = "0.2.0"
		app.updateAPIURL = srv.URL
		info, err := app.CheckForUpdate()
		if err != nil {
			t.Fatalf("CheckForUpdate failed: %v", err)
		}
		if info.HasUpdate || info.AssetURL != "" {
			t.Fatalf("expected HasUpdate=false when installer asset is missing, got %+v", info)
		}
	})
}

func TestUpdateURLHostAllowlist(t *testing.T) {
	allowed := []string{
		"https://github.com/git-yafaya/foolscap/releases/download/v0.2.1/foolscap-0.2.1-amd64-installer.exe",
		"https://objects.githubusercontent.com/github-production-release-asset-12345/asset.exe?X-Amz-Signature=abc",
		"https://release-assets.githubusercontent.com/github-production-release-asset-12345/asset.exe",
	}
	for _, raw := range allowed {
		if _, err := validateUpdateURL(raw, nil); err != nil {
			t.Errorf("expected allowed URL %q to pass, got %v", raw, err)
		}
	}

	rejected := []string{
		"",
		"http://github.com/git-yafaya/foolscap/releases/download/v0.2.1/foolscap-0.2.1-amd64-installer.exe",
		"https://evil.example.com/foolscap-0.2.1-amd64-installer.exe",
		"https://github.com/other-user/foolscap/releases/download/v0.2.1/foolscap-0.2.1-amd64-installer.exe",
		"https://github.com/git-yafaya/foolscap/releases/download/",
		"https://github.com/git-yafaya/foolscap/releases/download/v0.2.1/../../../../evil/repo/releases/download/v1/x.exe",
		"https://github.com/git-yafaya/foolscap/releases/download/v0.2.1/%2e%2e/%2e%2e/evil.exe",
		"https://github.com/git-yafaya/foolscap/releases/download/v0.2.1/foo%5cbar.exe",
		"https://github.com@evil.example.com/git-yafaya/foolscap/releases/download/v0.2.1/a.exe",
		"https://github.com:8443/git-yafaya/foolscap/releases/download/v0.2.1/a.exe",
		"file:///C:/Windows/System32/calc.exe",
	}
	for _, raw := range rejected {
		if _, err := validateUpdateURL(raw, nil); err == nil {
			t.Errorf("expected disallowed URL %q to be rejected", raw)
		}
	}

	// 未配置测试放行时，DownloadAndApplyUpdate 必须拒绝非白名单 URL 且不触发启动器
	app := NewApp(nil)
	launched := false
	app.launchInstaller = func(_, _, _ string) (bool, error) {
		launched = true
		return true, nil
	}
	if _, err := app.DownloadAndApplyUpdate(UpdateInfo{
		LatestVersion: "0.2.1",
		AssetURL:      "https://evil.example.com/installer.exe",
	}); err == nil {
		t.Fatalf("expected DownloadAndApplyUpdate to reject untrusted URL")
	}
	if launched {
		t.Fatalf("launcher must never run for untrusted URL")
	}
}

func TestDownloadAndApplyUpdateSHA256AndUACAndRedirectBlock(t *testing.T) {
	payload := []byte("MZ-fake-foolscap-installer-binary-payload")
	sum := sha256.Sum256(payload)
	validHash := hex.EncodeToString(sum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/download/valid":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
		case "/download/redirect-evil":
			http.Redirect(w, r, "https://evil.example.com/malware.exe", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	srvURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("url.Parse failed: %v", err)
	}
	allowTestHost := func(u *url.URL) bool {
		return u != nil && u.Host == srvURL.Host
	}

	t.Run("sha256_pass_and_uac_accept", func(t *testing.T) {
		tmpDir := t.TempDir()
		app := NewApp(nil)
		app.updateDownloadDir = tmpDir
		app.allowUpdateURL = allowTestHost

		var gotPath, gotArgs, gotWorkDir string
		app.launchInstaller = func(installerPath, args, workDir string) (bool, error) {
			gotPath = installerPath
			gotArgs = args
			gotWorkDir = workDir
			return true, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "v0.2.2",
			AssetURL:      srv.URL + "/download/valid",
			SHA256:        strings.ToUpper(validHash),
		})
		if err != nil || !started {
			t.Fatalf("expected (true, nil), got (%v, %v)", started, err)
		}

		if filepath.Dir(gotPath) != tmpDir || !strings.HasPrefix(filepath.Base(gotPath), "foolscap-update-0.2.2-") || !strings.HasSuffix(gotPath, ".exe") {
			t.Fatalf("installer path mismatch: got %q, want %s\\foolscap-update-0.2.2-*.exe", gotPath, tmpDir)
		}
		wantArgs := fmt.Sprintf("/S --wait-pid=%d --relaunch", os.Getpid())
		if gotArgs != wantArgs {
			t.Fatalf("installer args mismatch: got %q, want %q", gotArgs, wantArgs)
		}
		if gotWorkDir != tmpDir {
			t.Fatalf("workDir mismatch: got %q, want %q", gotWorkDir, tmpDir)
		}

		written, err := os.ReadFile(gotPath)
		if err != nil || !bytes.Equal(written, payload) {
			t.Fatalf("downloaded file mismatch: err=%v len=%d", err, len(written))
		}
	})

	t.Run("sha256_mismatch_deletes_file_and_blocks_launch", func(t *testing.T) {
		tmpDir := t.TempDir()
		app := NewApp(nil)
		app.updateDownloadDir = tmpDir
		app.allowUpdateURL = allowTestHost

		launched := false
		app.launchInstaller = func(_, _, _ string) (bool, error) {
			launched = true
			return true, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "0.2.2",
			AssetURL:      srv.URL + "/download/valid",
			SHA256:        strings.Repeat("0", 64),
		})
		if err == nil || started {
			t.Fatalf("expected SHA-256 mismatch error, got (%v, %v)", started, err)
		}
		if launched {
			t.Fatalf("launcher must not be called on SHA-256 mismatch")
		}
		entries, _ := os.ReadDir(tmpDir)
		if len(entries) != 0 {
			t.Fatalf("expected mismatched installer to be deleted, remaining=%+v", entries)
		}
	})

	t.Run("uac_cancel_returns_false_nil_and_caches_for_instant_retry", func(t *testing.T) {
		tmpDir := t.TempDir()
		app := NewApp(nil)
		app.updateDownloadDir = tmpDir
		app.allowUpdateURL = allowTestHost
		var launchPath string
		app.launchInstaller = func(installerPath, _, _ string) (bool, error) {
			launchPath = installerPath
			return false, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "0.2.2",
			AssetURL:      srv.URL + "/download/valid",
			SHA256:        validHash,
		})
		if err != nil || started {
			t.Fatalf("expected (false, nil) on UAC cancel, got (%v, %v)", started, err)
		}
		if launchPath == "" {
			t.Fatal("expected launcher to receive cached installer path")
		}
		if _, statErr := os.Stat(launchPath); statErr != nil {
			t.Fatalf("expected temp installer to stay cached after UAC cancel for instant retry, statErr=%v", statErr)
		}
	})

	t.Run("redirect_to_untrusted_host_blocked", func(t *testing.T) {
		tmpDir := t.TempDir()
		app := NewApp(nil)
		app.updateDownloadDir = tmpDir
		app.allowUpdateURL = allowTestHost

		launched := false
		app.launchInstaller = func(_, _, _ string) (bool, error) {
			launched = true
			return true, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "0.2.2",
			AssetURL:      srv.URL + "/download/redirect-evil",
		})
		if err == nil || started {
			t.Fatalf("expected redirect to untrusted host to fail, got (%v, %v)", started, err)
		}
		if err != errUntrustedUpdateURL {
			t.Fatalf("expected errUntrustedUpdateURL, got %v", err)
		}
		if launched {
			t.Fatalf("launcher must not be called on blocked redirect")
		}
	})

	t.Run("redirect_to_untrusted_host_via_proxy_blocked_without_direct_retry", func(t *testing.T) {
		redirectHits := 0
		proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			redirectHits++
			http.Redirect(w, r, "https://evil.example.com/malware.exe", http.StatusFound)
		}))
		defer proxySrv.Close()
		proxyURL, err := url.Parse(proxySrv.URL)
		if err != nil {
			t.Fatalf("url.Parse failed: %v", err)
		}

		app := NewApp(nil)
		app.updateDownloadDir = t.TempDir()
		app.allowUpdateURL = allowTestHost
		app.updateProxyFunc = func(_ *http.Request) (*url.URL, error) {
			return proxyURL, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "0.2.2",
			AssetURL:      srv.URL + "/download/valid",
		})
		if err != errUntrustedUpdateURL || started {
			t.Fatalf("expected errUntrustedUpdateURL, got (%v, %v)", started, err)
		}
		if redirectHits != 1 {
			t.Fatalf("expected single proxy hit without direct retry, got %d", redirectHits)
		}
	})

	t.Run("blocked_when_other_foolscap_window_open", func(t *testing.T) {
		app := NewApp(nil)
		app.allowUpdateURL = allowTestHost
		app.hasOtherInstancesFn = func() bool { return true }

		launched := false
		app.launchInstaller = func(_, _, _ string) (bool, error) {
			launched = true
			return true, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "0.6.3",
			AssetURL:      srv.URL + "/download/valid",
			SHA256:        validHash,
		})
		if err != errOtherWindowOpen || started || launched {
			t.Fatalf("expected errOtherWindowOpen without launch, got started=%v launched=%v err=%v", started, launched, err)
		}
	})

	t.Run("invalid_sha256_rejected_before_download", func(t *testing.T) {
		tmpDir := t.TempDir()
		app := NewApp(nil)
		app.updateDownloadDir = tmpDir
		app.allowUpdateURL = allowTestHost

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "0.2.2",
			AssetURL:      srv.URL + "/download/valid",
			SHA256:        "not-a-valid-sha256",
		})
		if err == nil || started {
			t.Fatalf("expected invalid SHA-256 format error, got (%v, %v)", started, err)
		}
	})

	t.Run("version_filename_sanitization_blocks_traversal", func(t *testing.T) {
		tmpDir := t.TempDir()
		app := NewApp(nil)
		app.updateDownloadDir = tmpDir
		app.allowUpdateURL = allowTestHost

		var gotPath string
		app.launchInstaller = func(installerPath, _, _ string) (bool, error) {
			gotPath = installerPath
			return true, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: `..\..\evil/0.2.3`,
			AssetURL:      srv.URL + "/download/valid",
			SHA256:        validHash,
		})
		if err != nil || !started {
			t.Fatalf("expected (true, nil), got (%v, %v)", started, err)
		}
		if filepath.Dir(gotPath) != tmpDir {
			t.Fatalf("sanitized installer escaped target dir: got %q, want dir %q", gotPath, tmpDir)
		}
	})
}

func TestDownloadIdleTimeoutSlowSteadySucceedsAndStallAborts(t *testing.T) {
	// 验证 newUpdateTransport 在 timeout=0 时仍保留 ResponseHeaderTimeout。
	tr := newUpdateTransport(nil, 0, maxResponseHdrTimeout)
	if tr.ResponseHeaderTimeout != maxResponseHdrTimeout {
		t.Fatalf("ResponseHeaderTimeout with timeout=0 = %v, want %v", tr.ResponseHeaderTimeout, maxResponseHdrTimeout)
	}

	chunk := []byte("0123456789abcdef")
	fullPayload := bytes.Repeat(chunk, 8)
	sum := sha256.Sum256(fullPayload)
	validHash := hex.EncodeToString(sum[:])

	stallRelease := make(chan struct{})
	defer close(stallRelease)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		switch r.URL.Path {
		case "/slow-steady":
			w.WriteHeader(http.StatusOK)
			for i := 0; i < 8; i++ {
				if _, err := w.Write(chunk); err != nil {
					return
				}
				if flusher != nil {
					flusher.Flush()
				}
				// 每块间隔 25ms，8 块总耗时 ~200ms，远超 70ms 的空闲上限，但每次读取均有数据到达。
				time.Sleep(25 * time.Millisecond)
			}
		case "/stalled":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(chunk)
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-stallRelease:
			}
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

	t.Run("slow_but_steady_download_longer_than_idle_window_succeeds", func(t *testing.T) {
		tmpDir := t.TempDir()
		app := NewApp(nil)
		app.updateDownloadDir = tmpDir
		app.allowUpdateURL = allowTestHost
		app.downloadIdleTimeout = 70 * time.Millisecond

		launched := false
		var launchedPath string
		app.launchInstaller = func(installerPath, _, _ string) (bool, error) {
			launched = true
			launchedPath = installerPath
			return true, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "0.6.2",
			AssetURL:      srv.URL + "/slow-steady",
			SHA256:        validHash,
		})
		if err != nil || !started || !launched {
			t.Fatalf("expected slow steady download to succeed, got started=%v launched=%v err=%v", started, launched, err)
		}
		got, err := os.ReadFile(launchedPath)
		if err != nil || !bytes.Equal(got, fullPayload) {
			t.Fatalf("slow steady payload mismatch: err=%v len=%d", err, len(got))
		}
	})

	t.Run("stalled_download_times_out_and_deletes_partial_temp_file", func(t *testing.T) {
		tmpDir := t.TempDir()
		app := NewApp(nil)
		app.updateDownloadDir = tmpDir
		app.allowUpdateURL = allowTestHost
		app.downloadIdleTimeout = 60 * time.Millisecond

		launched := false
		app.launchInstaller = func(string, string, string) (bool, error) {
			launched = true
			return true, nil
		}

		started, err := app.DownloadAndApplyUpdate(UpdateInfo{
			LatestVersion: "0.6.2",
			AssetURL:      srv.URL + "/stalled",
			SHA256:        validHash,
		})
		if err == nil || started || launched {
			t.Fatalf("expected stalled download to fail without launching, got started=%v launched=%v err=%v", started, launched, err)
		}
		if !strings.Contains(err.Error(), "无响应") {
			t.Fatalf("expected idle timeout message, got %q", err.Error())
		}
		entries, _ := os.ReadDir(tmpDir)
		if len(entries) != 0 {
			t.Fatalf("expected partial temp installer to be cleaned up on idle timeout, remaining=%+v", entries)
		}
	})
}

func TestDownloadUpdateAndApplyDownloadedUpdateTwoStepFlow(t *testing.T) {
	payloadV1 := []byte("MZ-installer-v0.8.2")
	sumV1 := sha256.Sum256(payloadV1)
	hashV1 := hex.EncodeToString(sumV1[:])

	payloadV2 := []byte("MZ-installer-v0.8.3")
	sumV2 := sha256.Sum256(payloadV2)
	hashV2 := hex.EncodeToString(sumV2[:])

	var downloadHits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		downloadHits++
		switch r.URL.Path {
		case "/v0.8.2":
			_, _ = w.Write(payloadV1)
		case "/v0.8.3":
			_, _ = w.Write(payloadV2)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	srvURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	allowTestHost := func(u *url.URL) bool { return u != nil && u.Host == srvURL.Host }

	tmpDir := t.TempDir()
	now := time.Date(2026, 12, 30, 14, 0, 0, 0, time.UTC)

	// 预置一个超过 24 小时的陈旧安装包、一个未满 24 小时的临时安装包及无关 .exe 文件，验证仅清理过期更新安装包。
	staleFile := filepath.Join(tmpDir, "foolscap-update-0.7.0-old.exe")
	freshFile := filepath.Join(tmpDir, "foolscap-update-0.8.1-fresh.exe")
	unrelatedFile := filepath.Join(tmpDir, "other-tool.exe")
	for _, p := range []string{staleFile, freshFile, unrelatedFile} {
		if err := os.WriteFile(p, []byte("stub"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	oldTime := now.Add(-25 * time.Hour)
	freshTime := now.Add(-2 * time.Hour)
	_ = os.Chtimes(staleFile, oldTime, oldTime)
	_ = os.Chtimes(unrelatedFile, oldTime, oldTime)
	_ = os.Chtimes(freshFile, freshTime, freshTime)

	// 模拟运行在含 uninstall.exe 的自定义安装目录中。
	installedDir := filepath.Join(t.TempDir(), "My Custom Foolscap")
	if err := os.MkdirAll(installedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installedDir, setup.UninstallExeName), []byte("uninst"), 0o644); err != nil {
		t.Fatal(err)
	}

	app := NewApp(nil)
	app.updateDownloadDir = tmpDir
	app.allowUpdateURL = allowTestHost
	app.updateNowFn = func() time.Time { return now }
	app.selfExecutableFn = func() (string, error) {
		return filepath.Join(installedDir, setup.ExeName), nil
	}

	// 未下载前调用 ApplyDownloadedUpdate 必须返回明确错误。
	if started, err := app.ApplyDownloadedUpdate(); err == nil || started {
		t.Fatalf("expected error before DownloadUpdate, got (%v, %v)", started, err)
	}

	infoV1 := UpdateInfo{
		LatestVersion: "v0.8.2",
		AssetURL:      srv.URL + "/v0.8.2",
		SHA256:        hashV1,
	}
	if err := app.DownloadUpdate(infoV1); err != nil {
		t.Fatalf("first DownloadUpdate failed: %v", err)
	}
	if downloadHits != 1 {
		t.Fatalf("expected 1 download hit, got %d", downloadHits)
	}
	// 验证超过 24h 的旧安装包被清理，freshFile 与 unrelatedFile 保留。
	if _, err := os.Stat(staleFile); !os.IsNotExist(err) {
		t.Fatalf("expected stale >24h installer to be pruned, stat err=%v", err)
	}
	if _, err := os.Stat(freshFile); err != nil {
		t.Fatalf("fresh <24h installer should be preserved: %v", err)
	}
	if _, err := os.Stat(unrelatedFile); err != nil {
		t.Fatalf("unrelated exe should be preserved: %v", err)
	}

	// 1. 首次 ApplyDownloadedUpdate 模拟用户取消 UAC -> 返回 (false, nil) 且携带 --target-dir，并保留本地缓存。
	var firstPath, firstArgs string
	app.launchInstaller = func(installerPath, args, _ string) (bool, error) {
		firstPath = installerPath
		firstArgs = args
		return false, nil
	}
	started, err := app.ApplyDownloadedUpdate()
	if err != nil || started {
		t.Fatalf("expected UAC cancel (false, nil), got (%v, %v)", started, err)
	}
	wantTargetFlag := fmt.Sprintf(`--target-dir="%s"`, installedDir)
	if !strings.Contains(firstArgs, wantTargetFlag) {
		t.Fatalf("expected --target-dir in args: got %q, want substring %q", firstArgs, wantTargetFlag)
	}

	// 2. 再次调用同版本 DownloadUpdate 必须直接复用缓存（0 次网络请求）！
	if err := app.DownloadUpdate(infoV1); err != nil {
		t.Fatalf("cached DownloadUpdate failed: %v", err)
	}
	if downloadHits != 1 {
		t.Fatalf("expected 0 extra network hits when reusing cached installer, got %d", downloadHits)
	}

	// 3. 切换到新版本 v0.8.3 时应下载到新唯一文件名并清理旧缓存文件。
	infoV2 := UpdateInfo{
		LatestVersion: "0.8.3",
		AssetURL:      srv.URL + "/v0.8.3",
		SHA256:        hashV2,
	}
	if err := app.DownloadUpdate(infoV2); err != nil {
		t.Fatalf("DownloadUpdate(v0.8.3) failed: %v", err)
	}
	if downloadHits != 2 {
		t.Fatalf("expected 2nd download hit for new version, got %d", downloadHits)
	}
	if _, err := os.Stat(firstPath); !os.IsNotExist(err) {
		t.Fatalf("expected old cached v0.8.2 installer to be removed when v0.8.3 downloaded")
	}

	// 4. 用户同意 UAC -> 返回 (true, nil) 且清空缓存指针；再次 Apply 提示未找到已下载安装包。
	var secondPath string
	app.launchInstaller = func(installerPath, _, _ string) (bool, error) {
		secondPath = installerPath
		return true, nil
	}
	started, err = app.ApplyDownloadedUpdate()
	if err != nil || !started || secondPath == "" || secondPath == firstPath {
		t.Fatalf("second ApplyDownloadedUpdate failed: started=%v path=%q err=%v", started, secondPath, err)
	}
	if startedAgain, err := app.ApplyDownloadedUpdate(); err == nil || startedAgain {
		t.Fatalf("expected pending cache cleared after successful launch, got (%v, %v)", startedAgain, err)
	}

	// 5. 便携版目录（无 uninstall.exe）不应附加 --target-dir；若缓存文件在启动前被篡改，SHA-256 校验必须拦截。
	portableDir := filepath.Join(t.TempDir(), "Downloads")
	if err := os.MkdirAll(portableDir, 0o755); err != nil {
		t.Fatal(err)
	}
	app.selfExecutableFn = func() (string, error) {
		return filepath.Join(portableDir, setup.ExeName), nil
	}
	if err := app.DownloadUpdate(infoV1); err != nil {
		t.Fatal(err)
	}
	if args := app.buildUpdateInstallerArgs(); strings.Contains(args, "--target-dir") {
		t.Fatalf("loose portable exe must NOT pass --target-dir, got %q", args)
	}
	// 篡改已缓存安装包内容，验证 ApplyDownloadedUpdate 拒绝拉起并删除。
	app.mu.Lock()
	tamperedPath := app.pendingInstallerPath
	app.mu.Unlock()
	if err := os.WriteFile(tamperedPath, []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}
	if started, err := app.ApplyDownloadedUpdate(); err == nil || started {
		t.Fatalf("expected tampered pending installer to be rejected, got (%v, %v)", started, err)
	}
	if _, err := os.Stat(tamperedPath); !os.IsNotExist(err) {
		t.Fatalf("expected tampered installer to be deleted, stat err=%v", err)
	}
}

func TestWindowsSystemProxyParsingAndOverrides(t *testing.T) {
	mustReq := func(rawURL string) *http.Request {
		req, err := http.NewRequest(http.MethodGet, rawURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		return req
	}

	// 1. 未启用系统代理时返回 nil。
	if got := resolveWindowsProxy(mustReq("https://api.github.com/repos"), windowsProxyConfig{
		Enabled: false,
		Server:  "127.0.0.1:7890",
	}); got != nil {
		t.Fatalf("disabled proxy should return nil, got %v", got)
	}

	// 2. 单一 host:port 自动补齐 http://，同时适用于 http 与 https。
	singleCfg := windowsProxyConfig{Enabled: true, Server: "127.0.0.1:7890"}
	for _, target := range []string{"https://api.github.com/latest", "http://example.com/a"} {
		got := resolveWindowsProxy(mustReq(target), singleCfg)
		if got == nil || got.String() != "http://127.0.0.1:7890" {
			t.Fatalf("single proxy for %q = %v, want http://127.0.0.1:7890", target, got)
		}
	}

	// 3. 分协议 http=...;https=...;socks=... 优先匹配对应协议，忽略 socks=。
	perSchemeCfg := windowsProxyConfig{
		Enabled: true,
		Server:  "http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080",
	}
	if got := resolveWindowsProxy(mustReq("http://example.com/x"), perSchemeCfg); got == nil || got.String() != "http://127.0.0.1:8080" {
		t.Fatalf("http per-scheme proxy = %v, want http://127.0.0.1:8080", got)
	}
	if got := resolveWindowsProxy(mustReq("https://api.github.com/x"), perSchemeCfg); got == nil || got.String() != "http://127.0.0.1:8443" {
		t.Fatalf("https per-scheme proxy = %v, want http://127.0.0.1:8443", got)
	}
	if got := resolveWindowsProxy(mustReq("https://api.github.com/x"), windowsProxyConfig{
		Enabled: true,
		Server:  "socks=127.0.0.1:1080",
	}); got != nil {
		t.Fatalf("socks-only ProxyServer should be ignored, got %v", got)
	}

	// 4. ProxyOverride 通配符、端口匹配、<local> 与回环规则。
	overrideCfg := windowsProxyConfig{
		Enabled:  true,
		Server:   "127.0.0.1:7890",
		Override: "*.corp.local;10.*;example.com:8080;<local>",
	}
	bypassed := []string{
		"http://intranet/status",
		"https://git.corp.local/repo",
		"http://10.0.0.8:9000/api",
		"http://example.com:8080/health",
		"http://localhost:3000/",
		"http://127.0.0.1:8080/",
		"http://[::1]:8080/",
	}
	for _, target := range bypassed {
		if got := resolveWindowsProxy(mustReq(target), overrideCfg); got != nil {
			t.Fatalf("expected %q to bypass proxy via ProxyOverride, got %v", target, got)
		}
	}
	proxied := []string{
		"https://api.github.com/repos/git-yafaya/foolscap/releases/latest",
		"https://objects.githubusercontent.com/asset.exe",
		"http://example.com:9090/health",
	}
	for _, target := range proxied {
		if got := resolveWindowsProxy(mustReq(target), overrideCfg); got == nil || got.String() != "http://127.0.0.1:7890" {
			t.Fatalf("expected %q to use proxy, got %v", target, got)
		}
	}

	// 显式 <-loopback> 允许回环地址走代理。
	loopbackCfg := windowsProxyConfig{
		Enabled:  true,
		Server:   "127.0.0.1:7890",
		Override: "<-loopback>",
	}
	if got := resolveWindowsProxy(mustReq("http://127.0.0.1:5000/test"), loopbackCfg); got == nil || got.String() != "http://127.0.0.1:7890" {
		t.Fatalf("expected <-loopback> to route loopback via proxy, got %v", got)
	}

	// 默认只读系统注册表调用跨平台安全不 panic。
	_, _ = readSystemProxyConfigOS()
}

func TestCheckForUpdateUsesWindowsSystemProxyAndRespectsEnvPrecedence(t *testing.T) {
	// 清空本机代理环境变量，确保测试环境确定性。
	for _, env := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(env, "")
	}

	var sysProxyHits int
	sysProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sysProxyHits++
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(githubRelease{
			TagName: "v0.9.1",
			HTMLURL: "https://github.com/git-yafaya/foolscap/releases/tag/v0.9.1",
			Assets: []githubAsset{
				{
					Name:               "foolscap-0.9.1-amd64-installer.exe",
					BrowserDownloadURL: "https://github.com/git-yafaya/foolscap/releases/download/v0.9.1/foolscap-0.9.1-amd64-installer.exe",
				},
			},
		})
	}))
	defer sysProxy.Close()
	sysProxyURL, err := url.Parse(sysProxy.URL)
	if err != nil {
		t.Fatal(err)
	}

	// 1. 无环境变量代理时，CheckForUpdate 自动走 Windows 系统代理。
	app := NewApp(nil)
	app.currentVersion = "0.8.0"
	app.updateAPIURL = "http://update.invalid/releases/latest"
	app.envProxyFunc = func(*http.Request) (*url.URL, error) { return nil, nil }
	app.readSystemProxyFn = func() (windowsProxyConfig, bool) {
		return windowsProxyConfig{
			Enabled: true,
			Server:  sysProxyURL.Host,
		}, true
	}

	info, err := app.CheckForUpdate()
	if err != nil || !info.HasUpdate || info.LatestVersion != "0.9.1" {
		t.Fatalf("CheckForUpdate via Windows system proxy failed: info=%+v err=%v", info, err)
	}
	if sysProxyHits != 1 {
		t.Fatalf("expected Windows system proxy to handle request once, hits=%d", sysProxyHits)
	}

	// 2. 同时存在环境变量代理时，环境变量必须优先于系统代理。
	var envProxyHits int
	envProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		envProxyHits++
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(githubRelease{
			TagName: "v0.9.2",
			HTMLURL: "https://github.com/git-yafaya/foolscap/releases/tag/v0.9.2",
			Assets: []githubAsset{
				{
					Name:               "foolscap-0.9.2-amd64-installer.exe",
					BrowserDownloadURL: "https://github.com/git-yafaya/foolscap/releases/download/v0.9.2/foolscap-0.9.2-amd64-installer.exe",
				},
			},
		})
	}))
	defer envProxy.Close()
	envProxyURL, err := url.Parse(envProxy.URL)
	if err != nil {
		t.Fatal(err)
	}
	app.envProxyFunc = func(*http.Request) (*url.URL, error) { return envProxyURL, nil }

	infoEnv, err := app.CheckForUpdate()
	if err != nil || !infoEnv.HasUpdate || infoEnv.LatestVersion != "0.9.2" {
		t.Fatalf("CheckForUpdate with HTTP_PROXY precedence failed: info=%+v err=%v", infoEnv, err)
	}
	if envProxyHits != 1 || sysProxyHits != 1 {
		t.Fatalf("expected env proxy precedence (envHits=%d sysHits=%d)", envProxyHits, sysProxyHits)
	}

	// 3. 系统代理指向失效端口时仍自动回退直连成功。
	app.envProxyFunc = func(*http.Request) (*url.URL, error) { return nil, nil }
	directSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(githubRelease{
			TagName: "v0.9.3",
			HTMLURL: "https://github.com/git-yafaya/foolscap/releases/tag/v0.9.3",
			Assets: []githubAsset{
				{
					Name:               "foolscap-0.9.3-amd64-installer.exe",
					BrowserDownloadURL: "https://github.com/git-yafaya/foolscap/releases/download/v0.9.3/foolscap-0.9.3-amd64-installer.exe",
				},
			},
		})
	}))
	defer directSrv.Close()

	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := deadLn.Addr().String()
	_ = deadLn.Close()

	app.updateAPIURL = directSrv.URL
	app.readSystemProxyFn = func() (windowsProxyConfig, bool) {
		return windowsProxyConfig{
			Enabled:  true,
			Server:   deadAddr,
			Override: "<-loopback>",
		}, true
	}
	infoDirect, err := app.CheckForUpdate()
	if err != nil || !infoDirect.HasUpdate || infoDirect.LatestVersion != "0.9.3" {
		t.Fatalf("expected dead Windows system proxy to fall back to direct, got info=%+v err=%v", infoDirect, err)
	}
}
