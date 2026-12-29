//go:build !windows

// 本文件为非 Windows 平台提供系统代理读取占位实现。
package desktop

func readSystemProxyConfigOS() (windowsProxyConfig, bool) {
	return windowsProxyConfig{}, false
}
