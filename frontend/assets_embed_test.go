//go:build desktop || dev || production

// 本文件验证桌面构建模式下 Wails AssetServer 可正确从嵌入的 dist 目录定位并提供 index.html。
package frontend

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wailsapp/wails/v2/pkg/assetserver"
	assetopts "github.com/wailsapp/wails/v2/pkg/options/assetserver"
)

func TestEmbeddedAssetsServedByWailsAssetHandler(t *testing.T) {
	handler, err := assetserver.NewAssetHandler(assetopts.Options{
		Assets: Assets,
	}, nil)
	if err != nil {
		t.Fatalf("NewAssetHandler failed: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET / status = %d, want 200", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "<title>稿纸</title>") {
		t.Fatalf("GET / did not serve built index.html")
	}
}
