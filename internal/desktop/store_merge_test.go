// 本文件测试跨进程互斥锁保护下的偏好设置增量合并、红笔标注安全读取、损坏原件备份与拒绝覆盖损坏文件的保护逻辑。
package desktop

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func newTestStoreApp(t *testing.T, dataDir string) *App {
	t.Helper()
	app := NewApp(nil)
	app.dataDir = dataDir
	app.storeLockMutexName = fmt.Sprintf("foolscap-store-test-%d-%s", os.Getpid(), strings.ReplaceAll(t.Name(), "/", "_"))
	return app
}

func TestPatchPreferencesMergesTopLevelKeysAtomically(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	appA := newTestStoreApp(t, dataDir)
	appB := newTestStoreApp(t, dataDir)

	// 1. 缺失 preferences.json 时自动创建并写入补丁。
	merged1, err := appA.PatchPreferences(`{"theme":"sepia","fontSize":16}`)
	if err != nil {
		t.Fatalf("initial PatchPreferences failed: %v", err)
	}
	var obj1 map[string]any
	if err := json.Unmarshal([]byte(merged1), &obj1); err != nil {
		t.Fatal(err)
	}
	if obj1["theme"] != "sepia" || obj1["fontSize"] != float64(16) {
		t.Fatalf("unexpected initial merged prefs: %+v", obj1)
	}

	// 2. 窗口 B 仅改 tabMode，不得覆盖窗口 A 的 theme 与 fontSize。
	merged2, err := appB.PatchPreferences(`{"tabMode":"single","recentFiles":["D:\\a.md"]}`)
	if err != nil {
		t.Fatalf("second PatchPreferences failed: %v", err)
	}
	var obj2 map[string]any
	if err := json.Unmarshal([]byte(merged2), &obj2); err != nil {
		t.Fatal(err)
	}
	if obj2["theme"] != "sepia" || obj2["fontSize"] != float64(16) || obj2["tabMode"] != "single" {
		t.Fatalf("PatchPreferences clobbered existing keys: %+v", obj2)
	}

	// 3. 并发写入互不重叠的偏好键，必须 100% 全部保留无丢失。
	const workers = 12
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			w := newTestStoreApp(t, dataDir)
			w.storeLockMutexName = appA.storeLockMutexName
			patch := fmt.Sprintf(`{"k_%d":%d}`, idx, idx*10)
			if _, patchErr := w.PatchPreferences(patch); patchErr != nil {
				errCh <- patchErr
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for patchErr := range errCh {
		t.Fatalf("concurrent PatchPreferences failed: %v", patchErr)
	}

	raw, err := os.ReadFile(filepath.Join(dataDir, preferencesFileName))
	if err != nil {
		t.Fatal(err)
	}
	var final map[string]any
	if err := json.Unmarshal(raw, &final); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < workers; i++ {
		key := fmt.Sprintf("k_%d", i)
		if final[key] != float64(i*10) {
			t.Fatalf("lost concurrent preference key %s in %+v", key, final)
		}
	}

	// 4. 损坏的旧 preferences.json 回退为空对象后正常合并；非法补丁必须被拒绝。
	if err := os.WriteFile(filepath.Join(dataDir, preferencesFileName), []byte("{corrupt"), 0o644); err != nil {
		t.Fatal(err)
	}
	recovered, err := appA.PatchPreferences(`{"wrap":false}`)
	if err != nil || recovered != `{"wrap":false}` {
		t.Fatalf("corrupt preferences recovery failed: got=%q err=%v", recovered, err)
	}
	for _, bad := range []string{"", "null", "[]", `"str"`, "{bad"} {
		if _, err := appA.PatchPreferences(bad); err == nil {
			t.Fatalf("expected invalid patch %q to fail", bad)
		}
	}
}

func TestLoadAnnotationsStoreMissingValidAndCorruptBackup(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	fixedNow := time.Date(2026, 12, 30, 0, 45, 12, 0, time.UTC)

	app := newTestStoreApp(t, dataDir)
	app.storeNowFn = func() time.Time { return fixedNow }

	// 1. 文件不存在返回 missing 与空 files，无报错。
	missingRes, err := app.LoadAnnotationsStore()
	if err != nil || missingRes == nil || missingRes.Status != annotationsStatusMissing || missingRes.Files == nil || len(missingRes.Files) != 0 {
		t.Fatalf("missing LoadAnnotationsStore = (%+v, %v), want status=missing empty files", missingRes, err)
	}

	// 2. 合法 annotations.json 返回 ok 并无损保留全部标注字段（含 v2 kind/replacement/note）。
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	annPath := filepath.Join(dataDir, annotationsFileName)
	validJSON := `{"version":1,"files":{"d:\\doc.md":[{"id":"m1","kind":"replace","from":0,"to":4,"quote":"错别字","replacement":"正确字","note":"校对","createdAt":1700000000123}]}}`
	if err := os.WriteFile(annPath, []byte(validJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	okRes, err := app.LoadAnnotationsStore()
	if err != nil || okRes == nil || okRes.Status != annotationsStatusOK || len(okRes.Files[`d:\doc.md`]) != 1 {
		t.Fatalf("valid LoadAnnotationsStore = (%+v, %v)", okRes, err)
	}
	if !strings.Contains(string(okRes.Files[`d:\doc.md`][0]), `"replacement":"正确字"`) {
		t.Fatalf("expected v2 fields preserved verbatim, got %s", okRes.Files[`d:\doc.md`][0])
	}

	// 3. 损坏 JSON 或非法结构：先原样备份到 annotations.corrupt-<ts>.json（同秒冲突追加 -1），再重建干净文件供后续写入。
	corruptCases := []string{
		`{not valid json`,
		`[]`,
		`{}`,
		`{"version":1,"files":null}`,
		`{"version":1,"files":{"d:\\a.md":"not-an-array"}}`,
	}
	for i, badContent := range corruptCases {
		if err := os.WriteFile(annPath, []byte(badContent), 0o644); err != nil {
			t.Fatal(err)
		}
		res, loadErr := app.LoadAnnotationsStore()
		if loadErr != nil || res == nil || res.Status != annotationsStatusCorruptBackup {
			t.Fatalf("case #%d LoadAnnotationsStore = (%+v, %v), want corrupt_backed_up", i, res, loadErr)
		}
		wantName := "annotations.corrupt-20261230-004512.json"
		if i > 0 {
			wantName = fmt.Sprintf("annotations.corrupt-20261230-004512-%d.json", i)
		}
		if filepath.Base(res.BackupPath) != wantName {
			t.Fatalf("case #%d backup filename = %q, want %q", i, filepath.Base(res.BackupPath), wantName)
		}
		backedUp, readErr := os.ReadFile(res.BackupPath)
		if readErr != nil || string(backedUp) != badContent {
			t.Fatalf("case #%d backup content = %q (err=%v), want %q", i, backedUp, readErr, badContent)
		}
		// 重建后的 annotations.json 必须可直接接受增量 PatchAnnotationsStore。
		if err := app.PatchAnnotationsStore(`{"updates":{"d:\\after.md":[{"id":"ok1","from":0,"to":2}]}}`); err != nil {
			t.Fatalf("case #%d PatchAnnotationsStore after backup failed: %v", i, err)
		}
	}
}

func TestLoadAnnotationsStoreIOAndBackupErrorsPreserveOriginal(t *testing.T) {
	t.Run("io_read_error_returns_error_without_touching_target", func(t *testing.T) {
		dataDir := filepath.Join(t.TempDir(), "Foolscap")
		annDir := filepath.Join(dataDir, annotationsFileName)
		if err := os.MkdirAll(annDir, 0o755); err != nil {
			t.Fatal(err)
		}
		app := newTestStoreApp(t, dataDir)
		if res, err := app.LoadAnnotationsStore(); err == nil || res != nil {
			t.Fatalf("expected read I/O error when annotations.json is a dir, got res=%+v err=%v", res, err)
		}
		info, statErr := os.Stat(annDir)
		if statErr != nil || !info.IsDir() {
			t.Fatalf("expected annotations target to remain untouched on I/O error")
		}
	})

	t.Run("backup_failure_returns_error_and_leaves_corrupt_file_untouched", func(t *testing.T) {
		dataDir := filepath.Join(t.TempDir(), "Foolscap")
		if err := os.MkdirAll(dataDir, 0o755); err != nil {
			t.Fatal(err)
		}
		annPath := filepath.Join(dataDir, annotationsFileName)
		origCorrupt := []byte(`{"version":1,"files":BROKEN`)
		if err := os.WriteFile(annPath, origCorrupt, 0o644); err != nil {
			t.Fatal(err)
		}

		app := newTestStoreApp(t, dataDir)
		app.createBackupFileFn = func(string, []byte, time.Time) (string, error) {
			return "", errors.New("disk full")
		}

		if res, err := app.LoadAnnotationsStore(); err == nil || res != nil {
			t.Fatalf("expected error when backup fails, got res=%+v err=%v", res, err)
		}
		got, err := os.ReadFile(annPath)
		if err != nil || !bytes.Equal(got, origCorrupt) {
			t.Fatalf("corrupt annotations.json must remain byte-for-byte untouched when backup fails: got=%q", got)
		}
	})
}

func TestPatchAnnotationsStoreAtomicMergeAndCorruptGuard(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	annPath := filepath.Join(dataDir, annotationsFileName)
	appA := newTestStoreApp(t, dataDir)
	appB := newTestStoreApp(t, dataDir)
	appB.storeLockMutexName = appA.storeLockMutexName

	// 1. 空 updates 与空 deletes 必须完全无操作（不创建缺失文件）。
	if err := appA.PatchAnnotationsStore(`{"updates":{},"deletes":[]}`); err != nil {
		t.Fatalf("empty PatchAnnotationsStore failed: %v", err)
	}
	if _, err := os.Stat(annPath); !os.IsNotExist(err) {
		t.Fatalf("empty PatchAnnotationsStore should not create annotations.json, stat err=%v", err)
	}

	// 2. 两个窗口并发修改不同文件的标注，必须合并保留双方改动。
	var wg sync.WaitGroup
	errCh := make(chan error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		errCh <- appA.PatchAnnotationsStore(`{"updates":{"d:\\a.md":[{"id":"a1","from":1,"to":5}]}}`)
	}()
	go func() {
		defer wg.Done()
		errCh <- appB.PatchAnnotationsStore(`{"updates":{"d:\\b.md":[{"id":"b1","from":2,"to":6}]}}`)
	}()
	wg.Wait()
	close(errCh)
	for err := range errCh {
		if err != nil {
			t.Fatalf("concurrent PatchAnnotationsStore failed: %v", err)
		}
	}

	loaded, err := appA.LoadAnnotationsStore()
	if err != nil || loaded.Status != annotationsStatusOK || len(loaded.Files) != 2 {
		t.Fatalf("expected both concurrent file entries preserved, got %+v err=%v", loaded, err)
	}

	// 3. 删除 b.md 并新增 c.md，同时保持未触碰的 a.md 原样存在；空数组更新自动移除该键。
	if err := appA.PatchAnnotationsStore(`{"updates":{"d:\\c.md":[{"id":"c1","from":0,"to":3}]},"deletes":["d:\\b.md"]}`); err != nil {
		t.Fatalf("patch update+delete failed: %v", err)
	}
	loaded, err = appA.LoadAnnotationsStore()
	if err != nil || len(loaded.Files) != 2 || len(loaded.Files[`d:\a.md`]) != 1 || len(loaded.Files[`d:\c.md`]) != 1 {
		t.Fatalf("unexpected files after update+delete: %+v err=%v", loaded, err)
	}
	if err := appA.PatchAnnotationsStore(`{"updates":{"d:\\c.md":[]}}`); err != nil {
		t.Fatalf("empty array update failed: %v", err)
	}
	loaded, err = appA.LoadAnnotationsStore()
	if err != nil || len(loaded.Files) != 1 || len(loaded.Files[`d:\a.md`]) != 1 {
		t.Fatalf("expected empty array update to delete key c.md, got %+v err=%v", loaded, err)
	}

	// 4. 若磁盘 annotations.json 未经备份即损坏，PatchAnnotationsStore 必须拒绝覆盖并保留原损坏字节。
	corruptBytes := []byte(`{unbacked-up-corrupt-data`)
	if err := os.WriteFile(annPath, corruptBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := appA.PatchAnnotationsStore(`{"updates":{"d:\\x.md":[{"id":"x1","from":0,"to":1}]}}`); err == nil {
		t.Fatalf("expected PatchAnnotationsStore to refuse overwriting corrupt annotations.json")
	}
	after, err := os.ReadFile(annPath)
	if err != nil || !bytes.Equal(after, corruptBytes) {
		t.Fatalf("corrupt annotations.json must stay untouched when PatchAnnotationsStore refuses: got=%q", after)
	}
}
