// 本文件测试桌面端原始字节读写、原子保存冲突检测、草稿持久化、链接与图片安全校验以及命令行参数解析。
package desktop

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/png"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func TestSaveFilePreservesExactBytesAcrossEncodings(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(nil)

	cases := []struct {
		name  string
		bytes []byte
	}{
		{
			name: "gbk_crlf.txt",
			// GBK 编码的“稿纸编辑器\r\n第二行\r\n”原始字节
			bytes: []byte{0xb8, 0xe5, 0xd6, 0xbd, 0xb1, 0xe0, 0xbc, 0xad, 0xc6, 0xf7, '\r', '\n', 0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0, '\r', '\n'},
		},
		{
			name: "utf16le_bom_crlf.txt",
			// UTF-16 LE BOM + "A\r\n中\r\n"
			bytes: []byte{0xff, 0xfe, 'A', 0x00, '\r', 0x00, '\n', 0x00, 0x2d, 0x4e, '\r', 0x00, '\n', 0x00},
		},
		{
			name: "utf16be_bom_cr.txt",
			// UTF-16 BE BOM + "稿\r纸"
			bytes: []byte{0xfe, 0xff, 0x7a, 0x3f, 0x00, '\r', 0x7e, 0xb8},
		},
		{
			name:  "empty.txt",
			bytes: []byte{},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			target := filepath.Join(dir, tc.name)
			res, err := app.SaveFile(SaveRequest{
				Name:  tc.name,
				Path:  target,
				Bytes: tc.bytes,
			})
			if err != nil {
				t.Fatalf("SaveFile failed: %v", err)
			}
			if res == nil || res.Conflict {
				t.Fatalf("unexpected SaveResult: %+v", res)
			}
			if res.Name != tc.name || res.Path != target || res.ModTime <= 0 {
				t.Fatalf("unexpected SaveResult metadata: %+v", res)
			}

			got, err := app.ReadFile(target)
			if err != nil || got == nil {
				t.Fatalf("ReadFile failed: payload=%+v err=%v", got, err)
			}
			if !bytes.Equal(got.Bytes, tc.bytes) {
				t.Fatalf("byte mismatch: got %x, want %x", got.Bytes, tc.bytes)
			}
			if got.Bytes == nil {
				t.Fatalf("expected non-nil empty slice so JSON marshals as base64 string")
			}

			// 验证空文件 JSON 序列化为 "" 而非 null
			encoded, err := json.Marshal(got)
			if err != nil {
				t.Fatalf("json.Marshal failed: %v", err)
			}
			if bytes.Contains(encoded, []byte(`"bytes":null`)) {
				t.Fatalf("expected bytes field to serialize as base64 string, got %s", encoded)
			}

			// 确认未遗留临时文件
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatalf("ReadDir failed: %v", err)
			}
			for _, entry := range entries {
				if strings.HasPrefix(entry.Name(), ".foolscap-tmp-") {
					t.Fatalf("leftover temp file found: %s", entry.Name())
				}
			}
		})
	}
}

func TestSaveFileDetectsConflictAndSupportsForceOverwrite(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(nil)
	target := filepath.Join(dir, "note.md")

	initialBytes := []byte("初始内容\r\n")
	firstSave, err := app.SaveFile(SaveRequest{
		Name:  "note.md",
		Path:  target,
		Bytes: initialBytes,
	})
	if err != nil {
		t.Fatalf("initial SaveFile failed: %v", err)
	}

	// 模拟外部程序修改了磁盘上的文件并推进修改时间
	externalBytes := []byte("外部程序写入的新内容\r\n")
	if err := os.WriteFile(target, externalBytes, 0o644); err != nil {
		t.Fatalf("os.WriteFile failed: %v", err)
	}
	newerTime := time.UnixMilli(firstSave.ModTime + 5000)
	if err := os.Chtimes(target, newerTime, newerTime); err != nil {
		t.Fatalf("os.Chtimes failed: %v", err)
	}

	// 未强制保存时应返回 Conflict: true 且不覆盖磁盘上的外部修改
	editorBytes := []byte("编辑器中的内容\r\n")
	conflictRes, err := app.SaveFile(SaveRequest{
		Name:            "note.md",
		Path:            target,
		Bytes:           editorBytes,
		ExpectedModTime: firstSave.ModTime,
		Force:           false,
	})
	if err != nil {
		t.Fatalf("conflict SaveFile returned unexpected error: %v", err)
	}
	if conflictRes == nil || !conflictRes.Conflict {
		t.Fatalf("expected Conflict=true, got %+v", conflictRes)
	}
	if conflictRes.ModTime != newerTime.UnixMilli() {
		t.Fatalf("expected disk modTime %d, got %d", newerTime.UnixMilli(), conflictRes.ModTime)
	}

	onDisk, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("os.ReadFile failed: %v", err)
	}
	if !bytes.Equal(onDisk, externalBytes) {
		t.Fatalf("conflict check must not overwrite file: got %q, want %q", onDisk, externalBytes)
	}

	// 用户确认覆盖后（Force: true）应成功原子写入
	forcedRes, err := app.SaveFile(SaveRequest{
		Name:            "note.md",
		Path:            target,
		Bytes:           editorBytes,
		ExpectedModTime: firstSave.ModTime,
		Force:           true,
	})
	if err != nil {
		t.Fatalf("forced SaveFile failed: %v", err)
	}
	if forcedRes == nil || forcedRes.Conflict {
		t.Fatalf("expected successful forced save, got %+v", forcedRes)
	}
	onDiskAfterForce, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("os.ReadFile failed: %v", err)
	}
	if !bytes.Equal(onDiskAfterForce, editorBytes) {
		t.Fatalf("forced save mismatch: got %q, want %q", onDiskAfterForce, editorBytes)
	}
}

func TestSaveFileDialogFiltersAndRenameOnSave(t *testing.T) {
	t.Run("save_dialog_passes_extension_filter", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "未命名.lua")
		app := NewApp(nil)

		var gotOpts runtime.SaveDialogOptions
		app.saveFileDialogFn = func(_ context.Context, opts runtime.SaveDialogOptions) (string, error) {
			gotOpts = opts
			return target, nil
		}

		res, err := app.SaveFile(SaveRequest{
			Name:  "未命名.lua",
			Bytes: []byte("print('hi')\n"),
		})
		if err != nil || res == nil || res.Path != target {
			t.Fatalf("SaveFile via dialog failed: res=%+v err=%v", res, err)
		}
		if gotOpts.DefaultFilename != "未命名.lua" {
			t.Fatalf("DefaultFilename = %q, want 未命名.lua", gotOpts.DefaultFilename)
		}
		if len(gotOpts.Filters) != 2 ||
			gotOpts.Filters[0].DisplayName != "LUA 文件 (*.lua)" ||
			gotOpts.Filters[0].Pattern != "*.lua" ||
			gotOpts.Filters[1].Pattern != "*.*" {
			t.Fatalf("unexpected dialog filters: %+v", gotOpts.Filters)
		}

		// 纯前导点隐藏文件与无后缀文件名不生成错误后缀过滤器
		if filters := buildSaveDialogFilters(".env"); len(filters) != 0 {
			t.Fatalf("expected nil filters for dotfile .env, got %+v", filters)
		}
		if filters := buildSaveDialogFilters("Makefile"); len(filters) != 0 {
			t.Fatalf("expected nil filters for extensionless file, got %+v", filters)
		}
	})

	t.Run("rename_on_save_writes_new_and_removes_old", func(t *testing.T) {
		dir := t.TempDir()
		app := NewApp(nil)
		oldPath := filepath.Join(dir, "note.txt")
		newPath := filepath.Join(dir, "note.lua")

		initial, err := app.SaveFile(SaveRequest{Name: "note.txt", Path: oldPath, Bytes: []byte("old\n")})
		if err != nil {
			t.Fatalf("initial save failed: %v", err)
		}

		renamed, err := app.SaveFile(SaveRequest{
			Name:            "note.txt",
			Path:            oldPath,
			Bytes:           []byte("local x = 1\n"),
			ExpectedModTime: initial.ModTime,
			RenameTo:        "note.lua",
		})
		if err != nil || renamed == nil || renamed.Conflict || renamed.DestExists {
			t.Fatalf("rename save failed: res=%+v err=%v", renamed, err)
		}
		if renamed.Name != "note.lua" || renamed.Path != newPath || renamed.ModTime <= 0 {
			t.Fatalf("unexpected rename metadata: %+v", renamed)
		}
		if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
			t.Fatalf("expected old file %s to be removed, stat err=%v", oldPath, err)
		}
		got, err := os.ReadFile(newPath)
		if err != nil || string(got) != "local x = 1\n" {
			t.Fatalf("new file mismatch: got=%q err=%v", got, err)
		}
	})

	t.Run("external_modtime_conflict_checked_before_rename", func(t *testing.T) {
		dir := t.TempDir()
		app := NewApp(nil)
		oldPath := filepath.Join(dir, "note.txt")
		newPath := filepath.Join(dir, "note.lua")

		initial, err := app.SaveFile(SaveRequest{Name: "note.txt", Path: oldPath, Bytes: []byte("v1\n")})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(oldPath, []byte("external edit\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		later := time.UnixMilli(initial.ModTime + 5000)
		if err := os.Chtimes(oldPath, later, later); err != nil {
			t.Fatal(err)
		}

		res, err := app.SaveFile(SaveRequest{
			Name:            "note.txt",
			Path:            oldPath,
			Bytes:           []byte("editor content\n"),
			ExpectedModTime: initial.ModTime,
			RenameTo:        "note.lua",
		})
		if err != nil || res == nil || !res.Conflict || res.DestExists {
			t.Fatalf("expected Conflict=true before rename, got res=%+v err=%v", res, err)
		}
		if _, err := os.Stat(newPath); !os.IsNotExist(err) {
			t.Fatalf("new file must not be created when old file has conflict")
		}
		onDisk, _ := os.ReadFile(oldPath)
		if string(onDisk) != "external edit\n" {
			t.Fatalf("old file must remain untouched on conflict: %q", onDisk)
		}
	})

	t.Run("dest_exists_protects_existing_target_until_overwrite_dest", func(t *testing.T) {
		dir := t.TempDir()
		app := NewApp(nil)
		oldPath := filepath.Join(dir, "note.txt")
		newPath := filepath.Join(dir, "note.lua")

		initial, err := app.SaveFile(SaveRequest{Name: "note.txt", Path: oldPath, Bytes: []byte("from txt\n")})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(newPath, []byte("existing lua\n"), 0o644); err != nil {
			t.Fatal(err)
		}

		// 未允许覆盖目标时应返回 DestExists: true 且不改动任一文件
		blocked, err := app.SaveFile(SaveRequest{
			Name:            "note.txt",
			Path:            oldPath,
			Bytes:           []byte("new lua\n"),
			ExpectedModTime: initial.ModTime,
			RenameTo:        "note.lua",
			OverwriteDest:   false,
		})
		if err != nil || blocked == nil || !blocked.DestExists || blocked.Conflict {
			t.Fatalf("expected DestExists=true, got res=%+v err=%v", blocked, err)
		}
		if blocked.Name != "note.lua" || blocked.Path != newPath {
			t.Fatalf("unexpected DestExists metadata: %+v", blocked)
		}
		if got, _ := os.ReadFile(oldPath); string(got) != "from txt\n" {
			t.Fatalf("old file modified on DestExists: %q", got)
		}
		if got, _ := os.ReadFile(newPath); string(got) != "existing lua\n" {
			t.Fatalf("existing dest modified on DestExists: %q", got)
		}

		// 确认 OverwriteDest: true 后覆盖目标并移除旧文件
		overwritten, err := app.SaveFile(SaveRequest{
			Name:            "note.txt",
			Path:            oldPath,
			Bytes:           []byte("new lua\n"),
			ExpectedModTime: initial.ModTime,
			RenameTo:        "note.lua",
			OverwriteDest:   true,
		})
		if err != nil || overwritten == nil || overwritten.DestExists || overwritten.Conflict {
			t.Fatalf("OverwriteDest save failed: res=%+v err=%v", overwritten, err)
		}
		if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
			t.Fatalf("expected old file removed after OverwriteDest")
		}
		if got, _ := os.ReadFile(newPath); string(got) != "new lua\n" {
			t.Fatalf("overwritten dest mismatch: %q", got)
		}
	})

	t.Run("case_only_rename_preserves_data_and_updates_filename_case", func(t *testing.T) {
		dir := t.TempDir()
		app := NewApp(nil)
		oldPath := filepath.Join(dir, "note.TXT")
		newPath := filepath.Join(dir, "note.txt")

		initial, err := app.SaveFile(SaveRequest{Name: "note.TXT", Path: oldPath, Bytes: []byte("before\n")})
		if err != nil {
			t.Fatal(err)
		}

		res, err := app.SaveFile(SaveRequest{
			Name:            "note.TXT",
			Path:            oldPath,
			Bytes:           []byte("after case rename\n"),
			ExpectedModTime: initial.ModTime,
			RenameTo:        "note.txt",
		})
		if err != nil || res == nil || res.DestExists || res.Conflict {
			t.Fatalf("case-only rename failed: res=%+v err=%v", res, err)
		}
		if res.Name != "note.txt" || res.Path != newPath {
			t.Fatalf("unexpected case-only result: %+v", res)
		}
		got, err := os.ReadFile(newPath)
		if err != nil || string(got) != "after case rename\n" {
			t.Fatalf("case-only renamed file content lost or mismatched: got=%q err=%v", got, err)
		}
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) != 1 || entries[0].Name() != "note.txt" {
			t.Fatalf("expected single directory entry named note.txt, got %+v (err=%v)", entries, err)
		}
	})

	t.Run("rename_to_rejects_traversal_and_unsafe_names", func(t *testing.T) {
		dir := t.TempDir()
		app := NewApp(nil)
		oldPath := filepath.Join(dir, "note.txt")
		initial, err := app.SaveFile(SaveRequest{Name: "note.txt", Path: oldPath, Bytes: []byte("safe\n")})
		if err != nil {
			t.Fatal(err)
		}

		badNames := []string{
			"../escape.lua",
			`..\escape.lua`,
			"sub/note.lua",
			`sub\note.lua`,
			"..",
			".",
			"C:note.lua",
			"note.lua:stream",
			"CON.lua",
			"note\x00.lua",
		}
		for _, bad := range badNames {
			if _, err := app.SaveFile(SaveRequest{
				Name:            "note.txt",
				Path:            oldPath,
				Bytes:           []byte("changed\n"),
				ExpectedModTime: initial.ModTime,
				RenameTo:        bad,
			}); err == nil {
				t.Fatalf("expected RenameTo=%q to be rejected", bad)
			}
		}
		if got, _ := os.ReadFile(oldPath); string(got) != "safe\n" {
			t.Fatalf("old file modified after rejected RenameTo: %q", got)
		}
	})

	t.Run("write_failure_leaves_old_file_untouched", func(t *testing.T) {
		dir := t.TempDir()
		app := NewApp(nil)
		oldPath := filepath.Join(dir, "note.txt")
		newPath := filepath.Join(dir, "note.lua")

		initial, err := app.SaveFile(SaveRequest{Name: "note.txt", Path: oldPath, Bytes: []byte("original\n")})
		if err != nil {
			t.Fatal(err)
		}

		app.writeFileAtomicFn = func(string, []byte) (os.FileInfo, error) {
			return nil, errors.New("simulated disk full")
		}

		if _, err := app.SaveFile(SaveRequest{
			Name:            "note.txt",
			Path:            oldPath,
			Bytes:           []byte("new content\n"),
			ExpectedModTime: initial.ModTime,
			RenameTo:        "note.lua",
		}); err == nil {
			t.Fatalf("expected simulated write failure error")
		}
		if _, err := os.Stat(newPath); !os.IsNotExist(err) {
			t.Fatalf("new file must not exist on write failure")
		}
		if got, err := os.ReadFile(oldPath); err != nil || string(got) != "original\n" {
			t.Fatalf("old file must remain intact after write failure: got=%q err=%v", got, err)
		}
	})

	t.Run("rename_old_file_remove_failure_reports_warning_fields", func(t *testing.T) {
		dir := t.TempDir()
		app := NewApp(nil)
		oldPath := filepath.Join(dir, "note.txt")
		newPath := filepath.Join(dir, "note.md")

		initial, err := app.SaveFile(SaveRequest{Name: "note.txt", Path: oldPath, Bytes: []byte("before\n")})
		if err != nil {
			t.Fatal(err)
		}
		app.removeFileFn = func(string) error {
			return os.ErrPermission
		}

		res, err := app.SaveFile(SaveRequest{
			Name:            "note.txt",
			Path:            oldPath,
			Bytes:           []byte("# after\n"),
			ExpectedModTime: initial.ModTime,
			RenameTo:        "note.md",
		})
		if err != nil || res == nil || res.Conflict || res.DestExists {
			t.Fatalf("rename with remove failure should still succeed: res=%+v err=%v", res, err)
		}
		if res.Name != "note.md" || res.Path != newPath {
			t.Fatalf("unexpected rename metadata: %+v", res)
		}
		if !res.OldFileRemoveFailed || res.OldFileName != "note.txt" {
			t.Fatalf("expected OldFileRemoveFailed=true and OldFileName=note.txt, got %+v", res)
		}
		if got, err := os.ReadFile(newPath); err != nil || string(got) != "# after\n" {
			t.Fatalf("new file content mismatch: got=%q err=%v", got, err)
		}
		if got, err := os.ReadFile(oldPath); err != nil || string(got) != "before\n" {
			t.Fatalf("old file should still remain on disk when remove fails: got=%q err=%v", got, err)
		}
		encoded, err := json.Marshal(res)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Contains(encoded, []byte(`"oldFileRemoveFailed":true`)) || !bytes.Contains(encoded, []byte(`"oldFileName":"note.txt"`)) {
			t.Fatalf("expected oldFileRemoveFailed & oldFileName in JSON, got %s", encoded)
		}
	})
}

type fakeModeFileInfo struct {
	name string
	mode os.FileMode
}

func (f fakeModeFileInfo) Name() string       { return f.name }
func (f fakeModeFileInfo) Size() int64        { return 0 }
func (f fakeModeFileInfo) Mode() os.FileMode  { return f.mode }
func (f fakeModeFileInfo) ModTime() time.Time { return time.Time{} }
func (f fakeModeFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeModeFileInfo) Sys() any           { return nil }

func TestResolveSymlinkWriteTargetAndSaveFilePreservesLinkPath(t *testing.T) {
	dir := t.TempDir()
	realDir := filepath.Join(dir, "real")
	linkDir := filepath.Join(dir, "links")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(linkDir, 0o755); err != nil {
		t.Fatal(err)
	}
	realFile := filepath.Join(realDir, "target.txt")
	linkFile := filepath.Join(linkDir, "alias.txt")
	if err := os.WriteFile(realFile, []byte("old-target\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. 普通文件与不存在文件保持原路径，不触发 EvalSymlinks。
	evalCalled := false
	gotRegular, err := resolveSymlinkTargetWithFS(
		realFile,
		func(string) (os.FileInfo, error) { return fakeModeFileInfo{name: "target.txt", mode: 0o644}, nil },
		func(string) (string, error) { evalCalled = true; return "", nil },
		func(string) (string, error) { return "", nil },
	)
	if err != nil || gotRegular != realFile || evalCalled {
		t.Fatalf("regular file resolve = (%q, %v) evalCalled=%v", gotRegular, err, evalCalled)
	}
	gotMissing, err := resolveSymlinkTargetWithFS(
		filepath.Join(dir, "new.txt"),
		func(string) (os.FileInfo, error) { return nil, os.ErrNotExist },
		func(string) (string, error) { evalCalled = true; return "", nil },
		func(string) (string, error) { return "", nil },
	)
	if err != nil || gotMissing != filepath.Join(dir, "new.txt") || evalCalled {
		t.Fatalf("missing file resolve = (%q, %v) evalCalled=%v", gotMissing, err, evalCalled)
	}

	// 2. 有效符号链接解析到真实目录目标。
	gotLinked, err := resolveSymlinkTargetWithFS(
		linkFile,
		func(string) (os.FileInfo, error) { return fakeModeFileInfo{name: "alias.txt", mode: os.ModeSymlink}, nil },
		func(string) (string, error) { return realFile, nil },
		func(string) (string, error) { return "", errors.New("unused") },
	)
	if err != nil || gotLinked != realFile {
		t.Fatalf("active symlink resolve = (%q, %v), want %q", gotLinked, err, realFile)
	}

	// 3. 悬空相对符号链接沿链解析最终真实目标；循环符号链接报错。
	danglingTarget := filepath.Join(realDir, "recreated.txt")
	gotDangling, err := resolveSymlinkTargetWithFS(
		linkFile,
		func(p string) (os.FileInfo, error) {
			if p == linkFile {
				return fakeModeFileInfo{name: "alias.txt", mode: os.ModeSymlink}, nil
			}
			return nil, os.ErrNotExist
		},
		func(string) (string, error) { return "", os.ErrNotExist },
		func(string) (string, error) { return filepath.Join("..", "real", "recreated.txt"), nil },
	)
	if err != nil || gotDangling != danglingTarget {
		t.Fatalf("dangling symlink resolve = (%q, %v), want %q", gotDangling, err, danglingTarget)
	}
	if _, err := resolveSymlinkTargetWithFS(
		linkFile,
		func(string) (os.FileInfo, error) { return fakeModeFileInfo{name: "loop", mode: os.ModeSymlink}, nil },
		func(string) (string, error) { return "", os.ErrNotExist },
		func(string) (string, error) { return linkFile, nil },
	); err == nil {
		t.Fatalf("expected symlink loop to return error")
	}

	// 4. SaveFile 普通保存通过解析后的真实路径原子写入，同时保留 SaveResult.Path 为链接路径；RenameTo 不解析旧链接。
	app := NewApp(nil)
	resolveCalls := 0
	app.resolveSymlinkFn = func(p string) (string, error) {
		resolveCalls++
		if p == linkFile {
			return realFile, nil
		}
		return p, nil
	}
	res, err := app.SaveFile(SaveRequest{
		Name:  "alias.txt",
		Path:  linkFile,
		Bytes: []byte("saved-through-link\n"),
	})
	if err != nil || res == nil || res.Path != linkFile || res.Name != "alias.txt" || resolveCalls != 1 {
		t.Fatalf("SaveFile via resolved symlink failed: res=%+v calls=%d err=%v", res, resolveCalls, err)
	}
	if got, err := os.ReadFile(realFile); err != nil || string(got) != "saved-through-link\n" {
		t.Fatalf("real target not written: got=%q err=%v", got, err)
	}
	if _, err := os.Stat(linkFile); !os.IsNotExist(err) {
		t.Fatalf("SaveFile should have written to realFile rather than creating regular file at linkFile")
	}

	// RenameTo 时不得调用 resolveSymlinkFn 解析旧路径。
	oldPlain := filepath.Join(linkDir, "plain.txt")
	if err := os.WriteFile(oldPlain, []byte("plain"), 0o644); err != nil {
		t.Fatal(err)
	}
	renameRes, err := app.SaveFile(SaveRequest{
		Name:     "plain.txt",
		Path:     oldPlain,
		Bytes:    []byte("# md"),
		RenameTo: "plain.md",
	})
	if err != nil || renameRes == nil || renameRes.Name != "plain.md" || resolveCalls != 1 {
		t.Fatalf("RenameTo should not invoke resolveSymlinkFn: res=%+v calls=%d err=%v", renameRes, resolveCalls, err)
	}
}

func TestWriteFileAtomicRetainsTempWhenDstMissingOnReplaceFailure(t *testing.T) {
	dir := t.TempDir()
	dst := filepath.Join(dir, "note.txt")
	if err := os.WriteFile(dst, []byte("orig"), 0o644); err != nil {
		t.Fatal(err)
	}

	var createdTmp string
	_, err := writeFileAtomicWith(
		dst,
		[]byte("new-unsaved-text"),
		func(src, d string) error {
			createdTmp = src
			_ = os.Remove(d)
			return errors.New("simulated replace crash")
		},
		os.Lstat,
	)
	if err == nil {
		t.Fatal("expected writeFileAtomicWith error")
	}
	formatted := formatSaveWriteError(dst, err)
	if !strings.Contains(formatted.Error(), createdTmp) {
		t.Fatalf("formatted error must include retained temp path %q, got %q", createdTmp, formatted.Error())
	}
	gotTmp, rerr := os.ReadFile(createdTmp)
	if rerr != nil || string(gotTmp) != "new-unsaved-text" {
		t.Fatalf("temp file must be retained on disk when dst is missing: got=%q err=%v", gotTmp, rerr)
	}
}

func TestSaveFilePreservesSymlinkTarget(t *testing.T) {
	realDir := filepath.Join(t.TempDir(), "real")
	linkDir := filepath.Join(t.TempDir(), "links")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(linkDir, 0o755); err != nil {
		t.Fatal(err)
	}

	realFile := filepath.Join(realDir, "target.txt")
	if err := os.WriteFile(realFile, []byte("old-target\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	linkFile := filepath.Join(linkDir, "alias.txt")
	if err := os.Symlink(realFile, linkFile); err != nil {
		t.Skipf("symlink creation unavailable in current environment: %v", err)
	}

	app := NewApp(nil)
	res, err := app.SaveFile(SaveRequest{
		Name:  "alias.txt",
		Path:  linkFile,
		Bytes: []byte("updated-via-symlink\n"),
	})
	if err != nil || res == nil || res.Conflict {
		t.Fatalf("SaveFile via symlink failed: res=%+v err=%v", res, err)
	}
	// 界面展示路径保持原始符号链接路径，真实文件得到更新且链接本身仍有效。
	if res.Path != linkFile || res.Name != "alias.txt" {
		t.Fatalf("SaveResult should preserve link path %q, got %+v", linkFile, res)
	}
	linfo, err := os.Lstat(linkFile)
	if err != nil || linfo.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected %q to remain a symlink after SaveFile, linfo=%v err=%v", linkFile, linfo, err)
	}
	gotReal, err := os.ReadFile(realFile)
	if err != nil || string(gotReal) != "updated-via-symlink\n" {
		t.Fatalf("real target file not updated: got=%q err=%v", gotReal, err)
	}

	// 直接调用 writeFileAtomic 同样必须保留符号链接并写入真实目标。
	if _, err := writeFileAtomic(linkFile, []byte("direct-atomic-update\n")); err != nil {
		t.Fatalf("writeFileAtomic via symlink failed: %v", err)
	}
	linfo2, err := os.Lstat(linkFile)
	if err != nil || linfo2.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected %q to remain a symlink after writeFileAtomic, linfo=%v err=%v", linkFile, linfo2, err)
	}
	gotReal2, err := os.ReadFile(realFile)
	if err != nil || string(gotReal2) != "direct-atomic-update\n" {
		t.Fatalf("real target file not updated by writeFileAtomic: got=%q err=%v", gotReal2, err)
	}
}

func TestReadFilesBatchOpenFilesBatchAndStartupBatch(t *testing.T) {
	dir := t.TempDir()
	ok1 := filepath.Join(dir, "ok1.txt")
	ok2 := filepath.Join(dir, "中文.md")
	missing := filepath.Join(dir, "missing.txt")
	subDir := filepath.Join(dir, "sub")
	oversized := filepath.Join(dir, "huge.log")

	if err := os.WriteFile(ok1, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ok2, []byte("# 标题"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(oversized)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(maxFileBytes + 1); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	app := NewApp(nil)

	// 1. 混合打开：正常文件全部打开，失败文件汇总文件名与原因。
	res, err := app.ReadFilesBatch([]string{ok1, missing, oversized, subDir, ok2})
	if err != nil || res == nil {
		t.Fatalf("ReadFilesBatch failed: res=%+v err=%v", res, err)
	}
	if len(res.Files) != 2 || res.Files[0].Path != ok1 || res.Files[1].Path != ok2 {
		t.Fatalf("expected 2 valid files, got %+v", res.Files)
	}
	if len(res.Errors) != 2 {
		t.Fatalf("expected 2 error messages, got %+v", res.Errors)
	}
	if !strings.Contains(res.Errors[0], "missing.txt") || !strings.Contains(res.Errors[0], "找不到") {
		t.Fatalf("unexpected missing file error: %q", res.Errors[0])
	}
	if !strings.Contains(res.Errors[1], "huge.log") || !strings.Contains(res.Errors[1], "100 MB") {
		t.Fatalf("unexpected oversized file error: %q", res.Errors[1])
	}

	// 2. 单个文件且超过 100 MB 时保持原有提示文案。
	singleHuge, err := app.ReadFilesBatch([]string{oversized})
	if err != nil || singleHuge == nil || len(singleHuge.Files) != 0 || len(singleHuge.Errors) != 1 || singleHuge.Errors[0] != errFileTooLarge {
		t.Fatalf("expected single oversized file exact prompt %q, got %+v err=%v", errFileTooLarge, singleHuge, err)
	}

	// 3. OpenFilesBatch 支持取消（空非 nil Files）与混合多选打开。
	app.openMultipleFilesDialogFn = func(context.Context, runtime.OpenDialogOptions) ([]string, error) {
		return nil, nil
	}
	cancelled, err := app.OpenFilesBatch()
	if err != nil || cancelled == nil || cancelled.Files == nil || len(cancelled.Files) != 0 || len(cancelled.Errors) != 0 {
		t.Fatalf("cancelled OpenFilesBatch = (%+v, %v)", cancelled, err)
	}
	app.openMultipleFilesDialogFn = func(context.Context, runtime.OpenDialogOptions) ([]string, error) {
		return []string{ok1, missing}, nil
	}
	opened, err := app.OpenFilesBatch()
	if err != nil || opened == nil || len(opened.Files) != 1 || opened.Files[0].Path != ok1 || len(opened.Errors) != 1 {
		t.Fatalf("mixed OpenFilesBatch = (%+v, %v)", opened, err)
	}

	// 4. ConsumeStartupFilesBatch 在个别启动文件失败时仍返回有效文件。
	startupApp := NewApp([]string{missing, ok2, oversized})
	startupRes, err := startupApp.ConsumeStartupFilesBatch()
	if err != nil || startupRes == nil || len(startupRes.Files) != 1 || startupRes.Files[0].Path != ok2 || len(startupRes.Errors) != 2 {
		t.Fatalf("ConsumeStartupFilesBatch = (%+v, %v)", startupRes, err)
	}
	secondRes, err := startupApp.ConsumeStartupFilesBatch()
	if err != nil || secondRes == nil || len(secondRes.Files) != 0 || len(secondRes.Errors) != 0 {
		t.Fatalf("second ConsumeStartupFilesBatch = (%+v, %v)", secondRes, err)
	}

	// 5. 启用二进制大文件桥接时，同批失败不得销毁已注册有效大文件的 blobToken。
	blobApp := NewApp(nil)
	_ = blobApp.BlobHTTPHandler()
	bigValid := filepath.Join(dir, "big_ok.txt")
	if err := os.WriteFile(bigValid, bytes.Repeat([]byte("a"), blobTransferThreshold+1024), 0o644); err != nil {
		t.Fatal(err)
	}
	blobBatch, err := blobApp.ReadFilesBatch([]string{bigValid, missing})
	if err != nil || len(blobBatch.Files) != 1 || blobBatch.Files[0].BlobToken == "" || len(blobBatch.Errors) != 1 {
		t.Fatalf("blob ReadFilesBatch = (%+v, %v)", blobBatch, err)
	}
	if _, ok := blobApp.popPendingBlob(blobBatch.Files[0].BlobToken); !ok {
		t.Fatalf("expected valid blobToken to remain registered after sibling file error")
	}
}

func TestReadFileMissingAndSizeLimitAndDirectorySkip(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(nil)

	// 不存在的文件返回 nil, nil
	missing, err := app.ReadFile(filepath.Join(dir, "missing.txt"))
	if err != nil || missing != nil {
		t.Fatalf("expected (nil, nil) for missing file, got (%+v, %v)", missing, err)
	}

	// ReadFiles 自动跳过文件夹并正常读取文件
	subDir := filepath.Join(dir, "subfolder")
	if err := os.Mkdir(subDir, 0o755); err != nil {
		t.Fatalf("os.Mkdir failed: %v", err)
	}
	validFile := filepath.Join(dir, "中文 文件.txt")
	if err := os.WriteFile(validFile, []byte("hello"), 0o644); err != nil {
		t.Fatalf("os.WriteFile failed: %v", err)
	}
	files, err := app.ReadFiles([]string{subDir, validFile})
	if err != nil {
		t.Fatalf("ReadFiles failed: %v", err)
	}
	if len(files) != 1 || files[0].Name != "中文 文件.txt" {
		t.Fatalf("expected 1 file skipping directory, got %+v", files)
	}

	// 超过 100 MB 的稀疏文件应被拒绝
	oversized := filepath.Join(dir, "huge.log")
	f, err := os.Create(oversized)
	if err != nil {
		t.Fatalf("os.Create failed: %v", err)
	}
	if err := f.Truncate(maxFileBytes + 1); err != nil {
		_ = f.Close()
		t.Fatalf("Truncate failed: %v", err)
	}
	_ = f.Close()

	_, err = app.ReadFile(oversized)
	if err == nil || err.Error() != errFileTooLarge {
		t.Fatalf("expected exact 100 MB error %q, got %v", errFileTooLarge, err)
	}
}

func TestStatFilesAndRevealInExplorer(t *testing.T) {
	dir := t.TempDir()
	subDir := filepath.Join(dir, "folder")
	if err := os.Mkdir(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fileA := filepath.Join(dir, "a.md")
	fileB := filepath.Join(dir, "中文 笔记.txt")
	missingFile := filepath.Join(dir, "removed.md")
	if err := os.WriteFile(fileA, []byte("# A\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fileB, []byte("hello world"), 0o644); err != nil {
		t.Fatal(err)
	}

	app := NewApp(nil)

	t.Run("stat_files_empty_returns_non_nil_slice", func(t *testing.T) {
		got, err := app.StatFiles(nil)
		if err != nil || got == nil || len(got) != 0 {
			t.Fatalf("expected empty non-nil slice, got (%+v, %v)", got, err)
		}
		encoded, err := json.Marshal(got)
		if err != nil || string(encoded) != "[]" {
			t.Fatalf("expected JSON [], got %q (err=%v)", encoded, err)
		}
	})

	t.Run("stat_files_batch_checks_exists_modtime_size_and_skips_unsafe_or_dirs", func(t *testing.T) {
		statA, err := os.Stat(fileA)
		if err != nil {
			t.Fatal(err)
		}
		got, err := app.StatFiles([]string{
			"",
			"relative/a.md",
			`\\.\PhysicalDrive0`,
			`\\?\C:\Windows\win.ini`,
			`\\server\onlyshare`,
			subDir,
			fileA,
			missingFile,
			fileB,
		})
		if err != nil {
			t.Fatalf("StatFiles failed: %v", err)
		}
		if len(got) != 3 {
			t.Fatalf("expected 3 stat entries (a.md, removed.md, 中文 笔记.txt), got %+v", got)
		}
		if got[0].Path != fileA || !got[0].Exists || got[0].ModTime != statA.ModTime().UnixMilli() || got[0].Size != 4 {
			t.Fatalf("unexpected stat for fileA: %+v", got[0])
		}
		if got[1].Path != missingFile || got[1].Exists || got[1].ModTime != 0 || got[1].Size != 0 {
			t.Fatalf("unexpected stat for missing file: %+v", got[1])
		}
		if got[2].Path != fileB || !got[2].Exists || got[2].Size != 11 {
			t.Fatalf("unexpected stat for fileB: %+v", got[2])
		}
	})

	t.Run("stat_files_allows_valid_unc_shares_and_blocks_devices", func(t *testing.T) {
		// 校验合法 UNC 与非法/设备路径分类
		for _, valid := range []string{
			`\\fileserver\docs\note.md`,
			`//fileserver/docs/sub/中文.txt`,
			`\\192.168.1.5\share\a.md`,
		} {
			if !isValidUNCFilePath(valid) {
				t.Fatalf("expected %q to be valid UNC file path", valid)
			}
		}
		for _, invalid := range []string{
			"",
			`\\.\PhysicalDrive0`,
			`\\?\C:\Windows\win.ini`,
			`\\?\UNC\server\share\a.md`,
			`\\server`,
			`\\server\share`,
			`\\server\share\`,
			`///server/share/a.md`,
			`\\server\share\CON`,
			`\\..\share\a.md`,
			fileA,
		} {
			if isValidUNCFilePath(invalid) {
				t.Fatalf("expected %q to be rejected by isValidUNCFilePath", invalid)
			}
		}

		statA, err := os.Stat(fileA)
		if err != nil {
			t.Fatal(err)
		}
		uncOnline := filepath.Clean(`\\fileserver\docs\note.md`)
		uncMissing := filepath.Clean(`\\fileserver\docs\deleted.md`)
		uncOffline := filepath.Clean(`\\offline-host\docs\temp.md`)

		var statCalled []string
		uncApp := NewApp(nil)
		uncApp.statFileFn = func(p string) (os.FileInfo, error) {
			statCalled = append(statCalled, p)
			switch p {
			case uncOnline:
				return statA, nil
			case uncMissing:
				return nil, os.ErrNotExist
			case uncOffline:
				return nil, errors.New("network path not found")
			default:
				return nil, os.ErrNotExist
			}
		}

		got, err := uncApp.StatFiles([]string{
			uncOnline,
			uncMissing,
			uncOffline,
			`\\.\PhysicalDrive0`,
			`\\?\C:\Windows\win.ini`,
			`\\fileserver\onlyshare`,
			`\\fileserver\docs\CON`,
		})
		if err != nil {
			t.Fatalf("StatFiles(UNC) failed: %v", err)
		}
		// 非法/设备路径绝不调用底层 statFileFn。
		if len(statCalled) != 3 {
			t.Fatalf("expected statFileFn called only for 3 valid UNC paths, got %+v", statCalled)
		}
		// 在线文件返回 Exists=true，确认删除返回 Exists=false，网络错误不误判为不存在。
		if len(got) != 2 {
			t.Fatalf("expected 2 results (online + missing, omitting network error), got %+v", got)
		}
		if got[0].Path != uncOnline || !got[0].Exists || got[0].ModTime != statA.ModTime().UnixMilli() || got[0].Size != statA.Size() {
			t.Fatalf("unexpected online UNC stat: %+v", got[0])
		}
		if got[1].Path != uncMissing || got[1].Exists {
			t.Fatalf("unexpected missing UNC stat: %+v", got[1])
		}
	})

	t.Run("reveal_in_explorer_validates_local_file_and_blocks_unsafe_paths", func(t *testing.T) {
		var revealed []string
		app.revealInExplorerFn = func(cleanPath string) error {
			revealed = append(revealed, cleanPath)
			return nil
		}

		// 合法本机文件应规范化后交给系统定位回调
		if err := app.RevealInExplorer(fileA); err != nil {
			t.Fatalf("RevealInExplorer(valid) failed: %v", err)
		}
		if len(revealed) != 1 || revealed[0] != fileA {
			t.Fatalf("unexpected revealed paths: %+v", revealed)
		}

		// 非法、不存在、文件夹、UNC、设备路径必须全部拒绝且不触发系统调用
		badPaths := []string{
			"",
			"   ",
			"relative/a.md",
			`\\evil-server\share\a.md`,
			`//evil-server/share/a.md`,
			`\\.\PhysicalDrive0`,
			`\\?\C:\Windows\win.ini`,
			filepath.Join(dir, "CON"),
			missingFile,
			subDir,
		}
		for _, bad := range badPaths {
			if err := app.RevealInExplorer(bad); err == nil {
				t.Fatalf("expected RevealInExplorer(%q) to fail", bad)
			}
		}
		if len(revealed) != 1 {
			t.Fatalf("rejected paths must never invoke reveal handler, got %+v", revealed)
		}
	})
}

func TestLoadAndStoreAtomicPersistenceAndKeyValidation(t *testing.T) {
	app := NewApp(nil)
	app.dataDir = filepath.Join(t.TempDir(), "Foolscap")

	// 未写入时读取应返回空字符串且不报错
	empty, err := app.Load("drafts")
	if err != nil || empty != "" {
		t.Fatalf("expected empty string on missing key, got (%q, %v)", empty, err)
	}

	// 写入后再覆盖写入，确保原子替换正常且不残留临时文件
	firstJSON := `{"version":1,"docs":[{"name":"未命名"}]}`
	if err := app.Store("drafts", firstJSON); err != nil {
		t.Fatalf("first Store failed: %v", err)
	}
	secondJSON := `{"version":1,"docs":[{"name":"稿纸.md","dirty":true}]}`
	if err := app.Store("drafts", secondJSON); err != nil {
		t.Fatalf("second Store failed: %v", err)
	}

	loaded, err := app.Load("drafts")
	if err != nil || loaded != secondJSON {
		t.Fatalf("Load mismatch: got (%q, %v), want %q", loaded, err, secondJSON)
	}

	entries, err := os.ReadDir(app.dataDir)
	if err != nil {
		t.Fatalf("ReadDir failed: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "drafts.json" {
		t.Fatalf("expected only drafts.json in dataDir, got %+v", entries)
	}

	// 拒绝任何越界或非法键名
	invalidKeys := []string{"", "../secret", `..\secret`, "a/b", `a\b`, "drafts.json", "foo bar", "中文"}
	for _, key := range invalidKeys {
		if _, err := app.Load(key); err == nil {
			t.Fatalf("expected Load(%q) to fail", key)
		}
		if err := app.Store(key, "{}"); err == nil {
			t.Fatalf("expected Store(%q) to fail", key)
		}
	}
}

func TestOpenLinkSchemeWhitelist(t *testing.T) {
	app := NewApp(nil)
	var opened []string
	app.openBrowser = func(_ context.Context, target string) {
		opened = append(opened, target)
	}

	allowed := []string{
		"https://github.com/git-yafaya/foolscap",
		"HTTP://example.com/docs?page=1#top",
		"mailto:support@example.com?subject=Hi",
		"MAILTO:test@example.org",
	}
	for _, u := range allowed {
		if err := app.OpenLink(u); err != nil {
			t.Fatalf("expected OpenLink(%q) to succeed, got %v", u, err)
		}
	}
	if len(opened) != len(allowed) {
		t.Fatalf("expected %d opened URLs, got %d", len(allowed), len(opened))
	}

	rejected := []string{
		"",
		"javascript:alert(1)",
		"JAVASCRIPT:alert(document.cookie)",
		"file:///C:/Windows/win.ini",
		"C:\\Windows\\System32\\calc.exe",
		"cmd://run",
		"ms-settings:display",
		"data:text/html,<script>alert(1)</script>",
		"//evil.example.com/payload",
		"http://",
		"mailto:",
	}
	for _, u := range rejected {
		if err := app.OpenLink(u); err == nil {
			t.Fatalf("expected OpenLink(%q) to be rejected", u)
		}
	}
	if len(opened) != len(allowed) {
		t.Fatalf("rejected URLs must never invoke browser opener")
	}
}

func TestResolveLocalLinkValidAndSecurityChecks(t *testing.T) {
	dir := t.TempDir()
	docsDir := filepath.Join(dir, "docs")
	if err := os.MkdirAll(docsDir, 0o755); err != nil {
		t.Fatalf("MkdirAll failed: %v", err)
	}

	readmePath := filepath.Join(dir, "README.md")
	readmeENPath := filepath.Join(dir, "README_en.md")
	planPath := filepath.Join(dir, "PLAN.md")
	licensePath := filepath.Join(dir, "LICENSE")
	spacedPlusPath := filepath.Join(docsDir, "C++ 笔记.md")
	svgPath := filepath.Join(docsDir, "icon.svg")
	jpgPath := filepath.Join(docsDir, "screenshot.jpg")
	pdfPath := filepath.Join(docsDir, "manual.pdf")
	exePath := filepath.Join(docsDir, "installer.exe")
	dllPath := filepath.Join(docsDir, "plugin.dll")
	batPath := filepath.Join(docsDir, "build.bat")

	for path, body := range map[string]string{
		readmePath:     "# 稿纸\n",
		readmeENPath:   "# Foolscap\n",
		planPath:       "# 计划\n",
		licensePath:    "MIT\n",
		spacedPlusPath: "# 笔记\n",
		svgPath:        `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
		jpgPath:        "fake-jpg",
		pdfPath:        "%PDF-1.7",
		exePath:        "MZ",
		dllPath:        "MZ",
		batPath:        "@echo off\r\n",
	} {
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatalf("WriteFile(%s) failed: %v", path, err)
		}
	}

	app := NewApp(nil)

	// 1. 合法相对路径（含 #hash、?query、%20、中文、+、.. 与无后缀纯文本）
	validCases := []struct {
		name    string
		docPath string
		href    string
		want    string
	}{
		{"sibling_md", readmePath, "README_en.md", readmeENPath},
		{"with_hash_and_query", readmePath, "./PLAN.md?view=1#当前进度", planPath},
		{"encoded_utf8_space_and_plus", readmePath, "docs/C++%20%E7%AC%94%E8%AE%B0.md#sec", spacedPlusPath},
		{"parent_dir_extensionless", spacedPlusPath, "../LICENSE", licensePath},
		{"svg_xml_text_allowed", readmePath, "docs/icon.svg", svgPath},
		{"plain_text_script_allowed", readmePath, "docs/build.bat", batPath},
	}
	for _, tc := range validCases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := app.ResolveLocalLink(tc.docPath, tc.href)
			if err != nil {
				t.Fatalf("ResolveLocalLink(%q, %q) failed: %v", tc.docPath, tc.href, err)
			}
			if got != tc.want {
				t.Fatalf("ResolveLocalLink(%q, %q) = %q, want %q", tc.docPath, tc.href, got, tc.want)
			}
		})
	}

	// 2. 合法本地 file:// URI（含 file:/// 与 file://localhost/，即使当前文档未保存也可解析）
	toFileURI := func(host, absPath string) string {
		slashed := filepath.ToSlash(absPath)
		if !strings.HasPrefix(slashed, "/") {
			slashed = "/" + slashed
		}
		segments := strings.Split(slashed, "/")
		for i, seg := range segments {
			if i == 1 && len(seg) == 2 && isASCIILetter(seg[0]) && seg[1] == ':' {
				continue
			}
			segments[i] = url.PathEscape(seg)
		}
		return "file://" + host + strings.Join(segments, "/")
	}

	for _, uri := range []string{
		toFileURI("", spacedPlusPath) + "#top",
		toFileURI("localhost", readmeENPath),
	} {
		got, err := app.ResolveLocalLink("", uri)
		if err != nil {
			t.Fatalf("ResolveLocalLink('', %q) failed: %v", uri, err)
		}
		if got != spacedPlusPath && got != readmeENPath {
			t.Fatalf("unexpected resolved file URI: %q", got)
		}
	}

	// 3. 安全拦截与清晰中文错误提示
	errorCases := []struct {
		name        string
		docPath     string
		href        string
		wantContain string
	}{
		{"empty_href", readmePath, "   ", "为空"},
		{"hash_only", readmePath, "#section", "本地文件"},
		{"unsaved_doc_relative", "", "README_en.md", "先保存"},
		{"relative_doc_path", "relative/README.md", "README_en.md", "先保存"},
		{"http_scheme", readmePath, "https://github.com/git-yafaya/foolscap", "协议"},
		{"mailto_scheme", readmePath, "mailto:test@example.com", "协议"},
		{"javascript_scheme", readmePath, "javascript:alert(1)", "协议"},
		{"data_scheme", readmePath, "data:text/plain,hello", "协议"},
		{"ftp_scheme", readmePath, "ftp://example.com/a.txt", "协议"},
		{"unc_backslash", readmePath, `\\evil-server\share\a.md`, "网络共享"},
		{"unc_slash", readmePath, `//evil-server/share/a.md`, "网络共享"},
		{"unc_encoded", readmePath, `%5c%5cevil-server%5cshare%5ca.md`, "网络共享"},
		{"device_dot", readmePath, `\\.\PhysicalDrive0`, "网络共享"},
		{"device_question", readmePath, `\\?\C:\Windows\win.ini`, "网络共享"},
		{"file_unc_host", readmePath, "file://evil-server/share/a.md", "网络共享"},
		{"file_ip_host", readmePath, "file://127.0.0.1/c$/a.md", "网络共享"},
		{"file_four_slashes", readmePath, "file:////evil-server/share/a.md", "网络共享"},
		{"file_encoded_unc", readmePath, "file:///%5c%5cevil-server%5cshare%5ca.md", "网络共享"},
		{"file_opaque", readmePath, "file:README_en.md", "协议"},
		{"reserved_device_name", readmePath, "CON", "网络共享"},
		{"reserved_device_with_ext", readmePath, "docs/NUL.txt", "网络共享"},
		{"drive_relative_rejected", readmePath, "C:relative.md", "协议"},
		{"root_slash_rejected", readmePath, "/etc/passwd", "网络共享"},
		{"missing_file", readmePath, "does-not-exist.md", "不存在"},
		{"directory_link", readmePath, "docs", "文件夹"},
		{"exe_blocked", readmePath, "docs/installer.exe", "可执行程序"},
		{"dll_blocked", readmePath, "docs/plugin.dll", "可执行程序"},
		{"jpg_blocked", readmePath, "docs/screenshot.jpg", "图片或二进制"},
		{"pdf_blocked", readmePath, "docs/manual.pdf", "图片或二进制"},
	}
	for _, tc := range errorCases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := app.ResolveLocalLink(tc.docPath, tc.href)
			if err == nil {
				t.Fatalf("ResolveLocalLink(%q, %q) unexpectedly succeeded with %q", tc.docPath, tc.href, got)
			}
			if !strings.Contains(err.Error(), tc.wantContain) {
				t.Fatalf("ResolveLocalLink(%q, %q) error = %q, want substring %q", tc.docPath, tc.href, err.Error(), tc.wantContain)
			}
		})
	}
}

func TestReadLocalImageValidatesFormatAndBlocksNonImages(t *testing.T) {
	dir := t.TempDir()
	imgDir := filepath.Join(dir, "assets")
	if err := os.MkdirAll(imgDir, 0o755); err != nil {
		t.Fatalf("MkdirAll failed: %v", err)
	}
	docPath := filepath.Join(dir, "README.md")
	if err := os.WriteFile(docPath, []byte("# 标题\n"), 0o644); err != nil {
		t.Fatalf("WriteFile doc failed: %v", err)
	}

	// 1x1 合法 PNG 原始字节
	pngBytes, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
	if err != nil {
		t.Fatalf("DecodeString failed: %v", err)
	}
	pngPath := filepath.Join(imgDir, "示例 图.png")
	if err := os.WriteFile(pngPath, pngBytes, 0o644); err != nil {
		t.Fatalf("WriteFile png failed: %v", err)
	}

	svgContent := []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`)
	if err := os.WriteFile(filepath.Join(imgDir, "icon.svg"), svgContent, 0o644); err != nil {
		t.Fatalf("WriteFile svg failed: %v", err)
	}

	// 伪造后缀：内容是纯文本但扩展名改为 .png 和 .svg
	if err := os.WriteFile(filepath.Join(imgDir, "fake.png"), []byte("not a png file at all"), 0o644); err != nil {
		t.Fatalf("WriteFile fake.png failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(imgDir, "fake.svg"), []byte("<html><body>not svg</body></html>"), 0o644); err != nil {
		t.Fatalf("WriteFile fake.svg failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(imgDir, "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatalf("WriteFile secret.txt failed: %v", err)
	}

	app := NewApp(nil)

	// 支持 URL 编码的中文与空格文件名，以及 ?query 与 #hash
	gotPNG, err := app.ReadLocalImage(docPath, "assets/%E7%A4%BA%E4%BE%8B%20%E5%9B%BE.png?raw=1#pic")
	if err != nil {
		t.Fatalf("ReadLocalImage PNG failed: %v", err)
	}
	if !strings.HasPrefix(gotPNG, "data:image/png;base64,") {
		t.Fatalf("unexpected PNG data URL prefix: %s", gotPNG)
	}

	gotSVG, err := app.ReadLocalImage(docPath, "./assets/icon.svg")
	if err != nil {
		t.Fatalf("ReadLocalImage SVG failed: %v", err)
	}
	if !strings.HasPrefix(gotSVG, "data:image/svg+xml;base64,") {
		t.Fatalf("unexpected SVG data URL prefix: %s", gotSVG)
	}

	// 各类非法请求必须全部拒绝
	badInputs := [][2]string{
		{"", "assets/icon.svg"},
		{"relative/README.md", "assets/icon.svg"},
		{docPath, ""},
		{docPath, "https://example.com/a.png"},
		{docPath, "file:///C:/a.png"},
		{docPath, "//server/share/a.png"},
		{docPath, `\\server\share\a.png`},
		{docPath, "/assets/icon.svg"},
		{docPath, pngPath},
		{docPath, "assets/secret.txt"},
		{docPath, "assets/fake.png"},
		{docPath, "assets/fake.svg"},
		{docPath, "assets"},
	}
	for _, pair := range badInputs {
		if dataURL, err := app.ReadLocalImage(pair[0], pair[1]); err == nil {
			t.Fatalf("expected ReadLocalImage(%q, %q) to fail, got %q", pair[0], pair[1], dataURL)
		}
	}
}

func TestResolveCLIPathsAndConsumeStartupFiles(t *testing.T) {
	dir := t.TempDir()
	chineseSpaceFile := filepath.Join(dir, "我的 稿纸.md")
	content := []byte("# 你好，稿纸\n")
	if err := os.WriteFile(chineseSpaceFile, content, 0o644); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}

	args := []string{
		"--flag-ignored",
		"-v",
		"我的 稿纸.md",
		chineseSpaceFile, // 重复路径应自动去重
		"",
	}
	resolved := ResolveCLIPaths(args, dir)
	if len(resolved) != 1 || resolved[0] != chineseSpaceFile {
		t.Fatalf("unexpected resolved CLI paths: %+v, want [%s]", resolved, chineseSpaceFile)
	}

	app := NewApp(resolved)
	payloads, err := app.ConsumeStartupFiles()
	if err != nil {
		t.Fatalf("ConsumeStartupFiles failed: %v", err)
	}
	if len(payloads) != 1 || payloads[0].Path != chineseSpaceFile || !bytes.Equal(payloads[0].Bytes, content) {
		t.Fatalf("unexpected startup payloads: %+v", payloads)
	}

	// 第二次消费应返回空切片，且前端已标记为就绪
	second, err := app.ConsumeStartupFiles()
	if err != nil || second == nil || len(second) != 0 {
		t.Fatalf("expected empty non-nil slice on second ConsumeStartupFiles, got (%+v, %v)", second, err)
	}
}

func TestBeforeCloseConfirmCloseAndSecondInstanceQueue(t *testing.T) {
	dir := t.TempDir()
	firstFile := filepath.Join(dir, "a.txt")
	secondFile := filepath.Join(dir, "b 空格.txt")
	if err := os.WriteFile(firstFile, []byte("A"), 0o644); err != nil {
		t.Fatalf("WriteFile a failed: %v", err)
	}
	if err := os.WriteFile(secondFile, []byte("B"), 0o644); err != nil {
		t.Fatalf("WriteFile b failed: %v", err)
	}

	app := NewApp([]string{firstFile})

	// 前端就绪前允许直接关闭，且第二个实例传入的路径并入启动队列
	if app.BeforeClose(nil) {
		t.Fatalf("expected BeforeClose=false before frontend is ready")
	}
	app.OnSecondInstanceLaunch(options.SecondInstanceData{
		Args:             []string{"--flag", "b 空格.txt", "a.txt"},
		WorkingDirectory: dir,
	})

	startup, err := app.ConsumeStartupFiles()
	if err != nil {
		t.Fatalf("ConsumeStartupFiles failed: %v", err)
	}
	if len(startup) != 2 || startup[0].Path != firstFile || startup[1].Path != secondFile {
		t.Fatalf("unexpected merged startup files: %+v", startup)
	}

	// 前端就绪后拦截关闭，直到 ConfirmClose 放行
	if !app.BeforeClose(nil) {
		t.Fatalf("expected BeforeClose=true when frontendReady and !allowClose")
	}
	app.ConfirmClose()
	if app.BeforeClose(nil) {
		t.Fatalf("expected BeforeClose=false after ConfirmClose")
	}
}

func TestReadLocalImageSupportsAVIFAndBuildAssetsExist(t *testing.T) {
	dir := t.TempDir()
	docPath := filepath.Join(dir, "note.md")
	if err := os.WriteFile(docPath, []byte("# doc"), 0o644); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}

	// 最小合法 AVIF ftyp 头（0x00000018 + "ftypavif" + minor version + compatible brands）
	avifBytes := []byte{
		0x00, 0x00, 0x00, 0x18,
		'f', 't', 'y', 'p',
		'a', 'v', 'i', 'f',
		0x00, 0x00, 0x00, 0x00,
		'a', 'v', 'i', 'f',
		'm', 'i', 'f', '1',
	}
	if err := os.WriteFile(filepath.Join(dir, "sample.avif"), avifBytes, 0o644); err != nil {
		t.Fatalf("WriteFile avif failed: %v", err)
	}

	app := NewApp(nil)
	// 默认未绑定窗口上下文时调用合法 OpenLink 不应 panic
	if err := app.OpenLink("https://example.com"); err != nil {
		t.Fatalf("OpenLink without ctx failed: %v", err)
	}

	dataURL, err := app.ReadLocalImage(docPath, "sample.avif")
	if err != nil || !strings.HasPrefix(dataURL, "data:image/avif;base64,") {
		t.Fatalf("ReadLocalImage AVIF failed: url=%q err=%v", dataURL, err)
	}

	repoRoot := filepath.Join("..", "..")

	// 校验图标尺寸为 1024x1024 且打包配置齐全
	iconFile, err := os.Open(filepath.Join(repoRoot, "build", "appicon.png"))
	if err != nil {
		t.Fatalf("missing build/appicon.png: %v", err)
	}
	defer iconFile.Close()
	cfg, err := png.DecodeConfig(iconFile)
	if err != nil {
		t.Fatalf("invalid build/appicon.png: %v", err)
	}
	if cfg.Width != 1024 || cfg.Height != 1024 {
		t.Fatalf("expected 1024x1024 appicon.png, got %dx%d", cfg.Width, cfg.Height)
	}

	for _, required := range []string{
		"wails.json",
		"main.go",
		"frontend/assets_embed.go",
		"frontend/assets_stub.go",
		"build/windows/icon.ico",
		"build/windows/info.json",
		"build/windows/wails.exe.manifest",
		"build/windows/build_installer.ps1",
		"cmd/installer/main_windows.go",
		"cmd/uninstaller/main_windows.go",
	} {
		full := filepath.Join(repoRoot, filepath.FromSlash(required))
		if _, err := os.Stat(full); err != nil {
			t.Fatalf("required packaging file %s missing: %v", required, err)
		}
	}

	// 验证安装包构建脚本开启 embedpayload、支持可选 3 阶段 Authenticode 签名并自动清理暂存文件
	scriptBytes, err := os.ReadFile(filepath.Join(repoRoot, "build", "windows", "build_installer.ps1"))
	if err != nil {
		t.Fatalf("read build_installer.ps1 failed: %v", err)
	}
	scriptText := string(scriptBytes)
	for _, token := range []string{
		"embedpayload",
		"finally",
		"SignThumbprint",
		"SignPfxPath",
		"SignPfxPassword",
		"TimestampUrl",
		"Invoke-AuthenticodeSign",
	} {
		if !strings.Contains(scriptText, token) {
			t.Fatalf("build_installer.ps1 missing expected token %q", token)
		}
	}
}
