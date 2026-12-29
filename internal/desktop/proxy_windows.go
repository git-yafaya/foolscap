//go:build windows

// 本文件从 Windows 注册表 HKCU Internet Settings 读取当前用户的系统代理配置。
package desktop

import (
	"strings"

	"golang.org/x/sys/windows/registry"
)

const internetSettingsRegKey = `Software\Microsoft\Windows\CurrentVersion\Internet Settings`

// readSystemProxyConfigOS 读取当前用户的 Windows 系统代理设置（ProxyEnable、ProxyServer 与 ProxyOverride）。
func readSystemProxyConfigOS() (windowsProxyConfig, bool) {
	return readWindowsProxyConfigFromKey(registry.CURRENT_USER, internetSettingsRegKey)
}

func readWindowsProxyConfigFromKey(root registry.Key, keyPath string) (windowsProxyConfig, bool) {
	k, err := registry.OpenKey(root, keyPath, registry.QUERY_VALUE)
	if err != nil {
		return windowsProxyConfig{}, false
	}
	defer k.Close()

	enabledVal, _, err := k.GetIntegerValue("ProxyEnable")
	if err != nil || enabledVal != 1 {
		return windowsProxyConfig{}, false
	}
	server, _, err := k.GetStringValue("ProxyServer")
	if err != nil || strings.TrimSpace(server) == "" {
		return windowsProxyConfig{}, false
	}
	override, _, _ := k.GetStringValue("ProxyOverride")
	return windowsProxyConfig{
		Enabled:  true,
		Server:   strings.TrimSpace(server),
		Override: strings.TrimSpace(override),
	}, true
}
