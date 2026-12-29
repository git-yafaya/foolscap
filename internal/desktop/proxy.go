// 本文件实现 Windows 系统代理设置（ProxyServer 与 ProxyOverride）的跨平台解析与匹配，供更新检查与字体下载按需使用。
package desktop

import (
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
)

// windowsProxyConfig 表示从 Windows 当前用户 Internet Settings 读取到的系统代理配置。
type windowsProxyConfig struct {
	Enabled  bool
	Server   string
	Override string
}

// resolveProxyWithSystemFallback 优先使用环境变量代理，未配置对应协议环境变量时回退读取 Windows 系统代理设置。
func resolveProxyWithSystemFallback(
	req *http.Request,
	envProxyFn func(*http.Request) (*url.URL, error),
	readSysProxy func() (windowsProxyConfig, bool),
) (*url.URL, error) {
	if envProxyFn == nil {
		envProxyFn = http.ProxyFromEnvironment
	}
	proxyURL, err := envProxyFn(req)
	if proxyURL != nil || err != nil {
		return proxyURL, err
	}
	if req == nil || req.URL == nil || hasEnvProxyForScheme(req.URL.Scheme) {
		return nil, nil
	}
	if readSysProxy == nil {
		readSysProxy = readSystemProxyConfigOS
	}
	cfg, ok := readSysProxy()
	if !ok {
		return nil, nil
	}
	return resolveWindowsProxy(req, cfg), nil
}

// hasEnvProxyForScheme 判断当前请求的协议是否已通过环境变量显式配置代理，避免环境变量配了 NO_PROXY 时又绕回系统代理。
func hasEnvProxyForScheme(scheme string) bool {
	switch strings.ToLower(strings.TrimSpace(scheme)) {
	case "https":
		return strings.TrimSpace(os.Getenv("HTTPS_PROXY")) != "" ||
			strings.TrimSpace(os.Getenv("https_proxy")) != ""
	case "http":
		return strings.TrimSpace(os.Getenv("HTTP_PROXY")) != "" ||
			strings.TrimSpace(os.Getenv("http_proxy")) != ""
	default:
		return false
	}
}

// resolveWindowsProxy 根据 Windows 系统代理配置计算本次请求应使用的代理 URL；未启用、命中绕过或无法匹配协议时返回 nil。
func resolveWindowsProxy(req *http.Request, cfg windowsProxyConfig) *url.URL {
	if !cfg.Enabled || req == nil || req.URL == nil {
		return nil
	}
	server := strings.TrimSpace(cfg.Server)
	if server == "" {
		return nil
	}
	if shouldBypassWindowsProxy(req.URL, cfg.Override) {
		return nil
	}
	return parseWindowsProxyServer(server, req.URL.Scheme)
}

// parseWindowsProxyServer 解析单一 host:port 或按协议分段的 http=...;https=... 代理串，忽略 socks= 条目。
func parseWindowsProxyServer(rawServer string, targetScheme string) *url.URL {
	trimmed := strings.TrimSpace(rawServer)
	if trimmed == "" {
		return nil
	}

	reqScheme := strings.ToLower(strings.TrimSpace(targetScheme))
	if reqScheme == "" {
		reqScheme = "http"
	}

	// 包含 "=" 时按分号拆分各协议专用代理（如 "http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080"）。
	if strings.Contains(trimmed, "=") {
		byScheme := map[string]string{}
		for _, entry := range strings.Split(trimmed, ";") {
			entry = strings.TrimSpace(entry)
			if entry == "" {
				continue
			}
			k, v, hasEq := strings.Cut(entry, "=")
			if !hasEq {
				continue
			}
			proto := strings.ToLower(strings.TrimSpace(k))
			addr := strings.TrimSpace(v)
			if proto == "" || addr == "" || proto == "socks" || proto == "socks4" || proto == "socks5" {
				continue
			}
			byScheme[proto] = addr
		}
		candidate := byScheme[reqScheme]
		if candidate == "" {
			return nil
		}
		return parseHTTPProxyAddress(candidate)
	}

	// 单一全局代理（如 "127.0.0.1:7890" 或 "http://127.0.0.1:7890"），仅适用于 http/https 请求。
	if reqScheme != "http" && reqScheme != "https" {
		return nil
	}
	return parseHTTPProxyAddress(trimmed)
}

func parseHTTPProxyAddress(raw string) *url.URL {
	addr := strings.TrimSpace(raw)
	if addr == "" {
		return nil
	}
	if !strings.Contains(addr, "://") {
		addr = "http://" + addr
	}
	parsed, err := url.Parse(addr)
	if err != nil || parsed.Host == "" {
		return nil
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil
	}
	return parsed
}

// shouldBypassWindowsProxy 按 Windows ProxyOverride 规则（分号分隔、* 通配符、<local> 与回环规则）判定目标 URL 是否直连。
func shouldBypassWindowsProxy(target *url.URL, override string) bool {
	if target == nil {
		return true
	}
	host := strings.ToLower(strings.TrimSpace(target.Hostname()))
	if host == "" {
		return true
	}

	parts := strings.Split(override, ";")
	includeLoopback := false
	for _, raw := range parts {
		if strings.EqualFold(strings.TrimSpace(raw), "<-loopback>") {
			includeLoopback = true
			break
		}
	}

	// 与 WinINET 及 Go http.ProxyFromEnvironment 一致：回环地址默认绕过代理，除非显式声明 <-loopback>。
	if isLoopbackHost(host) && !includeLoopback {
		return true
	}

	targetScheme := strings.ToLower(strings.TrimSpace(target.Scheme))
	targetPort := effectiveURLPort(target)

	for _, raw := range parts {
		pat := strings.ToLower(strings.TrimSpace(raw))
		if pat == "" || pat == "<-loopback>" {
			continue
		}
		if pat == "<local>" {
			if isLoopbackHost(host) || (net.ParseIP(host) == nil && !strings.Contains(host, ".")) {
				return true
			}
			continue
		}

		if schemePrefix, rest, hasScheme := strings.Cut(pat, "://"); hasScheme {
			if !strings.EqualFold(schemePrefix, targetScheme) {
				continue
			}
			pat = rest
		}
		pat = strings.TrimSuffix(pat, "/")
		if pat == "" {
			continue
		}

		patHost, patPort := splitProxyOverrideHostPort(pat)
		if patPort != "" && patPort != targetPort {
			continue
		}
		if matchProxyWildcard(patHost, host) {
			return true
		}
	}
	return false
}

func isLoopbackHost(host string) bool {
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func effectiveURLPort(u *url.URL) string {
	if port := u.Port(); port != "" {
		return port
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return ""
	}
}

func splitProxyOverrideHostPort(pat string) (host, port string) {
	// IPv6 字面量格式 [::1]:8080 或 [::1]
	if strings.HasPrefix(pat, "[") {
		if end := strings.IndexByte(pat, ']'); end > 0 {
			host = pat[1:end]
			rest := pat[end+1:]
			if strings.HasPrefix(rest, ":") {
				return host, rest[1:]
			}
			return host, ""
		}
		return pat, ""
	}
	// 单一冒号且后半段为纯数字（或通配端口）时拆分端口，保留裸 IPv6 地址不被误拆。
	if strings.Count(pat, ":") == 1 {
		h, p, _ := strings.Cut(pat, ":")
		if p != "" {
			return h, p
		}
	}
	return pat, ""
}

// matchProxyWildcard 支持 Windows 代理例外列表中的 * 与 ? 通配符匹配（线性双指针，无正则回溯开销）。
func matchProxyWildcard(pattern, text string) bool {
	pi, ti := 0, 0
	starIdx, matchIdx := -1, 0
	for ti < len(text) {
		if pi < len(pattern) && (pattern[pi] == '?' || pattern[pi] == text[ti]) {
			pi++
			ti++
		} else if pi < len(pattern) && pattern[pi] == '*' {
			starIdx = pi
			matchIdx = ti
			pi++
		} else if starIdx != -1 {
			pi = starIdx + 1
			matchIdx++
			ti = matchIdx
		} else {
			return false
		}
	}
	for pi < len(pattern) && pattern[pi] == '*' {
		pi++
	}
	return pi == len(pattern)
}
