// 本文件测试多窗口启动参数解析、标签页模式读取、拖出草稿交接、遗留草稿回收、独立新窗口拉起与前台激活触发逻辑。
package desktop

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseLaunchOptions(t *testing.T) {
	dir := t.TempDir()
	validToken := "0123456789abcdef0123456789abcdef"

	opts := ParseLaunchOptions([]string{
		"--new-window",
		"--handoff=" + validToken,
		"--win-x=-320",
		"--win-y=140",
		"--unknown-flag",
		"note.md",
	}, dir)

	if !opts.NewWindow || opts.HandoffToken != validToken {
		t.Fatalf("unexpected launch flags: %+v", opts)
	}
	if !opts.HasWinPos || opts.WinX != -320 || opts.WinY != 140 {
		t.Fatalf("unexpected window pos: %+v", opts)
	}
	wantPath := filepath.Join(dir, "note.md")
	if len(opts.Paths) != 1 || opts.Paths[0] != wantPath {
		t.Fatalf("unexpected resolved paths: %+v, want [%s]", opts.Paths, wantPath)
	}

	// 非法 handoff token（路径穿越、长度错误、大写字符）必须被忽略；仅传 win-x 不传 win-y 时 HasWinPos 为 false。
	badOpts := ParseLaunchOptions([]string{
		"--handoff=../../evil",
		"--handoff=ABCDEF0123456789ABCDEF0123456789",
		"--win-x=100",
	}, dir)
	if badOpts.HandoffToken != "" || badOpts.NewWindow || badOpts.HasWinPos {
		t.Fatalf("expected invalid flags to be ignored, got %+v", badOpts)
	}
}

func TestReadSavedTabMode(t *testing.T) {
	dir := t.TempDir()
	if got := ReadSavedTabMode(dir); got != tabModeMulti {
		t.Fatalf("missing preferences should default to multi, got %q", got)
	}

	prefPath := filepath.Join(dir, preferencesFileName)
	if err := os.WriteFile(prefPath, []byte(`{"tabMode":"single"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := ReadSavedTabMode(dir); got != tabModeSingle {
		t.Fatalf("expected single, got %q", got)
	}

	if err := os.WriteFile(prefPath, []byte(`{invalid json`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := ReadSavedTabMode(dir); got != tabModeMulti {
		t.Fatalf("corrupt preferences should fall back to multi, got %q", got)
	}
}

func TestSpawnWindowWithDraftAndSessionHandoffRoundTrip(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	parent := NewApp(nil)
	parent.dataDir = dataDir
	parent.selfExecutableFn = func() (string, error) { return `D:\Foolscap\foolscap.exe`, nil }

	var spawnedExe string
	var spawnedArgs []string
	parent.spawnProcessFn = func(exePath string, args []string) error {
		spawnedExe = exePath
		spawnedArgs = append([]string(nil), args...)
		return nil
	}

	// 空草稿必须拒绝。
	if err := parent.SpawnWindowWithDraft(SpawnDraftWindowRequest{DraftJSON: "   "}); err == nil {
		t.Fatal("expected empty DraftJSON to fail")
	}

	draftPayload := `{"name":"草稿.md","text":"hello world","reading":true}`
	if err := parent.SpawnWindowWithDraft(SpawnDraftWindowRequest{
		DraftJSON: draftPayload,
		ScreenX:   420,
		ScreenY:   180,
		HasPos:    true,
	}); err != nil {
		t.Fatalf("SpawnWindowWithDraft failed: %v", err)
	}

	if spawnedExe != `D:\Foolscap\foolscap.exe` {
		t.Fatalf("unexpected spawned exe: %q", spawnedExe)
	}
	childOpts := ParseLaunchOptions(spawnedArgs, "")
	if !childOpts.NewWindow || !validHandoffTokenPattern.MatchString(childOpts.HandoffToken) {
		t.Fatalf("unexpected spawned handoff args: %v", spawnedArgs)
	}
	if !childOpts.HasWinPos || childOpts.WinX != 420 || childOpts.WinY != 180 {
		t.Fatalf("unexpected spawned window pos: %+v", childOpts)
	}

	handoffFile := filepath.Join(dataDir, handoffsDirName, childOpts.HandoffToken+".json")
	if _, err := os.Stat(handoffFile); err != nil {
		t.Fatalf("expected handoff file %s to exist: %v", handoffFile, err)
	}

	// 模拟子进程启动后调用 GetWindowSession 消费并删除交接文件。
	child := NewAppWithLaunch(childOpts, true, true)
	child.dataDir = dataDir

	sess := child.GetWindowSession()
	if !sess.IsSecondary || sess.SessionID == "" || sess.HandoffDraft != draftPayload {
		t.Fatalf("unexpected child WindowSessionInfo: %+v", sess)
	}
	if _, err := os.Stat(handoffFile); !os.IsNotExist(err) {
		t.Fatalf("expected handoff file to be removed after consumption, stat err=%v", err)
	}

	// 验证 JSON 字段名严格符合契约。
	encoded, err := json.Marshal(sess)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{`"isSecondary":true`, `"sessionId":"`, `"handoffDraft":"`} {
		if !strings.Contains(string(encoded), key) {
			t.Fatalf("WindowSessionInfo JSON missing %s: %s", key, encoded)
		}
	}

	// 进程启动失败时应自动清理刚写入的交接文件，不留垃圾。
	parent.spawnProcessFn = func(string, []string) error {
		return errors.New("launch denied")
	}
	if err := parent.SpawnWindowWithDraft(SpawnDraftWindowRequest{DraftJSON: draftPayload}); err == nil {
		t.Fatal("expected spawn error to propagate")
	}
	entries, err := os.ReadDir(filepath.Join(dataDir, handoffsDirName))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected failed handoff file to be cleaned up, left: %+v", entries)
	}

	// 验证 SpawnNewWindow 传参。
	parent.spawnProcessFn = func(exePath string, args []string) error {
		spawnedExe = exePath
		spawnedArgs = append([]string(nil), args...)
		return nil
	}
	if err := parent.SpawnNewWindow([]string{"  ", `D:\a.md`, `D:\b.txt`}); err != nil {
		t.Fatalf("SpawnNewWindow failed: %v", err)
	}
	if len(spawnedArgs) != 3 || spawnedArgs[0] != flagNewWindow || spawnedArgs[1] != `D:\a.md` || spawnedArgs[2] != `D:\b.txt` {
		t.Fatalf("unexpected SpawnNewWindow args: %v", spawnedArgs)
	}
}

func TestConsumeOrphanDraftsAndRemoveStore(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "drafts.json"), []byte(`{"primary":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "preferences.json"), []byte(`{"tabMode":"multi"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "drafts_a1.json"), []byte(`{"id":"a1"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "drafts_b2.json"), []byte(`{"id":"b2"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	// 副窗口与并发主窗口不得回收或删除遗留草稿。
	sec := NewAppWithLaunch(LaunchOptions{NewWindow: true}, true, true)
	sec.dataDir = dataDir
	gotSec, err := sec.ConsumeOrphanDrafts()
	if err != nil || gotSec == nil || len(gotSec) != 0 {
		t.Fatalf("secondary window should not consume orphan drafts: got=%+v err=%v", gotSec, err)
	}

	concurrent := NewAppWithLaunch(LaunchOptions{}, false, true)
	concurrent.dataDir = dataDir
	gotConc, err := concurrent.ConsumeOrphanDrafts()
	if err != nil || gotConc == nil || len(gotConc) != 0 {
		t.Fatalf("concurrent window should not consume orphan drafts: got=%+v err=%v", gotConc, err)
	}

	// 唯一运行的主窗口应按序回收并删除全部 drafts_*.json，保留 drafts.json 与 preferences.json。
	primary := NewAppWithLaunch(LaunchOptions{}, false, false)
	primary.dataDir = dataDir
	got, err := primary.ConsumeOrphanDrafts()
	if err != nil || len(got) != 2 || got[0] != `{"id":"a1"}` || got[1] != `{"id":"b2"}` {
		t.Fatalf("unexpected recovered orphan drafts: %+v err=%v", got, err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "drafts.json")); err != nil {
		t.Fatalf("primary drafts.json must be preserved: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "drafts_a1.json")); !os.IsNotExist(err) {
		t.Fatalf("expected drafts_a1.json to be removed after recovery")
	}

	// RemoveStore 正常删除合法键、忽略不存在键、拒绝路径穿越键。
	if err := primary.Store("drafts_temp1", `{"ok":1}`); err != nil {
		t.Fatal(err)
	}
	if err := primary.RemoveStore("drafts_temp1"); err != nil {
		t.Fatalf("RemoveStore failed: %v", err)
	}
	if err := primary.RemoveStore("drafts_nonexistent"); err != nil {
		t.Fatalf("RemoveStore missing key should succeed: %v", err)
	}
	if err := primary.RemoveStore("../escape"); err == nil {
		t.Fatal("RemoveStore should reject path traversal key")
	}
}

func TestDomReadyAndBringWindowToFront(t *testing.T) {
	// 启动携带文件或 --new-window 时，DomReady 应自动弹出前台激活并传递置顶状态。
	appWithFile := NewAppWithLaunch(LaunchOptions{Paths: []string{`D:\a.md`}}, false, false)
	appWithFile.SetAlwaysOnTop(true)
	var frontCalls []bool
	appWithFile.bringFrontFn = func(keepAlwaysOnTop bool) {
		frontCalls = append(frontCalls, keepAlwaysOnTop)
	}
	appWithFile.DomReady(context.Background())
	if len(frontCalls) != 1 || !frontCalls[0] {
		t.Fatalf("expected DomReady to bring front with pinned=true, got %+v", frontCalls)
	}

	// 普通空启动不强制重复触发。
	plain := NewAppWithLaunch(LaunchOptions{}, false, false)
	var plainCalls int
	plain.bringFrontFn = func(bool) { plainCalls++ }
	plain.DomReady(context.Background())
	if plainCalls != 0 {
		t.Fatalf("plain empty startup should not trigger extra bringFront, got %d", plainCalls)
	}
}
