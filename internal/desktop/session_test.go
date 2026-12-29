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
	"time"

	"github.com/wailsapp/wails/v2/pkg/options"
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

	// 模拟子进程启动后调用 GetWindowSession：两阶段交接下文件不得提前删除，必须等 AckHandoff 后才删除。
	child := NewAppWithLaunch(childOpts, true, true)
	child.dataDir = dataDir

	sess := child.GetWindowSession()
	if !sess.IsSecondary || sess.SessionID == "" || sess.HandoffDraft != draftPayload || sess.HandoffToken != childOpts.HandoffToken {
		t.Fatalf("unexpected child WindowSessionInfo: %+v", sess)
	}
	if _, err := os.Stat(handoffFile); err != nil {
		t.Fatalf("expected handoff file to remain on disk until AckHandoff, stat err=%v", err)
	}

	// 验证 JSON 字段名严格符合契约（含 handoffToken）。
	encoded, err := json.Marshal(sess)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{`"isSecondary":true`, `"sessionId":"`, `"handoffDraft":"`, `"handoffToken":"`} {
		if !strings.Contains(string(encoded), key) {
			t.Fatalf("WindowSessionInfo JSON missing %s: %s", key, encoded)
		}
	}

	// 前端确认落盘后调用 AckHandoff 删除文件，且支持幂等重调、拒绝非法令牌。
	if err := child.AckHandoff(sess.HandoffToken); err != nil {
		t.Fatalf("AckHandoff failed: %v", err)
	}
	if _, err := os.Stat(handoffFile); !os.IsNotExist(err) {
		t.Fatalf("expected handoff file to be removed after AckHandoff, stat err=%v", err)
	}
	if err := child.AckHandoff(sess.HandoffToken); err != nil {
		t.Fatalf("second AckHandoff should be idempotent, got: %v", err)
	}
	if err := child.AckHandoff("../escape"); err == nil {
		t.Fatal("AckHandoff should reject invalid token")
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

func TestResolveWindowRoleMatrix(t *testing.T) {
	token := strings.Repeat("a", 32)
	cases := []struct {
		name           string
		opts           LaunchOptions
		gotPrimary     bool
		alreadyRunning bool
		wantSecondary  bool
		wantSingleLock bool
	}{
		{"normal_first_primary", LaunchOptions{}, true, false, false, true},
		{"normal_primary_reclaimed_while_secondary_runs", LaunchOptions{}, true, true, false, true},
		{"normal_second_instance_forwards", LaunchOptions{Paths: []string{`D:\a.md`}}, false, true, true, true},
		{"normal_no_primary_mutex_falls_back_secondary", LaunchOptions{}, false, false, true, true},
		{"explicit_new_window_even_if_got_primary", LaunchOptions{NewWindow: true}, true, false, true, false},
		{"explicit_new_window_concurrent", LaunchOptions{NewWindow: true}, false, true, true, false},
		{"handoff_token_alone_forces_secondary", LaunchOptions{HandoffToken: token}, true, false, true, false},
		{"handoff_with_new_window", LaunchOptions{NewWindow: true, HandoffToken: token}, false, true, true, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotSec, gotLock := ResolveWindowRole(tc.opts, tc.gotPrimary, tc.alreadyRunning)
			if gotSec != tc.wantSecondary || gotLock != tc.wantSingleLock {
				t.Fatalf("ResolveWindowRole(%+v, gotPrimary=%v, already=%v) = (secondary=%v, lock=%v), want (%v, %v)",
					tc.opts, tc.gotPrimary, tc.alreadyRunning, gotSec, gotLock, tc.wantSecondary, tc.wantSingleLock)
			}
		})
	}
}

func TestOnSecondInstanceLaunchRespectsLiveTabMode(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	prefPath := filepath.Join(dataDir, preferencesFileName)

	app := NewAppWithLaunch(LaunchOptions{}, false, false)
	app.dataDir = dataDir
	app.frontendReady = true

	var presented, frontCalls int
	var emittedPaths [][]string
	app.presentWindowFn = func(context.Context) { presented++ }
	app.bringFrontFn = func(bool) { frontCalls++ }
	app.emitEventFn = func(_ context.Context, eventName string, data ...interface{}) {
		if eventName == eventOpenPaths && len(data) == 1 {
			if list, ok := data[0].([]string); ok {
				emittedPaths = append(emittedPaths, list)
			}
		}
	}

	// 1. 多标签模式下收到外部文件：立即弹出前台并广播 open-paths。
	if err := os.WriteFile(prefPath, []byte(`{"tabMode":"multi"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	app.OnSecondInstanceLaunch(options.SecondInstanceData{Args: []string{"a.md"}, WorkingDirectory: dataDir})
	if presented != 1 || frontCalls != 1 || len(emittedPaths) != 1 {
		t.Fatalf("multi mode should focus and emit: presented=%d front=%d emitted=%d", presented, frontCalls, len(emittedPaths))
	}

	// 2. 运行时切换为单标签模式后收到外部文件：不先抢前闪烁主窗口，仅广播 open-paths 交给前端决定复用或新开窗口。
	if err := os.WriteFile(prefPath, []byte(`{"tabMode":"single"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	app.OnSecondInstanceLaunch(options.SecondInstanceData{Args: []string{"b.md"}, WorkingDirectory: dataDir})
	if presented != 1 || frontCalls != 1 || len(emittedPaths) != 2 {
		t.Fatalf("single mode with paths should emit without preemptive focus: presented=%d front=%d emitted=%d", presented, frontCalls, len(emittedPaths))
	}

	// 3. 单标签模式下无路径激活（仅点击桌面图标）：仍应立即唤醒主窗口到前台。
	app.OnSecondInstanceLaunch(options.SecondInstanceData{Args: nil, WorkingDirectory: dataDir})
	if presented != 2 || frontCalls != 2 || len(emittedPaths) != 2 {
		t.Fatalf("single mode with no paths should still bring primary window to front: presented=%d front=%d emitted=%d", presented, frontCalls, len(emittedPaths))
	}
}

func TestReadOrphanDraftsAndTwoPhaseAck(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "Foolscap")
	handoffDir := filepath.Join(dataDir, handoffsDirName)
	if err := os.MkdirAll(handoffDir, 0o755); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 30, 1, 0, 0, 0, time.UTC)
	ownToken := strings.Repeat("1", 32)
	freshToken := strings.Repeat("2", 32)
	staleToken := strings.Repeat("3", 32)

	writeWithTime := func(path, content string, mt time.Time) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, mt, mt); err != nil {
			t.Fatal(err)
		}
	}

	writeWithTime(filepath.Join(dataDir, "drafts.json"), `{"primary":true}`, now.Add(-time.Minute))
	writeWithTime(filepath.Join(dataDir, "drafts_sec1.json"), `{"id":"sec1"}`, now.Add(-time.Minute))
	writeWithTime(filepath.Join(handoffDir, ownToken+".json"), `{"id":"own"}`, now.Add(-2*time.Minute))
	writeWithTime(filepath.Join(handoffDir, freshToken+".json"), `{"id":"fresh"}`, now.Add(-10*time.Second))
	writeWithTime(filepath.Join(handoffDir, staleToken+".json"), `{"id":"stale"}`, now.Add(-45*time.Second))

	// 1. 副窗口永远不读取遗留草稿。
	sec := NewAppWithLaunch(LaunchOptions{NewWindow: true}, true, true)
	sec.dataDir = dataDir
	sec.sessionNowFn = func() time.Time { return now }
	if items, err := sec.ReadOrphanDrafts(); err != nil || len(items) != 0 {
		t.Fatalf("secondary window should read 0 orphans, got %+v err=%v", items, err)
	}

	// 2. 存在其他运行实例的主窗口：不读取 drafts_*.json 或未满 30s 的交接文件，但仍回收超过 30s 的废弃交接文件且跳过自身令牌。
	concurrentPrimary := NewAppWithLaunch(LaunchOptions{HandoffToken: ownToken}, false, true)
	concurrentPrimary.dataDir = dataDir
	concurrentPrimary.sessionNowFn = func() time.Time { return now }
	staleOnly, err := concurrentPrimary.ReadOrphanDrafts()
	if err != nil || len(staleOnly) != 1 || staleOnly[0].Kind != orphanKindHandoff || staleOnly[0].Key != staleToken {
		t.Fatalf("concurrent primary should recover only >30s stale handoff, got %+v err=%v", staleOnly, err)
	}
	// 非破坏性读取：文件仍在磁盘上。
	if _, err := os.Stat(filepath.Join(handoffDir, staleToken+".json")); err != nil {
		t.Fatalf("ReadOrphanDrafts must not delete stale handoff before ack: %v", err)
	}

	// 3. 唯一运行的主窗口：读取全部 drafts_*.json 与全部非自身 handoffs/*.json，且不提前删除。
	solePrimary := NewAppWithLaunch(LaunchOptions{HandoffToken: ownToken}, false, false)
	solePrimary.dataDir = dataDir
	solePrimary.sessionNowFn = func() time.Time { return now }
	allItems, err := solePrimary.ReadOrphanDrafts()
	if err != nil || len(allItems) != 3 {
		t.Fatalf("sole primary expected 3 orphan items (1 draft + 2 handoffs), got %+v err=%v", allItems, err)
	}
	if allItems[0].Kind != orphanKindDraft || allItems[0].Key != "drafts_sec1" ||
		allItems[1].Kind != orphanKindHandoff || allItems[1].Key != freshToken ||
		allItems[2].Kind != orphanKindHandoff || allItems[2].Key != staleToken {
		t.Fatalf("unexpected orphan item order/keys: %+v", allItems)
	}

	// 再次读取仍能看到未确认的条目（模拟落盘失败后重启可重试恢复）。
	again, err := solePrimary.ReadOrphanDrafts()
	if err != nil || len(again) != 3 {
		t.Fatalf("un-acked orphan items must remain readable on retry, got %d err=%v", len(again), err)
	}

	// 4. AckOrphanDraft 校验类型与前缀安全，禁止删除主 drafts.json 或未知类型。
	if err := solePrimary.AckOrphanDraft("draft", "drafts"); err == nil {
		t.Fatal("AckOrphanDraft must reject primary drafts key")
	}
	if err := solePrimary.AckOrphanDraft("draft", "preferences"); err == nil {
		t.Fatal("AckOrphanDraft must reject non-drafts_ key")
	}
	if err := solePrimary.AckOrphanDraft("unknown", "drafts_sec1"); err == nil {
		t.Fatal("AckOrphanDraft must reject unknown kind")
	}

	for _, item := range allItems {
		if err := solePrimary.AckOrphanDraft(item.Kind, item.Key); err != nil {
			t.Fatalf("AckOrphanDraft(%s, %s) failed: %v", item.Kind, item.Key, err)
		}
	}
	remaining, err := solePrimary.ReadOrphanDrafts()
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected 0 orphan items after acking all, got %+v err=%v", remaining, err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "drafts.json")); err != nil {
		t.Fatalf("primary drafts.json must remain intact: %v", err)
	}
	if _, err := os.Stat(filepath.Join(handoffDir, ownToken+".json")); err != nil {
		t.Fatalf("own handoff file must remain untouched by orphan cleanup: %v", err)
	}
}
