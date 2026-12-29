// 本文件测试大文件 HTTP 二进制桥接的阈值切换、一次性令牌校验、上传限额、过期清理与 SaveFile 原子落盘。
package desktop

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func makeBinaryPattern(size int) []byte {
	data := make([]byte, size)
	for i := range data {
		data[i] = byte((i*31 + 17) & 0xff)
	}
	return data
}

func TestBlobBridgeDisabledByDefaultPreservesInlineBytes(t *testing.T) {
	dir := t.TempDir()
	largePath := filepath.Join(dir, "large.bin")
	want := makeBinaryPattern(blobTransferThreshold + 4096)
	if err := os.WriteFile(largePath, want, 0o644); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}

	app := NewApp(nil)

	single, err := app.ReadFile(largePath)
	if err != nil || single == nil {
		t.Fatalf("ReadFile failed: payload=%+v err=%v", single, err)
	}
	if single.BlobToken != "" {
		t.Fatalf("expected empty BlobToken when bridge disabled, got %q", single.BlobToken)
	}
	if !bytes.Equal(single.Bytes, want) {
		t.Fatalf("ReadFile inline bytes mismatch: len=%d want=%d", len(single.Bytes), len(want))
	}

	batch, err := app.ReadFiles([]string{largePath})
	if err != nil || len(batch) != 1 {
		t.Fatalf("ReadFiles failed: len=%d err=%v", len(batch), err)
	}
	if batch[0].BlobToken != "" || !bytes.Equal(batch[0].Bytes, want) {
		t.Fatalf("ReadFiles inline payload mismatch: token=%q len=%d", batch[0].BlobToken, len(batch[0].Bytes))
	}
}

func TestBlobBridgeDownloadThresholdAndSingleUse(t *testing.T) {
	dir := t.TempDir()
	exactPath := filepath.Join(dir, "exact-256k.bin")
	largePath := filepath.Join(dir, "over-256k.bin")

	exactData := makeBinaryPattern(blobTransferThreshold)
	largeData := makeBinaryPattern(blobTransferThreshold + 1)
	if err := os.WriteFile(exactPath, exactData, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(largePath, largeData, 0o644); err != nil {
		t.Fatal(err)
	}

	app := NewApp(nil)
	handler := app.BlobHTTPHandler()

	// 恰好等于 256 KB 的文件保持内联字节，不走 HTTP 桥接。
	exactPayload, err := app.ReadFile(exactPath)
	if err != nil || exactPayload == nil {
		t.Fatalf("ReadFile(exact) failed: %v", err)
	}
	if exactPayload.BlobToken != "" {
		t.Fatalf("expected inline transfer at exact threshold, got BlobToken=%q", exactPayload.BlobToken)
	}
	if !bytes.Equal(exactPayload.Bytes, exactData) {
		t.Fatalf("exact threshold bytes mismatch")
	}

	// 超过 256 KB 的文件仅在 JSON 中下发 32 位十六进制令牌，Bytes 置空。
	largePayload, err := app.ReadFile(largePath)
	if err != nil || largePayload == nil {
		t.Fatalf("ReadFile(large) failed: %v", err)
	}
	if largePayload.Bytes != nil {
		t.Fatalf("expected nil inline Bytes for large file, got len=%d", len(largePayload.Bytes))
	}
	if !validBlobTokenPattern.MatchString(largePayload.BlobToken) {
		t.Fatalf("invalid BlobToken format: %q", largePayload.BlobToken)
	}
	rawJSON, err := json.Marshal(largePayload)
	if err != nil {
		t.Fatalf("json.Marshal failed: %v", err)
	}
	if len(rawJSON) > 1024 {
		t.Fatalf("large FilePayload JSON unexpectedly large: %d bytes", len(rawJSON))
	}

	// 首次 GET 应返回原始字节及预期响应头。
	req := httptest.NewRequest(http.MethodGet, blobDownloadPrefix+largePayload.BlobToken, nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET blob status = %d, want 200", rec.Code)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/octet-stream" {
		t.Fatalf("Content-Type = %q, want application/octet-stream", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if got := rec.Header().Get("Content-Length"); got != strconv.Itoa(len(largeData)) {
		t.Fatalf("Content-Length = %q, want %d", got, len(largeData))
	}
	if !bytes.Equal(rec.Body.Bytes(), largeData) {
		t.Fatalf("downloaded blob bytes mismatch: len=%d want=%d", rec.Body.Len(), len(largeData))
	}

	// 令牌为一次性消费，重放 GET 必须返回 404。
	replayReq := httptest.NewRequest(http.MethodGet, blobDownloadPrefix+largePayload.BlobToken, nil)
	replayRec := httptest.NewRecorder()
	handler.ServeHTTP(replayRec, replayReq)
	if replayRec.Code != http.StatusNotFound {
		t.Fatalf("replay GET status = %d, want 404", replayRec.Code)
	}
}

func TestBlobBridgeReadFilesCleansUpPendingBlobsOnError(t *testing.T) {
	dir := t.TempDir()
	largePath := filepath.Join(dir, "large.bin")
	missingPath := filepath.Join(dir, "missing.bin")
	if err := os.WriteFile(largePath, makeBinaryPattern(blobTransferThreshold+128), 0o644); err != nil {
		t.Fatal(err)
	}

	app := NewApp(nil)
	_ = app.BlobHTTPHandler()

	if _, err := app.ReadFiles([]string{largePath, missingPath}); err == nil {
		t.Fatalf("expected ReadFiles error for missing second file")
	}

	app.blobMu.Lock()
	remaining := len(app.pendingBlobs)
	app.blobMu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected failed ReadFiles to discard pending blobs, got %d remaining", remaining)
	}
}

func TestBlobBridgeValidationAndMethods(t *testing.T) {
	app := NewApp(nil)
	handler := app.BlobHTTPHandler()
	validUnused := strings.Repeat("a", 32)

	cases := []struct {
		name       string
		method     string
		target     string
		wantStatus int
	}{
		{"unknown_download_token", http.MethodGet, blobDownloadPrefix + validUnused, http.StatusNotFound},
		{"empty_download_token", http.MethodGet, blobDownloadPrefix, http.StatusNotFound},
		{"uppercase_download_token", http.MethodGet, blobDownloadPrefix + strings.Repeat("A", 32), http.StatusNotFound},
		{"traversal_download_token", http.MethodGet, blobDownloadPrefix + "../" + validUnused, http.StatusNotFound},
		{"extra_slash_download_token", http.MethodGet, blobDownloadPrefix + validUnused + "/extra", http.StatusNotFound},
		{"wrong_method_download", http.MethodPost, blobDownloadPrefix + validUnused, http.StatusMethodNotAllowed},
		{"unknown_upload_token", http.MethodPost, blobUploadPrefix + validUnused, http.StatusNotFound},
		{"empty_upload_token", http.MethodPost, blobUploadPrefix, http.StatusNotFound},
		{"uppercase_upload_token", http.MethodPost, blobUploadPrefix + strings.Repeat("B", 32), http.StatusNotFound},
		{"traversal_upload_token", http.MethodPost, blobUploadPrefix + "../secret", http.StatusNotFound},
		{"wrong_method_upload", http.MethodGet, blobUploadPrefix + validUnused, http.StatusMethodNotAllowed},
		{"unmatched_path", http.MethodGet, "/favicon.ico", http.StatusNotFound},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, nil)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("%s %s status = %d, want %d", tc.method, tc.target, rec.Code, tc.wantStatus)
			}
		})
	}
}

func TestBlobBridgeUploadAndSaveFileRoundTrip(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(nil)
	handler := app.BlobHTTPHandler()

	payload := makeBinaryPattern(blobTransferThreshold + 8192)
	targetPath := filepath.Join(dir, "saved-large.txt")

	token, err := app.PrepareUploadBlob()
	if err != nil {
		t.Fatalf("PrepareUploadBlob failed: %v", err)
	}
	if !validBlobTokenPattern.MatchString(token) {
		t.Fatalf("unexpected upload token: %q", token)
	}

	postReq := httptest.NewRequest(http.MethodPost, blobUploadPrefix+token, bytes.NewReader(payload))
	postReq.Header.Set("Content-Type", "application/octet-stream")
	postRec := httptest.NewRecorder()
	handler.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusNoContent {
		t.Fatalf("POST upload status = %d, want 204", postRec.Code)
	}
	if got := postRec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("POST Cache-Control = %q, want no-store", got)
	}

	// 重复向已上传令牌 POST 必须被拒绝，且不得覆盖原有字节。
	dupReq := httptest.NewRequest(http.MethodPost, blobUploadPrefix+token, bytes.NewReader([]byte("corrupted")))
	dupRec := httptest.NewRecorder()
	handler.ServeHTTP(dupRec, dupReq)
	if dupRec.Code != http.StatusConflict {
		t.Fatalf("duplicate POST status = %d, want 409", dupRec.Code)
	}

	res, err := app.SaveFile(SaveRequest{
		Name:      "saved-large.txt",
		Path:      targetPath,
		Bytes:     []byte{},
		BlobToken: token,
	})
	if err != nil || res == nil || res.Conflict || res.DestExists {
		t.Fatalf("SaveFile with BlobToken failed: res=%+v err=%v", res, err)
	}

	onDisk, err := os.ReadFile(targetPath)
	if err != nil {
		t.Fatalf("ReadFile after SaveFile failed: %v", err)
	}
	if !bytes.Equal(onDisk, payload) {
		t.Fatalf("saved bytes mismatch: got len=%d want len=%d", len(onDisk), len(payload))
	}

	// 消费后的上传令牌不可再次用于 SaveFile。
	if _, err := app.SaveFile(SaveRequest{
		Name:      "saved-large.txt",
		Path:      targetPath,
		BlobToken: token,
	}); err == nil {
		t.Fatalf("expected replay SaveFile with consumed BlobToken to fail")
	}
}

func TestBlobBridgeSaveFileRenameCancelAndInvalidTokens(t *testing.T) {
	t.Run("rename_on_save_uses_uploaded_blob", func(t *testing.T) {
		dir := t.TempDir()
		app := NewApp(nil)
		handler := app.BlobHTTPHandler()

		oldPath := filepath.Join(dir, "draft.txt")
		newPath := filepath.Join(dir, "draft.md")
		initial, err := app.SaveFile(SaveRequest{Name: "draft.txt", Path: oldPath, Bytes: []byte("old")})
		if err != nil {
			t.Fatal(err)
		}

		want := makeBinaryPattern(blobTransferThreshold + 2048)
		token, err := app.PrepareUploadBlob()
		if err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+token, bytes.NewReader(want)))
		if rec.Code != http.StatusNoContent {
			t.Fatalf("upload status = %d, want 204", rec.Code)
		}

		res, err := app.SaveFile(SaveRequest{
			Name:            "draft.txt",
			Path:            oldPath,
			BlobToken:       token,
			ExpectedModTime: initial.ModTime,
			RenameTo:        "draft.md",
		})
		if err != nil || res == nil || res.Path != newPath {
			t.Fatalf("rename SaveFile with blob failed: res=%+v err=%v", res, err)
		}
		if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
			t.Fatalf("expected old file removed after rename save")
		}
		got, err := os.ReadFile(newPath)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("renamed file bytes mismatch: err=%v len=%d", err, len(got))
		}
	})

	t.Run("save_as_cancel_releases_uploaded_blob", func(t *testing.T) {
		app := NewApp(nil)
		handler := app.BlobHTTPHandler()
		app.saveFileDialogFn = func(_ context.Context, _ runtime.SaveDialogOptions) (string, error) {
			return "", nil
		}

		token, err := app.PrepareUploadBlob()
		if err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+token, bytes.NewReader([]byte("cancel-me"))))
		if rec.Code != http.StatusNoContent {
			t.Fatalf("upload status = %d, want 204", rec.Code)
		}

		res, err := app.SaveFile(SaveRequest{
			Name:      "untitled.txt",
			SaveAs:    true,
			BlobToken: token,
		})
		if err != nil || res != nil {
			t.Fatalf("expected nil result on canceled dialog, got res=%+v err=%v", res, err)
		}
		app.blobMu.Lock()
		remaining := len(app.uploadedBlobs)
		app.blobMu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected uploaded blob to be released on dialog cancel, got %d remaining", remaining)
		}
	})

	t.Run("unuploaded_and_malformed_tokens_fail_before_dialog", func(t *testing.T) {
		app := NewApp(nil)
		_ = app.BlobHTTPHandler()
		dialogCalled := false
		app.saveFileDialogFn = func(_ context.Context, _ runtime.SaveDialogOptions) (string, error) {
			dialogCalled = true
			return "", nil
		}

		// 仅预分配未 POST 上传的令牌不能通过 SaveFile。
		unUploaded, err := app.PrepareUploadBlob()
		if err != nil {
			t.Fatal(err)
		}
		if _, err := app.SaveFile(SaveRequest{Name: "a.txt", SaveAs: true, BlobToken: unUploaded}); err == nil {
			t.Fatalf("expected un-uploaded BlobToken to fail SaveFile")
		}
		if dialogCalled {
			t.Fatalf("SaveFile must reject invalid BlobToken before opening dialog")
		}

		// 空白或格式错误的令牌不得静默回退到空 Bytes。
		for _, bad := range []string{"   ", "not-a-valid-token", strings.Repeat("0", 32)} {
			if _, err := app.SaveFile(SaveRequest{Name: "a.txt", SaveAs: true, BlobToken: bad}); err == nil {
				t.Fatalf("expected bad BlobToken %q to fail SaveFile", bad)
			}
		}
		if dialogCalled {
			t.Fatalf("SaveFile must not open dialog for bad tokens")
		}
	})
}

func TestBlobBridgeUploadSizeLimit(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(nil)
	app.maxBlobUploadBytes = 1024
	handler := app.BlobHTTPHandler()

	// 恰好等于上限应返回 204 并完整落盘。
	okToken, err := app.PrepareUploadBlob()
	if err != nil {
		t.Fatal(err)
	}
	exactBody := makeBinaryPattern(1024)
	okRec := httptest.NewRecorder()
	handler.ServeHTTP(okRec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+okToken, bytes.NewReader(exactBody)))
	if okRec.Code != http.StatusNoContent {
		t.Fatalf("exact-limit upload status = %d, want 204", okRec.Code)
	}
	outPath := filepath.Join(dir, "exact-limit.bin")
	if _, err := app.SaveFile(SaveRequest{Name: "exact-limit.bin", Path: outPath, BlobToken: okToken}); err != nil {
		t.Fatalf("SaveFile exact-limit failed: %v", err)
	}
	got, _ := os.ReadFile(outPath)
	if !bytes.Equal(got, exactBody) {
		t.Fatalf("exact-limit bytes mismatch")
	}

	// 超过上限 1 字节应返回 413 并立即销毁槽位。
	overToken, err := app.PrepareUploadBlob()
	if err != nil {
		t.Fatal(err)
	}
	overRec := httptest.NewRecorder()
	handler.ServeHTTP(overRec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+overToken, bytes.NewReader(makeBinaryPattern(1025))))
	if overRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("over-limit upload status = %d, want 413", overRec.Code)
	}
	if _, err := app.SaveFile(SaveRequest{Name: "over.bin", Path: filepath.Join(dir, "over.bin"), BlobToken: overToken}); err == nil {
		t.Fatalf("expected SaveFile after 413 upload to fail")
	}
	app.blobMu.Lock()
	remaining := len(app.uploadedBlobs)
	app.blobMu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected 413 upload slot to be cleaned up, got %d remaining", remaining)
	}
}

func TestBlobBridgeExpirationAndSweep(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)

	app := NewApp(nil)
	app.blobNowFn = func() time.Time { return now }
	handler := app.BlobHTTPHandler()

	largePath := filepath.Join(dir, "expire.bin")
	if err := os.WriteFile(largePath, makeBinaryPattern(blobTransferThreshold+64), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. 待下载条目超过 2 分钟后应失效返回 404。
	payload, err := app.ReadFile(largePath)
	if err != nil || payload == nil || payload.BlobToken == "" {
		t.Fatalf("ReadFile failed: payload=%+v err=%v", payload, err)
	}

	// 2. 预分配的上传令牌超过 2 分钟后 POST 应返回 404。
	expiredReserve, err := app.PrepareUploadBlob()
	if err != nil {
		t.Fatal(err)
	}

	// 3. 已上传但超时未保存的令牌，在 2 分钟后 SaveFile 应失败。
	expiredUpload, err := app.PrepareUploadBlob()
	if err != nil {
		t.Fatal(err)
	}
	upRec := httptest.NewRecorder()
	handler.ServeHTTP(upRec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+expiredUpload, bytes.NewReader([]byte("stale"))))
	if upRec.Code != http.StatusNoContent {
		t.Fatalf("upload status = %d, want 204", upRec.Code)
	}

	now = now.Add(blobTTL)

	dlRec := httptest.NewRecorder()
	handler.ServeHTTP(dlRec, httptest.NewRequest(http.MethodGet, blobDownloadPrefix+payload.BlobToken, nil))
	if dlRec.Code != http.StatusNotFound {
		t.Fatalf("expired GET status = %d, want 404", dlRec.Code)
	}

	resRec := httptest.NewRecorder()
	handler.ServeHTTP(resRec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+expiredReserve, bytes.NewReader([]byte("late"))))
	if resRec.Code != http.StatusNotFound {
		t.Fatalf("expired reserve POST status = %d, want 404", resRec.Code)
	}

	if _, err := app.SaveFile(SaveRequest{
		Name:      "stale.txt",
		Path:      filepath.Join(dir, "stale.txt"),
		BlobToken: expiredUpload,
	}); err == nil {
		t.Fatalf("expected expired uploaded blob to fail SaveFile")
	}

	app.blobMu.Lock()
	pendingCount := len(app.pendingBlobs)
	uploadCount := len(app.uploadedBlobs)
	app.blobMu.Unlock()
	if pendingCount != 0 || uploadCount != 0 {
		t.Fatalf("expected expired entries swept, got pending=%d upload=%d", pendingCount, uploadCount)
	}
}

func TestBlobBridgeConcurrentSingleUse(t *testing.T) {
	dir := t.TempDir()
	want := makeBinaryPattern(blobTransferThreshold + 512)
	largePath := filepath.Join(dir, "race.bin")
	if err := os.WriteFile(largePath, want, 0o644); err != nil {
		t.Fatal(err)
	}

	app := NewApp(nil)
	handler := app.BlobHTTPHandler()

	payload, err := app.ReadFile(largePath)
	if err != nil || payload == nil || payload.BlobToken == "" {
		t.Fatalf("ReadFile failed: %v", err)
	}

	const workers = 8
	var okCount atomic.Int32
	var notFoundCount atomic.Int32
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func() {
			defer wg.Done()
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, blobDownloadPrefix+payload.BlobToken, nil))
			switch rec.Code {
			case http.StatusOK:
				if bytes.Equal(rec.Body.Bytes(), want) {
					okCount.Add(1)
				}
			case http.StatusNotFound:
				notFoundCount.Add(1)
			}
		}()
	}
	wg.Wait()

	if okCount.Load() != 1 || notFoundCount.Load() != workers-1 {
		t.Fatalf("concurrent GET results: ok=%d notFound=%d, want 1 and %d", okCount.Load(), notFoundCount.Load(), workers-1)
	}

	// 并发 POST 同一上传令牌：仅允许 1 次返回 204，其余返回 409。
	upToken, err := app.PrepareUploadBlob()
	if err != nil {
		t.Fatal(err)
	}
	var uploadedCount atomic.Int32
	var conflictCount atomic.Int32
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func() {
			defer wg.Done()
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+upToken, bytes.NewReader(want)))
			switch rec.Code {
			case http.StatusNoContent:
				uploadedCount.Add(1)
			case http.StatusConflict:
				conflictCount.Add(1)
			}
		}()
	}
	wg.Wait()

	if uploadedCount.Load() != 1 || conflictCount.Load() != workers-1 {
		t.Fatalf("concurrent POST results: 204=%d 409=%d, want 1 and %d", uploadedCount.Load(), conflictCount.Load(), workers-1)
	}
}

type fakeReleaseTimer struct {
	mu      sync.Mutex
	delay   time.Duration
	fn      func()
	stopped bool
	fired   bool
}

func (ft *fakeReleaseTimer) Stop() bool {
	ft.mu.Lock()
	defer ft.mu.Unlock()
	if ft.stopped || ft.fired {
		return false
	}
	ft.stopped = true
	return true
}

func (ft *fakeReleaseTimer) fire() bool {
	ft.mu.Lock()
	if ft.stopped || ft.fired {
		ft.mu.Unlock()
		return false
	}
	ft.fired = true
	fn := ft.fn
	ft.mu.Unlock()
	fn()
	return true
}

type fakeTimerScheduler struct {
	mu     sync.Mutex
	timers []*fakeReleaseTimer
}

func (s *fakeTimerScheduler) factory(d time.Duration, fn func()) releaseTimer {
	ft := &fakeReleaseTimer{delay: d, fn: fn}
	s.mu.Lock()
	s.timers = append(s.timers, ft)
	s.mu.Unlock()
	return ft
}

func (s *fakeTimerScheduler) totalCreated() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.timers)
}

func (s *fakeTimerScheduler) pendingCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, ft := range s.timers {
		ft.mu.Lock()
		if !ft.stopped && !ft.fired {
			n++
		}
		ft.mu.Unlock()
	}
	return n
}

func (s *fakeTimerScheduler) lastDelay() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.timers) == 0 {
		return 0
	}
	return s.timers[len(s.timers)-1].delay
}

func (s *fakeTimerScheduler) fireAllPending() int {
	s.mu.Lock()
	snapshot := append([]*fakeReleaseTimer(nil), s.timers...)
	s.mu.Unlock()

	fired := 0
	for _, ft := range snapshot {
		if ft.fire() {
			fired++
		}
	}
	return fired
}

func TestBlobBridgeFileBackedStreamingAndMissingFileAfterRead(t *testing.T) {
	dir := t.TempDir()
	largePath := filepath.Join(dir, "streamed-5mb.bin")
	want := makeBinaryPattern(largeBlobReleaseThreshold + 1024*1024)
	if err := os.WriteFile(largePath, want, 0o644); err != nil {
		t.Fatal(err)
	}

	var releaseCount atomic.Int32
	scheduler := &fakeTimerScheduler{}

	app := NewApp(nil)
	app.newReleaseTimer = scheduler.factory
	app.blobReleaseMemoryFn = func() {
		releaseCount.Add(1)
	}
	handler := app.BlobHTTPHandler()

	// 1. ReadFile 只登记磁盘路径，不将大文件字节常驻 pendingBlobs。
	payload, err := app.ReadFile(largePath)
	if err != nil || payload == nil || payload.BlobToken == "" || payload.Bytes != nil {
		t.Fatalf("ReadFile(5 MiB) unexpected payload=%+v err=%v", payload, err)
	}
	app.blobMu.Lock()
	entry, ok := app.pendingBlobs[payload.BlobToken]
	app.blobMu.Unlock()
	if !ok || entry.filePath != largePath || entry.size != int64(len(want)) {
		t.Fatalf("expected file-backed pendingBlob for %s, got ok=%v entry=%+v", largePath, ok, entry)
	}

	// 2. GET 流式下发完整 5 MiB 字节，并按 500 ms 默认防抖登记 OS 内存归还。
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, blobDownloadPrefix+payload.BlobToken, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET 5 MiB status = %d, want 200", rec.Code)
	}
	if !bytes.Equal(rec.Body.Bytes(), want) {
		t.Fatalf("streamed 5 MiB mismatch: got=%d want=%d", rec.Body.Len(), len(want))
	}
	if scheduler.pendingCount() != 1 || scheduler.lastDelay() != defaultBlobReleaseDebounce {
		t.Fatalf("expected 1 pending release timer with delay %v, got count=%d delay=%v", defaultBlobReleaseDebounce, scheduler.pendingCount(), scheduler.lastDelay())
	}
	scheduler.fireAllPending()
	if got := releaseCount.Load(); got != 1 {
		t.Fatalf("releaseCount = %d, want 1", got)
	}

	// 3. 若磁盘文件在 ReadFile 与 GET 之间被删除，GET 应返回 404。
	payload2, err := app.ReadFile(largePath)
	if err != nil || payload2 == nil || payload2.BlobToken == "" {
		t.Fatalf("second ReadFile failed: %v", err)
	}
	if err := os.Remove(largePath); err != nil {
		t.Fatal(err)
	}
	missingRec := httptest.NewRecorder()
	handler.ServeHTTP(missingRec, httptest.NewRequest(http.MethodGet, blobDownloadPrefix+payload2.BlobToken, nil))
	if missingRec.Code != http.StatusNotFound {
		t.Fatalf("GET after file removal status = %d, want 404", missingRec.Code)
	}
}

func TestBlobBridgeLargeUploadTriggersDebouncedMemoryRelease(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)

	var releaseCount atomic.Int32
	scheduler := &fakeTimerScheduler{}

	app := NewApp(nil)
	app.blobNowFn = func() time.Time { return now }
	app.newReleaseTimer = scheduler.factory
	app.blobReleaseMemoryFn = func() {
		releaseCount.Add(1)
	}
	handler := app.BlobHTTPHandler()

	// 1. 连续保存两个 4 MiB 文件，防抖取消前一个计时器并合并为单次 OS 内存归还。
	bigBody := makeBinaryPattern(largeBlobReleaseThreshold)
	for i := 0; i < 2; i++ {
		tok, err := app.PrepareUploadBlob()
		if err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+tok, bytes.NewReader(bigBody)))
		if rec.Code != http.StatusNoContent {
			t.Fatalf("POST #%d status = %d, want 204", i, rec.Code)
		}
		outPath := filepath.Join(dir, "big-"+strconv.Itoa(i)+".bin")
		if _, err := app.SaveFile(SaveRequest{Name: filepath.Base(outPath), Path: outPath, BlobToken: tok}); err != nil {
			t.Fatalf("SaveFile #%d failed: %v", i, err)
		}
	}

	if scheduler.totalCreated() != 2 || scheduler.pendingCount() != 1 {
		t.Fatalf("expected 2 timers created with 1 pending (first stopped), got created=%d pending=%d", scheduler.totalCreated(), scheduler.pendingCount())
	}
	if scheduler.lastDelay() != defaultBlobReleaseDebounce {
		t.Fatalf("expected default debounce delay %v, got %v", defaultBlobReleaseDebounce, scheduler.lastDelay())
	}
	scheduler.fireAllPending()
	if got := releaseCount.Load(); got != 1 {
		t.Fatalf("expected two back-to-back 4 MiB saves to coalesce into 1 release, got %d", got)
	}

	// 2. 已上传但超时清理的 4 MiB 缓存也应触发 OS 内存归还。
	staleTok, err := app.PrepareUploadBlob()
	if err != nil {
		t.Fatal(err)
	}
	staleRec := httptest.NewRecorder()
	handler.ServeHTTP(staleRec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+staleTok, bytes.NewReader(bigBody)))
	if staleRec.Code != http.StatusNoContent {
		t.Fatalf("POST stale status = %d, want 204", staleRec.Code)
	}
	now = now.Add(blobTTL)
	if _, err := app.PrepareUploadBlob(); err != nil {
		t.Fatal(err)
	}

	if scheduler.pendingCount() != 1 {
		t.Fatalf("expected 1 pending release timer after expired 4 MiB sweep, got %d", scheduler.pendingCount())
	}
	scheduler.fireAllPending()
	if got := releaseCount.Load(); got != 2 {
		t.Fatalf("releaseCount after sweep = %d, want 2", got)
	}

	// 3. 小于 4 MiB 的上传保存不应触发额外 OS 内存归还。
	createdBeforeSmall := scheduler.totalCreated()
	smallTok, err := app.PrepareUploadBlob()
	if err != nil {
		t.Fatal(err)
	}
	smallRec := httptest.NewRecorder()
	handler.ServeHTTP(smallRec, httptest.NewRequest(http.MethodPost, blobUploadPrefix+smallTok, bytes.NewReader(makeBinaryPattern(blobTransferThreshold+1024))))
	if smallRec.Code != http.StatusNoContent {
		t.Fatalf("POST small status = %d, want 204", smallRec.Code)
	}
	if _, err := app.SaveFile(SaveRequest{Name: "small.bin", Path: filepath.Join(dir, "small.bin"), BlobToken: smallTok}); err != nil {
		t.Fatal(err)
	}
	if scheduler.totalCreated() != createdBeforeSmall || scheduler.pendingCount() != 0 {
		t.Fatalf("small upload should not schedule OS memory release, created=%d->%d pending=%d", createdBeforeSmall, scheduler.totalCreated(), scheduler.pendingCount())
	}
	scheduler.fireAllPending()
	if got := releaseCount.Load(); got != 2 {
		t.Fatalf("small upload should not trigger OS memory release, got count=%d", got)
	}
}
