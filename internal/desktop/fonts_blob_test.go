// 本文件验证较大的缓存字体改经一次性二进制通道读取，小字体仍随返回值内联。
package desktop

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadCachedFontUsesBlobForLargeFiles(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, size int) (string, []byte) {
		t.Helper()
		data := append([]byte("wOF2"), makeBinaryPattern(size-4)...)
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
		return path, data
	}
	smallPath, _ := write("small.woff2", blobTransferThreshold)
	largePath, largeData := write("large.woff2", blobTransferThreshold+1)
	badPath := filepath.Join(dir, "bad.woff2")
	if err := os.WriteFile(badPath, makeBinaryPattern(blobTransferThreshold+1), 0o644); err != nil {
		t.Fatal(err)
	}

	app := NewApp(nil)
	handler := app.BlobHTTPHandler()

	small := &FontBinaryPayload{}
	if err := app.fillCachedFontContent(small, smallPath, maxManagedFontBytes); err != nil {
		t.Fatal(err)
	}
	if small.BlobToken != "" || small.Base64Data == "" || small.Format != fontFormatWOFF2 {
		t.Fatalf("小字体应内联返回：token=%q format=%q", small.BlobToken, small.Format)
	}

	large := &FontBinaryPayload{}
	if err := app.fillCachedFontContent(large, largePath, maxManagedFontBytes); err != nil {
		t.Fatal(err)
	}
	if large.Base64Data != "" || !validBlobTokenPattern.MatchString(large.BlobToken) || large.Format != fontFormatWOFF2 {
		t.Fatalf("大字体应只返回令牌：token=%q format=%q", large.BlobToken, large.Format)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, blobDownloadPrefix+large.BlobToken, nil))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), largeData) {
		t.Fatalf("经令牌读取的字体内容不一致：status=%d len=%d", rec.Code, rec.Body.Len())
	}

	if err := app.fillCachedFontContent(&FontBinaryPayload{}, badPath, maxManagedFontBytes); err == nil {
		t.Fatal("文件头无效的字体应被拒绝")
	}
}
