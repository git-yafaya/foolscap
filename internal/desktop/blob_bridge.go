// 本文件实现大文件原始字节的 HTTP 二进制桥接，通过 64 KB 流式读取与防抖内存归还绕过 Wails JSON/Base64 开销。
package desktop

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"time"
)

const (
	blobTransferThreshold      = 256 * 1024
	blobStreamBufferSize       = 64 * 1024
	largeBlobReleaseThreshold  = 4 * 1024 * 1024
	defaultBlobReleaseDebounce = 500 * time.Millisecond
	blobTTL                    = 2 * time.Minute
	blobTokenByteLen          = 16
	blobDownloadPrefix        = "/__foolscap_blob/"
	blobUploadPrefix          = "/__foolscap_upload/"
	errBlobTokenGenerate      = "无法生成临时文件传输令牌。"
	errInvalidBlobToken       = "文件传输数据已过期或无效，请重新保存。"
	errUploadReadFailed       = "无法读取上传的文件字节。"
	errUploadTooLarge         = "文件超过 100 MB 上限，无法保存。"
)

var validBlobTokenPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

type pendingBlob struct {
	filePath  string
	size      int64
	expiresAt time.Time
}

type uploadBlobSlot struct {
	data      []byte
	uploading bool
	uploaded  bool
	expiresAt time.Time
}

// releaseTimer 抽象可取消的防抖计时器，便于生产使用 time.AfterFunc 而测试注入确定性时钟。
type releaseTimer interface {
	Stop() bool
}

// BlobHTTPHandler 启用大文件二进制传输桥接，并返回挂载到 Wails AssetServer 的 HTTP 处理器。
func (a *App) BlobHTTPHandler() http.Handler {
	a.blobMu.Lock()
	a.enableBlobBridge = true
	a.blobMu.Unlock()

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, blobDownloadPrefix):
			a.handleBlobDownload(w, r)
		case strings.HasPrefix(r.URL.Path, blobUploadPrefix):
			a.handleBlobUpload(w, r)
		default:
			w.Header().Set("Cache-Control", "no-store")
			http.NotFound(w, r)
		}
	})
}

// PrepareUploadBlob 预分配一个 2 分钟有效的一次性大文件上传令牌，供前端通过 HTTP POST 上传原始字节。
func (a *App) PrepareUploadBlob() (string, error) {
	token, err := generateBlobToken()
	if err != nil {
		return "", errors.New(errBlobTokenGenerate)
	}

	now := a.blobNow()
	a.blobMu.Lock()
	freedLarge := a.sweepExpiredBlobsLocked(now)
	if a.uploadedBlobs == nil {
		a.uploadedBlobs = make(map[string]*uploadBlobSlot)
	}
	a.uploadedBlobs[token] = &uploadBlobSlot{
		expiresAt: now.Add(blobTTL),
	}
	a.blobMu.Unlock()

	a.scheduleLargeBlobMemoryRelease(freedLarge)
	return token, nil
}

// handleBlobDownload 按一次性令牌以 64 KB 缓冲区直接流式下发磁盘原始字节，避免在 Go 堆中整块分配大文件内存。
func (a *App) handleBlobDownload(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
		return
	}

	token := strings.TrimPrefix(r.URL.Path, blobDownloadPrefix)
	if !validBlobTokenPattern.MatchString(token) {
		http.NotFound(w, r)
		return
	}

	entry, ok := a.popPendingBlob(token)
	if !ok {
		http.NotFound(w, r)
		return
	}

	f, err := os.Open(entry.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			http.NotFound(w, r)
			return
		}
		http.Error(w, "无法读取请求的文件。", http.StatusInternalServerError)
		return
	}
	defer f.Close()

	stat, err := f.Stat()
	if err != nil || stat.IsDir() || !stat.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	if stat.Size() > maxFileBytes {
		http.Error(w, errFileTooLarge, http.StatusRequestEntityTooLarge)
		return
	}

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(stat.Size(), 10))
	w.WriteHeader(http.StatusOK)

	if stat.Size() > 0 {
		buf := make([]byte, blobStreamBufferSize)
		written, _ := io.CopyBuffer(w, io.LimitReader(f, stat.Size()), buf)
		if written >= largeBlobReleaseThreshold {
			// Wails 响应写入器可能在完成发送时短时持有大块缓冲，延迟防抖释放以便及时归还给操作系统。
			a.scheduleLargeBlobMemoryRelease(written)
		}
	}
}

// handleBlobUpload 校验已预分配的上传令牌并接收受 100 MB 上限保护的原始文件字节。
func (a *App) handleBlobUpload(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
		return
	}

	token := strings.TrimPrefix(r.URL.Path, blobUploadPrefix)
	if !validBlobTokenPattern.MatchString(token) {
		http.NotFound(w, r)
		return
	}

	status := a.beginUploadSlot(token)
	if status != http.StatusOK {
		if status == http.StatusNotFound {
			http.NotFound(w, r)
			return
		}
		http.Error(w, http.StatusText(status), status)
		return
	}

	body := r.Body
	if body == nil {
		body = http.NoBody
	}
	// 在锁外读取上传流，避免大文件传输阻塞其他并发读写请求。
	limited := http.MaxBytesReader(w, body, a.blobUploadLimit())
	data, err := io.ReadAll(limited)
	if err != nil {
		a.deleteUploadSlot(token)
		a.scheduleLargeBlobMemoryRelease(int64(len(data)))
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			http.Error(w, errUploadTooLarge, http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, errUploadReadFailed, http.StatusBadRequest)
		return
	}
	if data == nil {
		data = []byte{}
	}

	if !a.completeUploadSlot(token, data) {
		a.scheduleLargeBlobMemoryRelease(int64(len(data)))
		http.NotFound(w, r)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// isBlobBridgeEnabled 返回是否已挂载 HTTP 二进制桥接处理器。
func (a *App) isBlobBridgeEnabled() bool {
	a.blobMu.Lock()
	defer a.blobMu.Unlock()
	return a.enableBlobBridge
}

// registerFileBlob 登记基于磁盘路径的大文件一次性下载令牌，不把文件内容预先读入 Go 堆内存。
func (a *App) registerFileBlob(filePath string, size int64) (string, error) {
	token, err := generateBlobToken()
	if err != nil {
		return "", err
	}

	now := a.blobNow()
	a.blobMu.Lock()
	freedLarge := a.sweepExpiredBlobsLocked(now)
	if a.pendingBlobs == nil {
		a.pendingBlobs = make(map[string]pendingBlob)
	}
	a.pendingBlobs[token] = pendingBlob{
		filePath:  filePath,
		size:      size,
		expiresAt: now.Add(blobTTL),
	}
	a.blobMu.Unlock()

	a.scheduleLargeBlobMemoryRelease(freedLarge)
	return token, nil
}

// popPendingBlob 原子取出并删除未过期的待流式下载文件描述符。
func (a *App) popPendingBlob(token string) (pendingBlob, bool) {
	now := a.blobNow()
	a.blobMu.Lock()
	freedLarge := a.sweepExpiredBlobsLocked(now)
	entry, ok := a.pendingBlobs[token]
	if ok {
		delete(a.pendingBlobs, token)
	}
	a.blobMu.Unlock()

	a.scheduleLargeBlobMemoryRelease(freedLarge)
	return entry, ok
}

// discardPendingBlobs 在批量读取中途失败时清理本批次已注册但不会返回给前端的一次性下载令牌。
func (a *App) discardPendingBlobs(payloads []FilePayload) {
	a.blobMu.Lock()
	defer a.blobMu.Unlock()
	for _, p := range payloads {
		if p.BlobToken != "" {
			delete(a.pendingBlobs, p.BlobToken)
		}
	}
}

// beginUploadSlot 校验预分配上传令牌未过期且未被使用，并标记为正在上传以防止并发覆盖。
func (a *App) beginUploadSlot(token string) int {
	now := a.blobNow()
	a.blobMu.Lock()
	freedLarge := a.sweepExpiredBlobsLocked(now)
	slot, ok := a.uploadedBlobs[token]
	status := http.StatusOK
	switch {
	case !ok:
		status = http.StatusNotFound
	case slot.uploading || slot.uploaded:
		status = http.StatusConflict
	default:
		slot.uploading = true
	}
	a.blobMu.Unlock()

	a.scheduleLargeBlobMemoryRelease(freedLarge)
	return status
}

// completeUploadSlot 在上传流读完后写入原始字节并刷新 2 分钟消费有效期。
func (a *App) completeUploadSlot(token string, data []byte) bool {
	now := a.blobNow()
	a.blobMu.Lock()
	defer a.blobMu.Unlock()

	slot, ok := a.uploadedBlobs[token]
	if !ok || !slot.uploading || !now.Before(slot.expiresAt) {
		delete(a.uploadedBlobs, token)
		return false
	}
	slot.data = data
	slot.uploading = false
	slot.uploaded = true
	slot.expiresAt = now.Add(blobTTL)
	return true
}

// deleteUploadSlot 在上传失败或超限时立即回收令牌槽位，并在释放大块缓存时通知归还内存。
func (a *App) deleteUploadSlot(token string) {
	a.blobMu.Lock()
	var freedSize int64
	if slot, ok := a.uploadedBlobs[token]; ok && slot != nil {
		freedSize = int64(len(slot.data))
		delete(a.uploadedBlobs, token)
	}
	a.blobMu.Unlock()

	a.scheduleLargeBlobMemoryRelease(freedSize)
}

// popUploadedBlob 校验上传令牌并原子取出已上传的原始字节供 SaveFile 写入磁盘。
func (a *App) popUploadedBlob(token string) ([]byte, error) {
	if !validBlobTokenPattern.MatchString(token) {
		return nil, errors.New(errInvalidBlobToken)
	}

	now := a.blobNow()
	a.blobMu.Lock()
	freedLarge := a.sweepExpiredBlobsLocked(now)
	slot, ok := a.uploadedBlobs[token]
	if !ok || !slot.uploaded || slot.uploading {
		if ok && !slot.uploading {
			delete(a.uploadedBlobs, token)
		}
		a.blobMu.Unlock()
		a.scheduleLargeBlobMemoryRelease(freedLarge)
		return nil, errors.New(errInvalidBlobToken)
	}
	data := slot.data
	delete(a.uploadedBlobs, token)
	a.blobMu.Unlock()

	a.scheduleLargeBlobMemoryRelease(freedLarge)
	if data == nil {
		data = []byte{}
	}
	return data, nil
}

// sweepExpiredBlobsLocked 在持有 blobMu 时清理所有已超时的待下载与待保存缓存条目，返回释放的上传字节总量。
func (a *App) sweepExpiredBlobsLocked(now time.Time) int64 {
	var freedUploadBytes int64
	for token, entry := range a.pendingBlobs {
		if !now.Before(entry.expiresAt) {
			delete(a.pendingBlobs, token)
		}
	}
	for token, slot := range a.uploadedBlobs {
		if !now.Before(slot.expiresAt) {
			if slot != nil {
				freedUploadBytes += int64(len(slot.data))
			}
			delete(a.uploadedBlobs, token)
		}
	}
	return freedUploadBytes
}

// scheduleLargeBlobMemoryRelease 在释放大块内存或完成大文件流式传输后防抖调用 GC 与 FreeOSMemory，把堆页及时还给系统。
func (a *App) scheduleLargeBlobMemoryRelease(byteLen int64) {
	if byteLen < largeBlobReleaseThreshold {
		return
	}
	delay := a.blobReleaseDelay
	if delay <= 0 {
		delay = defaultBlobReleaseDebounce
	}
	releaseFn := a.blobReleaseMemoryFn
	if releaseFn == nil {
		releaseFn = defaultReleaseOSMemory
	}
	timerFactory := a.newReleaseTimer
	if timerFactory == nil {
		timerFactory = func(d time.Duration, fn func()) releaseTimer {
			return time.AfterFunc(d, fn)
		}
	}

	a.blobMu.Lock()
	defer a.blobMu.Unlock()
	if a.blobReleaseTimer != nil {
		a.blobReleaseTimer.Stop()
	}
	a.blobReleaseTimer = timerFactory(delay, releaseFn)
}

func defaultReleaseOSMemory() {
	runtime.GC()
	debug.FreeOSMemory()
}

func (a *App) blobNow() time.Time {
	if a.blobNowFn != nil {
		return a.blobNowFn()
	}
	return time.Now()
}

func (a *App) blobUploadLimit() int64 {
	if a.maxBlobUploadBytes > 0 {
		return a.maxBlobUploadBytes
	}
	return maxFileBytes
}

// generateBlobToken 使用加密安全随机源生成 32 位小写十六进制令牌。
func generateBlobToken() (string, error) {
	buf := make([]byte, blobTokenByteLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}
