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

	// 4. 损坏的旧 preferences.json 先备份再回退为空对象正常合并；非法补丁必须被拒绝。
	corruptRaw := []byte("{corrupt")
	if err := os.WriteFile(filepath.Join(dataDir, preferencesFileName), corruptRaw, 0o644); err != nil {
		t.Fatal(err)
	}
	recovered, err := appA.PatchPreferences(`{"wrap":false}`)
	if err != nil || recovered != `{"wrap":false}` {
		t.Fatalf("corrupt preferences recovery failed: got=%q err=%v", recovered, err)
	}
	entries, err := os.ReadDir(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	foundBackup := false
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), preferencesCorruptPrefix) && strings.HasSuffix(e.Name(), ".json") {
			gotBackup, readErr := os.ReadFile(filepath.Join(dataDir, e.Name()))
			if readErr == nil && bytes.Equal(gotBackup, corruptRaw) {
				foundBackup = true
			}
		}
	}
	if !foundBackup {
		t.Fatalf("expected corrupt preferences.json to be backed up before PatchPreferences recovery")
	}
	for _, bad := range []string{"", "null", "[]", `"str"`, "{bad"} {
		if _, err := appA.PatchPreferences(bad); err == nil {
			t.Fatalf("expected invalid patch %q to fail", bad)
		}
	}
}

func TestLoadPreferencesStoreAndCorruptBackupGuards(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	fixedNow := time.Date(2026, 12, 30, 1, 2, 3, 0, time.UTC)
	prefPath := filepath.Join(dataDir, preferencesFileName)

	app := newTestStoreApp(t, dataDir)
	app.storeNowFn = func() time.Time { return fixedNow }

	// 1. 缺失文件返回 missing 与空 data。
	missingRes, err := app.LoadPreferencesStore()
	if err != nil || missingRes == nil || missingRes.Status != storeStatusMissing || missingRes.Data == nil || len(missingRes.Data) != 0 {
		t.Fatalf("missing LoadPreferencesStore = (%+v, %v)", missingRes, err)
	}

	// 2. 合法文件返回 ok 并完整保留字段。
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(prefPath, []byte(`{"theme":"ink","fontSize":18}`), 0o644); err != nil {
		t.Fatal(err)
	}
	okRes, err := app.LoadPreferencesStore()
	if err != nil || okRes == nil || okRes.Status != storeStatusOK || string(okRes.Data["theme"]) != `"ink"` {
		t.Fatalf("valid LoadPreferencesStore = (%+v, %v)", okRes, err)
	}

	// 3. 损坏文件先原样备份再重建 {}，同秒冲突追加序号。
	for i, badContent := range []string{"{truncated", "[]", "null", ""} {
		if err := os.WriteFile(prefPath, []byte(badContent), 0o644); err != nil {
			t.Fatal(err)
		}
		res, loadErr := app.LoadPreferencesStore()
		if loadErr != nil || res == nil || res.Status != storeStatusCorruptBackup {
			t.Fatalf("case #%d LoadPreferencesStore = (%+v, %v)", i, res, loadErr)
		}
		wantName := "preferences.corrupt-20261230-010203.json"
		if i > 0 {
			wantName = fmt.Sprintf("preferences.corrupt-20261230-010203-%d.json", i)
		}
		if filepath.Base(res.BackupPath) != wantName {
			t.Fatalf("case #%d backup name = %q, want %q", i, filepath.Base(res.BackupPath), wantName)
		}
		backedUp, readErr := os.ReadFile(res.BackupPath)
		if readErr != nil || string(backedUp) != badContent {
			t.Fatalf("case #%d backup content = %q (err=%v), want %q", i, backedUp, readErr, badContent)
		}
		rebuilt, readErr := os.ReadFile(prefPath)
		if readErr != nil || string(rebuilt) != "{}" {
			t.Fatalf("case #%d rebuilt preferences.json = %q (err=%v), want {}", i, rebuilt, readErr)
		}
	}

	// 4. 备份失败时 LoadPreferencesStore 与 PatchPreferences 均拒绝覆盖原损坏文件。
	corruptData := []byte(`{"theme":BROKEN`)
	if err := os.WriteFile(prefPath, corruptData, 0o644); err != nil {
		t.Fatal(err)
	}
	app.createBackupFileFn = func(string, []byte, time.Time) (string, error) {
		return "", errors.New("disk full")
	}
	if res, loadErr := app.LoadPreferencesStore(); loadErr == nil || res != nil {
		t.Fatalf("expected LoadPreferencesStore error on backup failure, got (%+v, %v)", res, loadErr)
	}
	if _, patchErr := app.PatchPreferences(`{"wrap":true}`); patchErr == nil {
		t.Fatalf("expected PatchPreferences error on backup failure")
	}
	if got, _ := os.ReadFile(prefPath); !bytes.Equal(got, corruptData) {
		t.Fatalf("corrupt preferences.json must remain untouched when backup fails: %q", got)
	}

	// 5. I/O 读取错误（目录占位）时 LoadPreferencesStore 与 PatchPreferences 均返回错误且不破坏目录。
	ioDir := filepath.Join(t.TempDir(), "Foolscap")
	prefDir := filepath.Join(ioDir, preferencesFileName)
	if err := os.MkdirAll(prefDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ioApp := newTestStoreApp(t, ioDir)
	if res, loadErr := ioApp.LoadPreferencesStore(); loadErr == nil || res != nil {
		t.Fatalf("expected I/O error on LoadPreferencesStore, got (%+v, %v)", res, loadErr)
	}
	if _, patchErr := ioApp.PatchPreferences(`{"wrap":true}`); patchErr == nil {
		t.Fatalf("expected I/O error on PatchPreferences")
	}
	if info, statErr := os.Stat(prefDir); statErr != nil || !info.IsDir() {
		t.Fatalf("preferences target should stay untouched on I/O error")
	}
}

func TestPatchPreferencesAtomicRecentFilesAndKeybindings(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	appA := newTestStoreApp(t, dataDir)
	appB := newTestStoreApp(t, dataDir)
	appB.storeLockMutexName = appA.storeLockMutexName

	// 1. 两窗口分别打开不同文件：均保留且最近的在前，虚拟字段不得落盘。
	if _, err := appA.PatchPreferences(`{"__recentAdd":"D:\\work\\a.md"}`); err != nil {
		t.Fatalf("window A __recentAdd failed: %v", err)
	}
	mergedStr, err := appB.PatchPreferences(`{"__recentAdd":"D:\\work\\b.md"}`)
	if err != nil {
		t.Fatalf("window B __recentAdd failed: %v", err)
	}
	for _, forbidden := range []string{prefPatchRecentAdd, prefPatchRecentRem, prefPatchKeybindings} {
		if strings.Contains(mergedStr, forbidden) {
			t.Fatalf("virtual patch field %q leaked into merged prefs: %s", forbidden, mergedStr)
		}
	}
	var state struct {
		RecentFiles []string          `json:"recentFiles"`
		Keybindings map[string]string `json:"keybindings"`
	}
	if err := json.Unmarshal([]byte(mergedStr), &state); err != nil {
		t.Fatal(err)
	}
	if len(state.RecentFiles) != 2 || state.RecentFiles[0] != `D:\work\b.md` || state.RecentFiles[1] != `D:\work\a.md` {
		t.Fatalf("unexpected recentFiles after two windows add: %+v", state.RecentFiles)
	}

	// 2. Windows 盘符与 UNC 路径大小写及斜杠不敏感去重，且限制最多 10 条。
	if _, err := appA.PatchPreferences(`{"__recentAdd":"d:/work/A.md"}`); err != nil {
		t.Fatal(err)
	}
	if _, err := appB.PatchPreferences(`{"__recentAdd":"\\\\FileServer\\Docs\\Spec.md"}`); err != nil {
		t.Fatal(err)
	}
	mergedUNC, err := appA.PatchPreferences(`{"__recentAdd":"//fileserver/docs/spec.md"}`)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(mergedUNC), &state); err != nil {
		t.Fatal(err)
	}
	if len(state.RecentFiles) != 3 || state.RecentFiles[0] != "//fileserver/docs/spec.md" || state.RecentFiles[1] != "d:/work/A.md" {
		t.Fatalf("unexpected deduped recentFiles: %+v", state.RecentFiles)
	}

	for i := 0; i < 12; i++ {
		if _, err := appA.PatchPreferences(fmt.Sprintf(`{"__recentAdd":"D:\\batch\\f%02d.md"}`, i)); err != nil {
			t.Fatal(err)
		}
	}
	afterCap, err := appA.PatchPreferences(`{}`)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(afterCap), &state); err != nil {
		t.Fatal(err)
	}
	if len(state.RecentFiles) != maxRecentFiles || state.RecentFiles[0] != `D:\batch\f11.md` {
		t.Fatalf("expected recentFiles capped at %d, got len=%d %+v", maxRecentFiles, len(state.RecentFiles), state.RecentFiles)
	}

	// 3. __recentRemove 与清空后新增（不复活旧记录）。
	removedStr, err := appB.PatchPreferences(`{"__recentRemove":"d:/batch/F11.MD"}`)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(removedStr), &state); err != nil {
		t.Fatal(err)
	}
	if len(state.RecentFiles) != maxRecentFiles-1 || state.RecentFiles[0] != `D:\batch\f10.md` {
		t.Fatalf("unexpected recentFiles after __recentRemove: %+v", state.RecentFiles)
	}

	if _, err := appA.PatchPreferences(`{"recentFiles":[]}`); err != nil {
		t.Fatal(err)
	}
	afterClearAdd, err := appB.PatchPreferences(`{"__recentAdd":"D:\\fresh.md"}`)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(afterClearAdd), &state); err != nil {
		t.Fatal(err)
	}
	if len(state.RecentFiles) != 1 || state.RecentFiles[0] != `D:\fresh.md` {
		t.Fatalf("cleared recentFiles should not resurrect old items, got %+v", state.RecentFiles)
	}

	// 4. 逐命令合并快捷键（两窗口互不覆盖、支持清空 "" 与恢复默认 null）。
	if _, err := appA.PatchPreferences(`{"__keybindingsPatch":{"save":"Ctrl+Shift+S","open":""}}`); err != nil {
		t.Fatal(err)
	}
	if _, err := appB.PatchPreferences(`{"__keybindingsPatch":{"reading":"Ctrl+Alt+R"}}`); err != nil {
		t.Fatal(err)
	}
	kbRes, err := appA.PatchPreferences(`{"__keybindingsPatch":{"save":null}}`)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(kbRes), &state); err != nil {
		t.Fatal(err)
	}
	if _, hasSave := state.Keybindings["save"]; hasSave {
		t.Fatalf("expected save keybinding deleted by null patch, got %+v", state.Keybindings)
	}
	if val, ok := state.Keybindings["open"]; !ok || val != "" {
		t.Fatalf("expected open keybinding preserved as empty string, got %+v", state.Keybindings)
	}
	if state.Keybindings["reading"] != "Ctrl+Alt+R" {
		t.Fatalf("expected window B reading keybinding preserved, got %+v", state.Keybindings)
	}

	// 5. 磁盘文件绝不包含虚拟补丁字段；非法类型的虚拟补丁字段必须报错。
	onDisk, err := os.ReadFile(filepath.Join(dataDir, preferencesFileName))
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{prefPatchRecentAdd, prefPatchRecentRem, prefPatchKeybindings} {
		if bytes.Contains(onDisk, []byte(forbidden)) {
			t.Fatalf("virtual patch field %q persisted on disk: %s", forbidden, onDisk)
		}
	}
	for _, bad := range []string{
		`{"__recentAdd":123}`,
		`{"__recentRemove":[]}`,
		`{"__keybindingsPatch":[]}`,
		`{"__keybindingsPatch":{"save":123}}`,
	} {
		if _, err := appA.PatchPreferences(bad); err == nil {
			t.Fatalf("expected invalid atomic preference patch %q to fail", bad)
		}
	}
}

func TestLoadDraftsStoreMissingValidCorruptAndGuards(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	fixedNow := time.Date(2026, 12, 30, 2, 3, 4, 0, time.UTC)

	app := newTestStoreApp(t, dataDir)
	app.storeNowFn = func() time.Time { return fixedNow }

	// 1. 键名白名单校验：仅允许 drafts 或 drafts_*。
	for _, badKey := range []string{"", "preferences", "annotations", "../drafts", "drafts.json", "other_1"} {
		if res, err := app.LoadDraftsStore(badKey); err == nil || res != nil {
			t.Fatalf("expected invalid drafts key %q to fail, got (%+v, %v)", badKey, res, err)
		}
	}

	// 2. 缺失返回 missing。
	missingRes, err := app.LoadDraftsStore("drafts")
	if err != nil || missingRes == nil || missingRes.Status != storeStatusMissing || missingRes.Raw != "" {
		t.Fatalf("missing LoadDraftsStore = (%+v, %v)", missingRes, err)
	}

	// 3. 合法草稿返回 ok 与原始 JSON。
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	validRaw := `{"docs":[{"name":"未命名","content":"草稿正文"}],"active":0}`
	draftPath := filepath.Join(dataDir, "drafts.json")
	if err := os.WriteFile(draftPath, []byte(validRaw), 0o644); err != nil {
		t.Fatal(err)
	}
	okRes, err := app.LoadDraftsStore("drafts")
	if err != nil || okRes == nil || okRes.Status != storeStatusOK || okRes.Raw != validRaw {
		t.Fatalf("valid LoadDraftsStore = (%+v, %v)", okRes, err)
	}

	// 4. 损坏草稿（主草稿与次窗口草稿）先备份为 <key>.corrupt-<ts>.json 再返回 corrupt_backed_up。
	secKey := "drafts_win2"
	secPath := filepath.Join(dataDir, secKey+".json")
	corruptDraft := `{"docs":[BROKEN`
	if err := os.WriteFile(secPath, []byte(corruptDraft), 0o644); err != nil {
		t.Fatal(err)
	}
	corruptRes, err := app.LoadDraftsStore(secKey)
	if err != nil || corruptRes == nil || corruptRes.Status != storeStatusCorruptBackup || corruptRes.Raw != "" {
		t.Fatalf("corrupt LoadDraftsStore = (%+v, %v)", corruptRes, err)
	}
	if filepath.Base(corruptRes.BackupPath) != "drafts_win2.corrupt-20261230-020304.json" {
		t.Fatalf("unexpected draft backup filename: %q", corruptRes.BackupPath)
	}
	backedUp, err := os.ReadFile(corruptRes.BackupPath)
	if err != nil || string(backedUp) != corruptDraft {
		t.Fatalf("backup draft content mismatch: got=%q err=%v", backedUp, err)
	}

	// 非数组 docs 同样识别为损坏并备份。
	if err := os.WriteFile(draftPath, []byte(`{"docs":"not-an-array"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	badDocsRes, err := app.LoadDraftsStore("drafts")
	if err != nil || badDocsRes == nil || badDocsRes.Status != storeStatusCorruptBackup {
		t.Fatalf("expected non-array docs to be treated as corrupt, got (%+v, %v)", badDocsRes, err)
	}

	// 5. 备份失败与读取 I/O 失败均返回真实错误且不触碰原文件。
	origCorrupt := []byte(`{corrupt-unsaved-work`)
	if err := os.WriteFile(draftPath, origCorrupt, 0o644); err != nil {
		t.Fatal(err)
	}
	app.createBackupFileFn = func(string, []byte, time.Time) (string, error) {
		return "", errors.New("disk full")
	}
	if res, err := app.LoadDraftsStore("drafts"); err == nil || res != nil {
		t.Fatalf("expected error on draft backup failure, got (%+v, %v)", res, err)
	}
	if got, _ := os.ReadFile(draftPath); !bytes.Equal(got, origCorrupt) {
		t.Fatalf("corrupt drafts.json must remain untouched on backup failure: %q", got)
	}

	ioDir := filepath.Join(t.TempDir(), "Foolscap")
	draftDir := filepath.Join(ioDir, "drafts.json")
	if err := os.MkdirAll(draftDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ioApp := newTestStoreApp(t, ioDir)
	if res, err := ioApp.LoadDraftsStore("drafts"); err == nil || res != nil {
		t.Fatalf("expected I/O read error on LoadDraftsStore, got (%+v, %v)", res, err)
	}
	if info, statErr := os.Stat(draftDir); statErr != nil || !info.IsDir() {
		t.Fatalf("drafts target must remain untouched on I/O read error")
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

func TestPatchAnnotationsStoreItemPatchesSameFileMerge(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	annPath := filepath.Join(dataDir, annotationsFileName)
	appA := newTestStoreApp(t, dataDir)
	appB := newTestStoreApp(t, dataDir)
	appB.storeLockMutexName = appA.storeLockMutexName

	// 1. 空 itemPatches 必须无操作，不创建缺失文件。
	if err := appA.PatchAnnotationsStore(`{"itemPatches":{"d:\\a.md":{"upserts":[],"deletedIds":[]}}}`); err != nil {
		t.Fatalf("empty itemPatches failed: %v", err)
	}
	if _, err := os.Stat(annPath); !os.IsNotExist(err) {
		t.Fatalf("empty itemPatches should not create annotations.json, stat err=%v", err)
	}

	// 2. 复现 #18 情况一：窗口 A 添加 1 条，窗口 B 对同一文件添加 2 条，窗口 A 再添加 1 条，磁盘必须完整保留 4 条并按 from 排序。
	if err := appA.PatchAnnotationsStore(`{"itemPatches":{"d:\\a.md":{"upserts":[{"id":"a1","from":20,"to":25,"quote":"甲"}]}}}`); err != nil {
		t.Fatal(err)
	}
	if err := appB.PatchAnnotationsStore(`{"itemPatches":{"d:\\a.md":{"upserts":[{"id":"b1","from":5,"to":9,"quote":"乙"},{"id":"b2","from":30,"to":35,"quote":"丙"}]}}}`); err != nil {
		t.Fatal(err)
	}
	if err := appA.PatchAnnotationsStore(`{"itemPatches":{"d:\\a.md":{"upserts":[{"id":"a2","from":10,"to":14,"quote":"丁"}]}}}`); err != nil {
		t.Fatal(err)
	}

	loaded, err := appA.LoadAnnotationsStore()
	if err != nil || len(loaded.Files[`d:\a.md`]) != 4 {
		t.Fatalf("expected 4 merged annotations on same file, got %+v err=%v", loaded, err)
	}
	wantOrder := []string{"b1", "a2", "a1", "b2"}
	for i, wantID := range wantOrder {
		meta := parseAnnotationSortMeta(loaded.Files[`d:\a.md`][i])
		if meta.ID != wantID {
			t.Fatalf("sorted index %d id = %q, want %q (all=%+v)", i, meta.ID, wantID, loaded.Files[`d:\a.md`])
		}
	}

	// 3. 修改既有条目（按 id 原地更新）并同时删除其他 id，保留未涉及条目。
	if err := appB.PatchAnnotationsStore(`{"itemPatches":{"d:\\a.md":{"upserts":[{"id":"a1","from":20,"to":25,"quote":"甲","note":"已修改"}],"deletedIds":["b1","b2"]}}}`); err != nil {
		t.Fatal(err)
	}
	loaded, err = appA.LoadAnnotationsStore()
	if err != nil || len(loaded.Files[`d:\a.md`]) != 2 {
		t.Fatalf("expected 2 remaining annotations after upsert+delete, got %+v err=%v", loaded, err)
	}
	if !strings.Contains(string(loaded.Files[`d:\a.md`][1]), `"note":"已修改"`) {
		t.Fatalf("expected updated note on a1, got %s", loaded.Files[`d:\a.md`][1])
	}

	// 4. 并发向同一文件写入 10 条不同 id 的标注，全部保留。
	var wg sync.WaitGroup
	errCh := make(chan error, 10)
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			w := newTestStoreApp(t, dataDir)
			w.storeLockMutexName = appA.storeLockMutexName
			patch := fmt.Sprintf(`{"itemPatches":{"d:\\a.md":{"upserts":[{"id":"c%d","from":%d,"to":%d,"quote":"并发%d"}]}}}`, idx, 100+idx, 102+idx, idx)
			errCh <- w.PatchAnnotationsStore(patch)
		}(i)
	}
	wg.Wait()
	close(errCh)
	for patchErr := range errCh {
		if patchErr != nil {
			t.Fatalf("concurrent itemPatches failed: %v", patchErr)
		}
	}
	loaded, err = appA.LoadAnnotationsStore()
	if err != nil || len(loaded.Files[`d:\a.md`]) != 12 {
		t.Fatalf("expected 12 merged annotations after concurrent upserts, got %d (err=%v)", len(loaded.Files[`d:\a.md`]), err)
	}

	// 5. 删除同一文件的全部 id 后自动清理该路径键。
	allIDs := make([]string, 0, len(loaded.Files[`d:\a.md`]))
	for _, rawItem := range loaded.Files[`d:\a.md`] {
		allIDs = append(allIDs, parseAnnotationSortMeta(rawItem).ID)
	}
	delPayload, _ := json.Marshal(map[string]any{
		"itemPatches": map[string]any{
			`d:\a.md`: map[string]any{"deletedIds": allIDs},
		},
	})
	if err := appA.PatchAnnotationsStore(string(delPayload)); err != nil {
		t.Fatal(err)
	}
	loaded, err = appA.LoadAnnotationsStore()
	if err != nil || len(loaded.Files) != 0 {
		t.Fatalf("expected file key deleted when all items removed, got %+v err=%v", loaded, err)
	}

	// 6. 非法 upsert 条目必须被拒绝；损坏磁盘文件仍拒绝覆盖。
	if err := appA.PatchAnnotationsStore(`{"itemPatches":{"d:\\a.md":{"upserts":["not-an-object"]}}}`); err == nil {
		t.Fatalf("expected non-object upsert item to fail")
	}
	if err := os.WriteFile(annPath, []byte(`{corrupt`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := appA.PatchAnnotationsStore(`{"itemPatches":{"d:\\a.md":{"upserts":[{"id":"z1","from":0,"to":1}]}}}`); err == nil {
		t.Fatalf("expected itemPatches to refuse overwriting corrupt annotations.json")
	}
}
