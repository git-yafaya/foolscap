// 本文件负责解析安装与卸载程序的命令行参数，以及规范化用户选择的安装路径。
package setup

import (
	"math"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	flagSilent          = "/S"
	flagDefault         = "/DEFAULT"
	flagPurge           = "/PURGE"
	flagDirPrefix       = "/D="
	flagTargetDirPrefix = "--target-dir="
	flagRunFromTemp     = "--run-from-temp="
	flagWaitPIDPrefix   = "--wait-pid="
	flagRelaunch        = "--relaunch"
)

// ParseInstallArgs 解析安装程序的命令行参数，支持 /S、/DEFAULT、--relaunch、--wait-pid=<pid>、--target-dir=<精确路径> 与 /D=<路径>。
func ParseInstallArgs(args []string) InstallCLIArgs {
	var parsed InstallCLIArgs
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if strings.EqualFold(arg, flagSilent) {
			parsed.Silent = true
			continue
		}
		if strings.EqualFold(arg, flagDefault) {
			parsed.SetDefault = true
			continue
		}
		if strings.EqualFold(arg, flagRelaunch) {
			parsed.Relaunch = true
			continue
		}
		if hasFoldPrefix(arg, flagWaitPIDPrefix) {
			raw := strings.TrimSpace(arg[len(flagWaitPIDPrefix):])
			if pid, err := strconv.Atoi(raw); err == nil && pid > 0 && int64(pid) <= math.MaxUint32 {
				parsed.WaitPID = pid
			} else {
				parsed.WaitPID = 0
			}
			continue
		}
		if hasFoldPrefix(arg, flagTargetDirPrefix) {
			parts := []string{arg[len(flagTargetDirPrefix):]}
			for i+1 < len(args) {
				next := args[i+1]
				if isInstallSwitch(next) {
					break
				}
				i++
				parts = append(parts, next)
			}
			parsed.TargetDir = cleanInstallDir(strings.Join(parts, " "))
			continue
		}
		if hasFoldPrefix(arg, flagDirPrefix) {
			parts := []string{arg[len(flagDirPrefix):]}
			// 兼容 NSIS 风格的未加引号尾部 /D=D:\My Dir，向后拼接后续参数，直到遇到独立的安装开关。
			for i+1 < len(args) {
				next := args[i+1]
				if isInstallSwitch(next) {
					break
				}
				i++
				parts = append(parts, next)
			}
			parsed.InstallDir = cleanInstallDir(strings.Join(parts, " "))
		}
	}
	return parsed
}

func isInstallSwitch(arg string) bool {
	return strings.EqualFold(arg, flagSilent) ||
		strings.EqualFold(arg, flagDefault) ||
		strings.EqualFold(arg, flagRelaunch) ||
		hasFoldPrefix(arg, flagWaitPIDPrefix) ||
		hasFoldPrefix(arg, flagTargetDirPrefix) ||
		hasFoldPrefix(arg, flagDirPrefix)
}

func hasFoldPrefix(s, prefix string) bool {
	return len(s) >= len(prefix) && strings.EqualFold(s[:len(prefix)], prefix)
}

// ParseUninstallArgs 解析卸载程序的命令行参数，支持 /S、/PURGE 与内部临时副本标记 --run-from-temp=<原目录>。
func ParseUninstallArgs(args []string) UninstallCLIArgs {
	var parsed UninstallCLIArgs
	for _, arg := range args {
		switch {
		case strings.EqualFold(arg, flagSilent):
			parsed.Silent = true
		case strings.EqualFold(arg, flagPurge):
			parsed.PurgeUserData = true
		case len(arg) >= len(flagRunFromTemp) && strings.EqualFold(arg[:len(flagRunFromTemp)], flagRunFromTemp):
			parsed.RunFromTemp = true
			parsed.OrigInstallDir = cleanInstallDir(arg[len(flagRunFromTemp):])
		}
	}
	return parsed
}

// NormalizeSelectedFolder 规范化目录选择框返回的路径，若末级目录不是 Foolscap（忽略大小写），自动追加 \Foolscap。
func NormalizeSelectedFolder(picked string) string {
	cleaned := cleanInstallDir(picked)
	if cleaned == "" {
		return ""
	}
	if strings.EqualFold(filepath.Base(cleaned), CompanyName) {
		return cleaned
	}
	return filepath.Join(cleaned, CompanyName)
}

// cleanInstallDir 去除首尾空白与外层引号，并整理路径格式（保留盘符根目录的末尾反斜杠）。
func cleanInstallDir(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	if s == "" {
		return ""
	}
	// 单独盘符如 "D:" 需补齐反斜杠，避免 filepath.Clean 生成 "D:."。
	if len(s) == 2 && isASCIIAlpha(s[0]) && s[1] == ':' {
		s += `\`
	}
	return filepath.Clean(s)
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}
