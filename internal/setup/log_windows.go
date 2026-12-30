//go:build windows

// 本文件实现上限受控（<= 64 KB）的自动更新诊断日志，记录安装目录解析、退出等待、锁重试与降权重启结果。
package setup

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

const (
	updateLogFileName         = "update.log"
	updateLogFallbackFileName = "foolscap-" + updateLogFileName
	maxUpdateLogBytes         = 64 * 1024
)

var (
	updateLogMu   sync.Mutex
	updateLogNow  = time.Now
	updateLogPath = defaultUpdateLogPath
)

// AppendUpdateLog 将单条自动更新诊断记录追加写入 %LOCALAPPDATA%\Foolscap\update.log，超 64 KB 时自动截断旧记录。
func AppendUpdateLog(format string, args ...any) {
	path := updateLogPath()
	if strings.TrimSpace(path) == "" {
		return
	}
	msg := fmt.Sprintf(format, args...)
	msg = strings.ReplaceAll(msg, "\r", " ")
	msg = strings.ReplaceAll(msg, "\n", " ")
	line := fmt.Sprintf("[%s] [v%s pid=%d] %s\n", updateLogNow().Format(time.RFC3339Nano), Version, os.Getpid(), msg)
	writeUpdateLogLine(path, maxUpdateLogBytes, line)
}

func defaultUpdateLogPath() string {
	localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
	if localAppData == "" {
		if dir, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0); err == nil {
			localAppData = strings.TrimSpace(dir)
		}
	}
	if localAppData != "" {
		return filepath.Join(cleanInstallDir(localAppData), AppDataDirName, updateLogFileName)
	}
	return filepath.Join(os.TempDir(), updateLogFallbackFileName)
}

func writeUpdateLogLine(logPath string, maxBytes int, line string) {
	if strings.TrimSpace(logPath) == "" || maxBytes <= 0 || line == "" {
		return
	}
	updateLogMu.Lock()
	defer updateLogMu.Unlock()

	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return
	}

	lineBytes := []byte(line)
	if len(lineBytes) > maxBytes {
		lineBytes = lineBytes[len(lineBytes)-maxBytes:]
	}

	info, statErr := os.Stat(logPath)
	if statErr == nil && info.Size()+int64(len(lineBytes)) > int64(maxBytes) {
		existing, readErr := os.ReadFile(logPath)
		if readErr == nil {
			// 超限时保留后半段最新日志并按换行对齐，防止日志文件无限增长占用 C 盘空间。
			keepBudget := maxBytes/2 - len(lineBytes)
			if keepBudget < 0 {
				keepBudget = maxBytes - len(lineBytes)
			}
			var tail []byte
			if keepBudget > 0 && len(existing) > 0 {
				if len(existing) > keepBudget {
					tail = existing[len(existing)-keepBudget:]
					if nl := bytes.IndexByte(tail, '\n'); nl >= 0 && nl+1 < len(tail) {
						tail = tail[nl+1:]
					}
				} else {
					tail = existing
				}
			}
			merged := make([]byte, 0, len(tail)+len(lineBytes))
			merged = append(merged, tail...)
			merged = append(merged, lineBytes...)
			_ = os.WriteFile(logPath, merged, 0o644)
			return
		}
	}

	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	_, _ = f.Write(lineBytes)
	_ = f.Close()
}
