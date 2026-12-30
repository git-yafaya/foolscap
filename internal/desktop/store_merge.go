// 本文件实现跨进程互斥锁保护下的偏好设置安全读取与增量合并、草稿安全读取与损坏备份，以及红笔标注的按条目原子补丁写入。
package desktop

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"foolscap/internal/setup"
)

const (
	annotationsFileName            = "annotations.json"
	annotationsCorruptPrefix       = "annotations.corrupt-"
	preferencesCorruptPrefix       = "preferences.corrupt-"
	draftsStoreKey                 = "drafts"
	cleanDraftsDocJSON             = `{"docs":[],"active":-1}`
	annotationsStoreVersion        = 1
	storeStatusOK                  = "ok"
	storeStatusMissing             = "missing"
	storeStatusCorruptBackup       = "corrupt_backed_up"
	annotationsStatusOK            = storeStatusOK
	annotationsStatusMissing       = storeStatusMissing
	annotationsStatusCorruptBackup = storeStatusCorruptBackup
	corruptBackupTimeFormat        = "20060102-150405"
	maxCorruptBackupAttempts       = 1000
	maxRecentFiles                 = 10

	prefPatchRecentAdd   = "__recentAdd"
	prefPatchRecentRem   = "__recentRemove"
	prefPatchKeybindings = "__keybindingsPatch"
)

// AnnotationsLoadResult 描述红笔标注存储文件的读取结果、损坏备份路径及按路径索引的标注列表。
type AnnotationsLoadResult struct {
	Status     string                       `json:"status"`
	BackupPath string                       `json:"backupPath,omitempty"`
	Files      map[string][]json.RawMessage `json:"files"`
}

// PreferencesLoadResult 描述偏好设置文件的读取结果、损坏备份路径及顶层键值表。
type PreferencesLoadResult struct {
	Status     string                     `json:"status"`
	BackupPath string                     `json:"backupPath,omitempty"`
	Data       map[string]json.RawMessage `json:"data"`
}

// DraftsLoadResult 描述草稿存储文件的读取结果、损坏备份路径及原始 JSON 文本。
type DraftsLoadResult struct {
	Status     string `json:"status"`
	BackupPath string `json:"backupPath,omitempty"`
	Raw        string `json:"raw"`
}

type annotationsFileDoc struct {
	Version int                          `json:"version"`
	Files   map[string][]json.RawMessage `json:"files"`
}

type annotationItemPatch struct {
	Upserts    []json.RawMessage `json:"upserts"`
	DeletedIds []string          `json:"deletedIds"`
}

type annotationsPatchRequest struct {
	Updates     map[string][]json.RawMessage   `json:"updates"`
	Deletes     []string                       `json:"deletes"`
	ItemPatches map[string]annotationItemPatch `json:"itemPatches"`
}

type annotationSortMeta struct {
	ID        string  `json:"id"`
	From      float64 `json:"from"`
	To        float64 `json:"to"`
	CreatedAt float64 `json:"createdAt"`
}

// withCrossProcessStoreLock 先获取进程内互斥锁再获取 Windows 跨进程命名互斥体，串行化多窗口对共享 JSON 文件的读写合并。
func (a *App) withCrossProcessStoreLock(fn func() error) error {
	a.storeMu.Lock()
	defer a.storeMu.Unlock()

	mutexName := a.storeLockMutexName
	if mutexName == "" {
		mutexName = setup.StoreLockMutex
	}
	return withCrossProcessStoreMutexOS(mutexName, fn)
}

// LoadPreferencesStore 安全读取 preferences.json：缺失返回 missing，I/O 失败原样报错，损坏时先完整备份再重建干净对象。
func (a *App) LoadPreferencesStore() (*PreferencesLoadResult, error) {
	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return nil, err
	}
	prefPath := filepath.Join(baseDir, preferencesFileName)

	var result *PreferencesLoadResult
	err = a.withCrossProcessStoreLock(func() error {
		raw, readErr := os.ReadFile(prefPath)
		if readErr != nil {
			if os.IsNotExist(readErr) {
				result = &PreferencesLoadResult{
					Status: storeStatusMissing,
					Data:   map[string]json.RawMessage{},
				}
				return nil
			}
			return errors.New("无法读取偏好设置文件。")
		}

		data, parseErr := parseJSONObjectMap(raw)
		if parseErr == nil {
			result = &PreferencesLoadResult{
				Status: storeStatusOK,
				Data:   data,
			}
			return nil
		}

		backupPath, backupErr := a.backupCorruptFile(baseDir, preferencesCorruptPrefix, raw)
		if backupErr != nil {
			return errors.New("偏好设置文件已损坏且备份失败，原文件未受改动。")
		}
		if _, writeErr := writeFileAtomic(prefPath, []byte("{}")); writeErr != nil {
			return errors.New("无法重建偏好设置文件，损坏副本已保留。")
		}

		result = &PreferencesLoadResult{
			Status:     storeStatusCorruptBackup,
			BackupPath: backupPath,
			Data:       map[string]json.RawMessage{},
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	a.syncWindowTabModeProp()
	return result, nil
}

// LoadDraftsStore 安全读取 drafts 或 drafts_* 草稿文件：缺失返回 missing，I/O 失败不触碰原文件，损坏时先备份再返回状态。
func (a *App) LoadDraftsStore(key string) (*DraftsLoadResult, error) {
	if !isValidDraftsStoreKey(key) {
		return nil, errors.New(errInvalidKey)
	}
	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return nil, err
	}
	draftPath := filepath.Join(baseDir, key+".json")

	var result *DraftsLoadResult
	err = a.withCrossProcessStoreLock(func() error {
		raw, readErr := os.ReadFile(draftPath)
		if readErr != nil {
			if os.IsNotExist(readErr) {
				result = &DraftsLoadResult{
					Status: storeStatusMissing,
					Raw:    "",
				}
				return nil
			}
			return errors.New("无法读取草稿文件。")
		}

		if parseErr := parseDraftsDocument(raw); parseErr == nil {
			result = &DraftsLoadResult{
				Status: storeStatusOK,
				Raw:    string(raw),
			}
			return nil
		}

		backupPath, backupErr := a.backupCorruptFile(baseDir, key+".corrupt-", raw)
		if backupErr != nil {
			return errors.New("草稿文件已损坏且备份失败，原文件未受改动。")
		}
		if _, writeErr := writeFileAtomic(draftPath, []byte(cleanDraftsDocJSON)); writeErr != nil {
			return errors.New("无法重建草稿文件，损坏副本已保留。")
		}

		result = &DraftsLoadResult{
			Status:     storeStatusCorruptBackup,
			BackupPath: backupPath,
			Raw:        "",
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// PatchPreferences 在跨进程互斥锁保护下增量合并顶层偏好键、最近打开增删与逐命令快捷键补丁；旧文件损坏时先备份再合并。
func (a *App) PatchPreferences(patchJSON string) (string, error) {
	patchMap, err := parseJSONObjectMap([]byte(patchJSON))
	if err != nil {
		return "", errors.New("偏好设置补丁格式无效。")
	}

	var (
		hasRecentAdd bool
		recentAddVal string
		hasRecentRem bool
		recentRemVal string
		hasKBPatch   bool
		kbPatchMap   map[string]json.RawMessage
	)

	if rawAdd, ok := patchMap[prefPatchRecentAdd]; ok {
		if err := json.Unmarshal(rawAdd, &recentAddVal); err != nil {
			return "", errors.New("偏好设置补丁格式无效。")
		}
		hasRecentAdd = true
	}
	if rawRem, ok := patchMap[prefPatchRecentRem]; ok {
		if err := json.Unmarshal(rawRem, &recentRemVal); err != nil {
			return "", errors.New("偏好设置补丁格式无效。")
		}
		hasRecentRem = true
	}
	if rawKB, ok := patchMap[prefPatchKeybindings]; ok {
		parsedKB, kbErr := parseJSONObjectMap(rawKB)
		if kbErr != nil {
			return "", errors.New("偏好设置补丁格式无效。")
		}
		for _, v := range parsedKB {
			trimmed := bytes.TrimSpace(v)
			if bytes.Equal(trimmed, []byte("null")) {
				continue
			}
			var binding string
			if err := json.Unmarshal(trimmed, &binding); err != nil {
				return "", errors.New("偏好设置补丁格式无效。")
			}
		}
		kbPatchMap = parsedKB
		hasKBPatch = true
	}

	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return "", err
	}
	prefPath := filepath.Join(baseDir, preferencesFileName)

	var mergedBytes []byte
	err = a.withCrossProcessStoreLock(func() error {
		merged := map[string]json.RawMessage{}
		corruptBackedUp := false
		raw, readErr := os.ReadFile(prefPath)
		if readErr != nil {
			if !os.IsNotExist(readErr) {
				return errors.New("无法读取偏好设置文件。")
			}
		} else if existing, parseErr := parseJSONObjectMap(raw); parseErr == nil {
			merged = existing
		} else {
			// 原偏好设置文件损坏时必须先完整备份，备份失败则拒绝覆盖。
			if _, backupErr := a.backupCorruptFile(baseDir, preferencesCorruptPrefix, raw); backupErr != nil {
				return errors.New("偏好设置文件已损坏且备份失败，原文件未受改动。")
			}
			corruptBackedUp = true
		}

		for k, v := range patchMap {
			if k == prefPatchRecentAdd || k == prefPatchRecentRem || k == prefPatchKeybindings {
				continue
			}
			merged[k] = v
		}
		delete(merged, prefPatchRecentAdd)
		delete(merged, prefPatchRecentRem)
		delete(merged, prefPatchKeybindings)

		if hasRecentRem || hasRecentAdd {
			recentList := extractRecentFilesList(merged["recentFiles"])
			if hasRecentRem {
				recentList = removeRecentFilePath(recentList, recentRemVal)
			}
			if hasRecentAdd {
				recentList = addRecentFilePath(recentList, recentAddVal)
			}
			encodedRecent, marshalErr := json.Marshal(recentList)
			if marshalErr != nil {
				return errors.New("无法序列化最近打开列表。")
			}
			merged["recentFiles"] = encodedRecent
		}

		if hasKBPatch {
			kbMerged := map[string]json.RawMessage{}
			if existingKB, kbErr := parseJSONObjectMap(merged["keybindings"]); kbErr == nil {
				kbMerged = existingKB
			}
			for cmdID, rawVal := range kbPatchMap {
				trimmed := bytes.TrimSpace(rawVal)
				if bytes.Equal(trimmed, []byte("null")) {
					delete(kbMerged, cmdID)
				} else {
					kbMerged[cmdID] = trimmed
				}
			}
			encodedKB, marshalErr := json.Marshal(kbMerged)
			if marshalErr != nil {
				return errors.New("无法序列化快捷键设置。")
			}
			merged["keybindings"] = encodedKB
		}

		encoded, marshalErr := json.Marshal(merged)
		if marshalErr != nil {
			return errors.New("无法序列化偏好设置。")
		}
		if len(patchMap) > 0 || os.IsNotExist(readErr) || corruptBackedUp {
			if mkErr := os.MkdirAll(filepath.Dir(prefPath), 0o755); mkErr != nil {
				return errors.New("无法创建应用数据目录。")
			}
			if _, writeErr := writeFileAtomic(prefPath, encoded); writeErr != nil {
				return errors.New("无法保存偏好设置，磁盘空间可能不足。")
			}
		}
		mergedBytes = encoded
		return nil
	})
	if err != nil {
		return "", err
	}
	a.syncWindowTabModeProp()
	return string(mergedBytes), nil
}

// LoadAnnotationsStore 安全读取 annotations.json：缺失返回 missing，I/O 失败原样报错，损坏时先完整备份再重建干净存储。
func (a *App) LoadAnnotationsStore() (*AnnotationsLoadResult, error) {
	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return nil, err
	}
	annPath := filepath.Join(baseDir, annotationsFileName)

	var result *AnnotationsLoadResult
	err = a.withCrossProcessStoreLock(func() error {
		raw, readErr := os.ReadFile(annPath)
		if readErr != nil {
			if os.IsNotExist(readErr) {
				result = &AnnotationsLoadResult{
					Status: annotationsStatusMissing,
					Files:  map[string][]json.RawMessage{},
				}
				return nil
			}
			return errors.New("无法读取红笔标注文件。")
		}

		files, parseErr := parseAnnotationsDocument(raw)
		if parseErr == nil {
			result = &AnnotationsLoadResult{
				Status: annotationsStatusOK,
				Files:  files,
			}
			return nil
		}

		// 必须先将损坏原件落盘备份成功，才允许用干净的空标注结构替换 annotations.json。
		backupPath, backupErr := a.backupCorruptFile(baseDir, annotationsCorruptPrefix, raw)
		if backupErr != nil {
			return errors.New("红笔标注文件已损坏且备份失败，原文件未受改动。")
		}

		cleanDoc, marshalErr := json.Marshal(annotationsFileDoc{
			Version: annotationsStoreVersion,
			Files:   map[string][]json.RawMessage{},
		})
		if marshalErr != nil {
			return errors.New("无法初始化红笔标注文件。")
		}
		if _, writeErr := writeFileAtomic(annPath, cleanDoc); writeErr != nil {
			return errors.New("无法重建红笔标注文件，损坏副本已保留。")
		}

		result = &AnnotationsLoadResult{
			Status:     annotationsStatusCorruptBackup,
			BackupPath: backupPath,
			Files:      map[string][]json.RawMessage{},
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// PatchAnnotationsStore 在跨进程互斥锁保护下执行按路径更新/删除与按标注 ID 合并（itemPatches）；原文件不可读或损坏时拒绝覆盖。
func (a *App) PatchAnnotationsStore(patchJSON string) error {
	trimmed := bytes.TrimSpace([]byte(patchJSON))
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("红笔标注补丁格式无效。")
	}
	var patch annotationsPatchRequest
	if err := json.Unmarshal(trimmed, &patch); err != nil {
		return errors.New("红笔标注补丁格式无效。")
	}

	hasItemWork := false
	for key, itemPatch := range patch.ItemPatches {
		if strings.TrimSpace(key) == "" {
			continue
		}
		for _, rawItem := range itemPatch.Upserts {
			if _, objErr := parseJSONObjectMap(rawItem); objErr != nil {
				return errors.New("红笔标注补丁格式无效。")
			}
		}
		if len(itemPatch.Upserts) > 0 || len(itemPatch.DeletedIds) > 0 {
			hasItemWork = true
		}
	}
	if len(patch.Updates) == 0 && len(patch.Deletes) == 0 && !hasItemWork {
		return nil
	}

	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return err
	}
	annPath := filepath.Join(baseDir, annotationsFileName)

	return a.withCrossProcessStoreLock(func() error {
		files := map[string][]json.RawMessage{}
		raw, readErr := os.ReadFile(annPath)
		if readErr != nil {
			if !os.IsNotExist(readErr) {
				return errors.New("无法读取红笔标注文件，为保护原有标注已中止保存。")
			}
		} else {
			parsed, parseErr := parseAnnotationsDocument(raw)
			if parseErr != nil {
				// 未经 LoadAnnotationsStore 备份的损坏文件绝不允许直接覆盖，避免静默清空历史标注。
				return errors.New("红笔标注文件格式损坏，为避免覆盖原文件已中止保存。")
			}
			files = parsed
		}

		for _, key := range patch.Deletes {
			delete(files, key)
		}
		for key, list := range patch.Updates {
			if strings.TrimSpace(key) == "" {
				continue
			}
			if len(list) == 0 {
				delete(files, key)
			} else {
				files[key] = list
			}
		}
		for key, itemPatch := range patch.ItemPatches {
			if strings.TrimSpace(key) == "" || (len(itemPatch.Upserts) == 0 && len(itemPatch.DeletedIds) == 0) {
				continue
			}
			merged := mergeAnnotationItems(files[key], itemPatch)
			if len(merged) == 0 {
				delete(files, key)
			} else {
				files[key] = merged
			}
		}

		encoded, marshalErr := json.Marshal(annotationsFileDoc{
			Version: annotationsStoreVersion,
			Files:   files,
		})
		if marshalErr != nil {
			return errors.New("无法序列化红笔标注数据。")
		}
		if mkErr := os.MkdirAll(filepath.Dir(annPath), 0o755); mkErr != nil {
			return errors.New("无法创建应用数据目录。")
		}
		if _, writeErr := writeFileAtomic(annPath, encoded); writeErr != nil {
			return errors.New("无法保存红笔标注，磁盘空间可能不足。")
		}
		return nil
	})
}

// mergeAnnotationItems 按标注 ID 合并同一文件的已有磁盘条目与当前窗口增改删增量，并按 from 位置稳定排序。
func mergeAnnotationItems(existing []json.RawMessage, patch annotationItemPatch) []json.RawMessage {
	deleted := make(map[string]bool, len(patch.DeletedIds))
	for _, id := range patch.DeletedIds {
		trimmed := strings.TrimSpace(id)
		if trimmed != "" {
			deleted[trimmed] = true
		}
	}

	type mergedEntry struct {
		meta annotationSortMeta
		raw  json.RawMessage
	}

	entries := make([]mergedEntry, 0, len(existing)+len(patch.Upserts))
	indexByID := make(map[string]int, len(existing)+len(patch.Upserts))

	for _, rawItem := range existing {
		meta := parseAnnotationSortMeta(rawItem)
		if meta.ID != "" && deleted[meta.ID] {
			continue
		}
		if meta.ID != "" {
			if idx, exists := indexByID[meta.ID]; exists {
				entries[idx] = mergedEntry{meta: meta, raw: rawItem}
				continue
			}
			indexByID[meta.ID] = len(entries)
		}
		entries = append(entries, mergedEntry{meta: meta, raw: rawItem})
	}

	for _, rawUpsert := range patch.Upserts {
		trimmed := json.RawMessage(bytes.TrimSpace(rawUpsert))
		meta := parseAnnotationSortMeta(trimmed)
		if meta.ID != "" {
			if idx, exists := indexByID[meta.ID]; exists {
				entries[idx] = mergedEntry{meta: meta, raw: trimmed}
				continue
			}
			indexByID[meta.ID] = len(entries)
		}
		entries = append(entries, mergedEntry{meta: meta, raw: trimmed})
	}

	sort.SliceStable(entries, func(i, j int) bool {
		a, b := entries[i].meta, entries[j].meta
		if a.From != b.From {
			return a.From < b.From
		}
		if a.To != b.To {
			return a.To < b.To
		}
		return a.CreatedAt < b.CreatedAt
	})

	out := make([]json.RawMessage, len(entries))
	for i, e := range entries {
		out[i] = e.raw
	}
	return out
}

func parseAnnotationSortMeta(raw json.RawMessage) annotationSortMeta {
	var meta annotationSortMeta
	_ = json.Unmarshal(raw, &meta)
	meta.ID = strings.TrimSpace(meta.ID)
	return meta
}

func (a *App) backupCorruptFile(baseDir string, prefix string, raw []byte) (string, error) {
	now := a.storeNow()
	if a.createBackupFileFn != nil {
		return a.createBackupFileFn(baseDir, raw, now)
	}
	return writeCorruptBackupFileWithPrefix(baseDir, prefix, raw, now)
}

// writeCorruptBackupFile 使用独占新建标志把损坏原件原样备份为 annotations.corrupt-<时间戳>.json，冲突时自动追加序号。
func writeCorruptBackupFile(baseDir string, raw []byte, now time.Time) (string, error) {
	return writeCorruptBackupFileWithPrefix(baseDir, annotationsCorruptPrefix, raw, now)
}

// writeCorruptBackupFileWithPrefix 使用独占新建标志与 Sync 将损坏原件原样备份为 <prefix><时间戳>.json，冲突时自动追加序号。
func writeCorruptBackupFileWithPrefix(baseDir string, prefix string, raw []byte, now time.Time) (string, error) {
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return "", err
	}
	stamp := now.Format(corruptBackupTimeFormat)
	for seq := 0; seq < maxCorruptBackupAttempts; seq++ {
		name := fmt.Sprintf("%s%s.json", prefix, stamp)
		if seq > 0 {
			name = fmt.Sprintf("%s%s-%d.json", prefix, stamp, seq)
		}
		candidate := filepath.Join(baseDir, name)
		f, err := os.OpenFile(candidate, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			if os.IsExist(err) {
				continue
			}
			return "", err
		}
		if len(raw) > 0 {
			if _, writeErr := f.Write(raw); writeErr != nil {
				_ = f.Close()
				_ = os.Remove(candidate)
				return "", writeErr
			}
		}
		if syncErr := f.Sync(); syncErr != nil {
			_ = f.Close()
			_ = os.Remove(candidate)
			return "", syncErr
		}
		if closeErr := f.Close(); closeErr != nil {
			_ = os.Remove(candidate)
			return "", closeErr
		}
		return candidate, nil
	}
	return "", errors.New("无法分配损坏备份文件名。")
}

func isValidDraftsStoreKey(key string) bool {
	if !validStoreKeyPattern.MatchString(key) {
		return false
	}
	return key == draftsStoreKey || strings.HasPrefix(key, orphanDraftPrefix)
}

func parseDraftsDocument(raw []byte) error {
	top, err := parseJSONObjectMap(raw)
	if err != nil {
		return err
	}
	if rawDocs, hasDocs := top["docs"]; hasDocs {
		trimmed := bytes.TrimSpace(rawDocs)
		if len(trimmed) == 0 || trimmed[0] != '[' {
			return errors.New("invalid drafts docs field")
		}
		var docs []json.RawMessage
		if err := json.Unmarshal(trimmed, &docs); err != nil || docs == nil {
			return errors.New("invalid drafts docs field")
		}
	}
	return nil
}

func extractRecentFilesList(raw json.RawMessage) []string {
	if len(bytes.TrimSpace(raw)) == 0 {
		return []string{}
	}
	var items []string
	if err := json.Unmarshal(raw, &items); err != nil || items == nil {
		return []string{}
	}
	clean := make([]string, 0, len(items))
	for _, item := range items {
		if trimmed := strings.TrimSpace(item); trimmed != "" {
			clean = append(clean, trimmed)
		}
	}
	return clean
}

func addRecentFilePath(existing []string, filePath string) []string {
	trimmed := strings.TrimSpace(filePath)
	if trimmed == "" {
		return existing
	}
	targetKey := normalizeRecentPathKey(trimmed)
	next := make([]string, 0, min(len(existing)+1, maxRecentFiles))
	next = append(next, trimmed)
	for _, item := range existing {
		if normalizeRecentPathKey(item) == targetKey {
			continue
		}
		next = append(next, item)
		if len(next) >= maxRecentFiles {
			break
		}
	}
	return next
}

func removeRecentFilePath(existing []string, filePath string) []string {
	trimmed := strings.TrimSpace(filePath)
	if trimmed == "" {
		return existing
	}
	targetKey := normalizeRecentPathKey(trimmed)
	next := make([]string, 0, len(existing))
	for _, item := range existing {
		if normalizeRecentPathKey(item) == targetKey {
			continue
		}
		next = append(next, item)
	}
	return next
}

// normalizeRecentPathKey 规范化最近打开路径键：Windows 盘符与 UNC 路径统一反斜杠并忽略大小写，其他路径保持原样。
func normalizeRecentPathKey(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	if isWindowsDriveAbsPath(trimmed) || isValidUNCFilePath(trimmed) {
		return strings.ToLower(strings.ReplaceAll(trimmed, "/", `\`))
	}
	return trimmed
}

// parseJSONObjectMap 严格校验输入为 JSON 对象（拒绝 null、数组与标量），并保留各字段原始 JSON 字节。
func parseJSONObjectMap(raw []byte) (map[string]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, errors.New("invalid json object")
	}
	var out map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &out); err != nil || out == nil {
		return nil, errors.New("invalid json object")
	}
	return out, nil
}

// parseAnnotationsDocument 校验 annotations.json 顶层结构与每个路径对应的标注数组，拦截空文件、非对象及坏字段。
func parseAnnotationsDocument(raw []byte) (map[string][]json.RawMessage, error) {
	top, err := parseJSONObjectMap(raw)
	if err != nil {
		return nil, err
	}
	if rawVersion, hasVersion := top["version"]; hasVersion {
		var version int
		if err := json.Unmarshal(rawVersion, &version); err != nil || version < 1 {
			return nil, errors.New("invalid annotations version")
		}
	}
	rawFilesField, hasFiles := top["files"]
	if !hasFiles {
		return nil, errors.New("missing files field")
	}
	rawFilesMap, err := parseJSONObjectMap(rawFilesField)
	if err != nil {
		return nil, err
	}
	files := make(map[string][]json.RawMessage, len(rawFilesMap))
	for pathKey, rawList := range rawFilesMap {
		trimmedList := bytes.TrimSpace(rawList)
		if len(trimmedList) == 0 || trimmedList[0] != '[' {
			return nil, errors.New("invalid annotation list")
		}
		var items []json.RawMessage
		if err := json.Unmarshal(trimmedList, &items); err != nil || items == nil {
			return nil, errors.New("invalid annotation list")
		}
		files[pathKey] = items
	}
	return files, nil
}

func (a *App) storeNow() time.Time {
	if a.storeNowFn != nil {
		return a.storeNowFn()
	}
	return time.Now()
}
