//go:build !windows

// 本文件为非 Windows 平台提供本地文档外部打开兜底实现，便于跨平台编译与单元测试。
package desktop

import (
	"fmt"
	"os/exec"
	"runtime"
)

// openLocalFileExternal 在非 Windows 平台调用系统默认打开命令启动目标文件或带锚点的 file:/// URI。
func openLocalFileExternal(cleanPath, query, fragment string, preferBrowser bool) error {
	target := cleanPath
	if preferBrowser || query != "" || fragment != "" {
		target = buildLocalFileURL(cleanPath, query, fragment)
	}
	cmdName := "xdg-open"
	if runtime.GOOS == "darwin" {
		cmdName = "open"
	}
	cmd := exec.Command(cmdName, target)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("无法使用系统默认程序打开该文件：%w", err)
	}
	if cmd.Process != nil {
		_ = cmd.Process.Release()
	}
	return nil
}
