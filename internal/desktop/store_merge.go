// 本文件实现跨进程互斥锁保护下的偏好设置增量合并、红笔标注存储安全读取、损坏备份与增量原子补丁写入。
package desktop

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"foolscap/internal/setup"
)

const (
	annotationsFileName            = "annotations.json"
	annotationsCorruptPrefix       = "annotations.corrupt-"
	annotationsStoreVersion        = 1
	annotationsStatusOK            = "ok"
	annotationsStatusMissing       = "missing"
	annotationsStatusCorruptBackup = "corrupt_backed_up"
	corruptBackupTimeFormat        = "20060102-150405"
	maxCorruptBackupAttempts       = 1000
)

// AnnotationsLoadResult 描述红笔标注存储文件的读取结果、损坏备份路径及按路径索引的标注列表。
type AnnotationsLoadResult struct {
	Status     string                       `json:"status"`
	BackupPath string                       `json:"backupPath,omitempty"`
	Files      map[string][]json.RawMessage `json:"files"`
}

type annotationsFileDoc struct {
	Version int                          `json:"version"`
	Files   map[string][]json.RawMessage `json:"files"`
}

type annotationsPatchRequest struct {
	Updates map[string][]json.RawMessage `json:"updates"`
	Deletes []string                     `json:"deletes"`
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

// PatchPreferences 在跨进程互斥锁保护下仅合并 patchJSON 中出现的顶层偏好键并原子落盘，防止多窗口互相覆盖未修改项。
func (a *App) PatchPreferences(patchJSON string) (string, error) {
	patchMap, err := parseJSONObjectMap([]byte(patchJSON))
	if err != nil {
		return "", errors.New("偏好设置补丁格式无效。")
	}

	baseDir, err := a.resolveDataBaseDir()
	if err != nil {
		return "", err
	}
	prefPath := filepath.Join(baseDir, preferencesFileName)

	var mergedBytes []byte
	err = a.withCrossProcessStoreLock(func() error {
		merged := map[string]json.RawMessage{}
		raw, readErr := os.ReadFile(prefPath)
		if readErr != nil {
			if !os.IsNotExist(readErr) {
				return errors.New("无法读取偏好设置文件。")
			}
		} else if existing, parseErr := parseJSONObjectMap(raw); parseErr == nil {
			merged = existing
		}

		for k, v := range patchMap {
			merged[k] = v
		}

		encoded, marshalErr := json.Marshal(merged)
		if marshalErr != nil {
			return errors.New("无法序列化偏好设置。")
		}
		if len(patchMap) > 0 || os.IsNotExist(readErr) {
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
		backupPath, backupErr := a.backupCorruptAnnotations(baseDir, raw)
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

// PatchAnnotationsStore 在跨进程互斥锁保护下仅对发生变更的文件路径执行增量更新与删除；原文件不可读或损坏时拒绝覆盖。
func (a *App) PatchAnnotationsStore(patchJSON string) error {
	trimmed := bytes.TrimSpace([]byte(patchJSON))
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("红笔标注补丁格式无效。")
	}
	var patch annotationsPatchRequest
	if err := json.Unmarshal(trimmed, &patch); err != nil {
		return errors.New("红笔标注补丁格式无效。")
	}
	if len(patch.Updates) == 0 && len(patch.Deletes) == 0 {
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

func (a *App) backupCorruptAnnotations(baseDir string, raw []byte) (string, error) {
	now := a.storeNow()
	if a.createBackupFileFn != nil {
		return a.createBackupFileFn(baseDir, raw, now)
	}
	return writeCorruptBackupFile(baseDir, raw, now)
}

// writeCorruptBackupFile 使用独占新建标志把损坏原件原样备份为 annotations.corrupt-<时间戳>.json，冲突时自动追加序号。
func writeCorruptBackupFile(baseDir string, raw []byte, now time.Time) (string, error) {
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return "", err
	}
	stamp := now.Format(corruptBackupTimeFormat)
	for seq := 0; seq < maxCorruptBackupAttempts; seq++ {
		name := fmt.Sprintf("%s%s.json", annotationsCorruptPrefix, stamp)
		if seq > 0 {
			name = fmt.Sprintf("%s%s-%d.json", annotationsCorruptPrefix, stamp, seq)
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
	return "", errors.New("无法分配红笔标注损坏备份文件名。")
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
