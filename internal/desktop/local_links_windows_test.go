//go:build windows

// 本文件验证 OpenLocalLink 的扩展名路由、安全边界、RFC 3986 file:/// 编码以及 Windows 浏览器/PDF 查看器锚点与页码启动逻辑。
package desktop

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestOpenLocalLinkRoutingAndSecurityBoundary(t *testing.T) {
	dir := t.TempDir()
	notesDir := filepath.Join(dir, "notes")
	if err := os.MkdirAll(notesDir, 0o755); err != nil {
		t.Fatal(err)
	}

	docPath := filepath.Join(notesDir, "文献笔记.md")
	htmlPath := filepath.Join(dir, "00_离线阅读.html")
	mdPath := filepath.Join(dir, "00_从这里开始.md")
	pdfPath := filepath.Join(notesDir, "论文 2026.pdf")
	pngPath := filepath.Join(notesDir, "chart.png")
	docxPath := filepath.Join(notesDir, "report.docx")
	mp4Path := filepath.Join(notesDir, "demo.mp4")
	jsPath := filepath.Join(notesDir, "script.js")
	batPath := filepath.Join(notesDir, "run.bat")
	ps1Path := filepath.Join(notesDir, "tool.ps1")
	zipPath := filepath.Join(notesDir, "archive.zip")
	unknownBinPath := filepath.Join(notesDir, "raw.custombin")
	utf16Path := filepath.Join(notesDir, "utf16.txt")

	for path, body := range map[string][]byte{
		docPath:        []byte("# 笔记\n"),
		htmlPath:       []byte("<!doctype html><html><body><h1 id=\"N01\">离线阅读</h1></body></html>"),
		mdPath:         []byte("# 开始\n"),
		pdfPath:        []byte("%PDF-1.7\n"),
		pngPath:        []byte("\x89PNG\r\n\x1a\n"),
		docxPath:       []byte("PK\x03\x04"),
		mp4Path:        []byte("\x00\x00\x00\x18ftypmp42"),
		jsPath:         []byte("console.log('hi');\n"),
		batPath:        []byte("@echo off\r\n"),
		ps1Path:        []byte("Write-Host 'hi'\n"),
		zipPath:        []byte("PK\x03\x04"),
		unknownBinPath: []byte{0x01, 0x02, 0x00, 0x03, 0x04},
		utf16Path:      []byte{0xFF, 0xFE, 'H', 0x00, 'i', 0x00},
	} {
		if err := os.WriteFile(path, body, 0o644); err != nil {
			t.Fatalf("WriteFile(%s) failed: %v", path, err)
		}
	}

	// 为所有危险可执行程序/快捷方式扩展名创建测试文件，验证全部拦截且绝不触发外部启动。
	dangerousFiles := []string{
		"a.exe", "a.msi", "a.msp", "a.msu", "a.dll", "a.sys", "a.drv", "a.ocx",
		"a.scr", "a.com", "a.cpl", "a.pif", "a.lnk", "a.url", "a.chm", "a.hta",
		"a.appx", "a.msix", "a.application", "a.gadget", "a.scf", "a.msc", "a.jar",
	}
	for _, name := range dangerousFiles {
		if err := os.WriteFile(filepath.Join(notesDir, name), []byte("stub"), 0o644); err != nil {
			t.Fatalf("WriteFile(%s) failed: %v", name, err)
		}
	}

	type externalCall struct {
		targetPath    string
		query         string
		fragment      string
		preferBrowser bool
	}
	var calls []externalCall

	app := NewApp(nil)
	app.openExternalLocalFn = func(targetPath, query, fragment string, preferBrowser bool) error {
		calls = append(calls, externalCall{
			targetPath:    targetPath,
			query:         query,
			fragment:      fragment,
			preferBrowser: preferBrowser,
		})
		return nil
	}

	t.Run("HTML 默认在浏览器打开并保留 query 与 #N01 锚点", func(t *testing.T) {
		calls = nil
		res, err := app.OpenLocalLink(docPath, "../00_离线阅读.html?view=full#N01", false)
		if err != nil {
			t.Fatalf("OpenLocalLink(.html, preferEditor=false) failed: %v", err)
		}
		if res.Action != "external" || res.Path != "" {
			t.Fatalf("unexpected result: %+v", res)
		}
		if len(calls) != 1 || calls[0].targetPath != htmlPath || calls[0].query != "view=full" || calls[0].fragment != "N01" || !calls[0].preferBrowser {
			t.Fatalf("unexpected external call: %+v", calls)
		}
	})

	t.Run("HTML 在 preferEditor=true 时返回 editor 路径供稿纸查看源码", func(t *testing.T) {
		calls = nil
		res, err := app.OpenLocalLink(docPath, "../00_离线阅读.html#N01", true)
		if err != nil {
			t.Fatalf("OpenLocalLink(.html, preferEditor=true) failed: %v", err)
		}
		if res.Action != "editor" || res.Path != htmlPath {
			t.Fatalf("unexpected result: %+v", res)
		}
		if len(calls) != 0 {
			t.Fatalf("preferEditor=true must not launch external browser: %+v", calls)
		}
	})

	t.Run("PDF、图片、Office 与音视频均通过外部查看器打开并保留 #page=22", func(t *testing.T) {
		cases := []struct {
			href     string
			wantPath string
			wantFrag string
		}{
			{"论文%202026.pdf#page=22", pdfPath, "page=22"},
			{"chart.png", pngPath, ""},
			{"report.docx", docxPath, ""},
			{"demo.mp4", mp4Path, ""},
		}
		for _, tc := range cases {
			calls = nil
			res, err := app.OpenLocalLink(docPath, tc.href, false)
			if err != nil {
				t.Fatalf("OpenLocalLink(%q) failed: %v", tc.href, err)
			}
			if res.Action != "external" {
				t.Fatalf("OpenLocalLink(%q) action=%q, want external", tc.href, res.Action)
			}
			if len(calls) != 1 || calls[0].targetPath != tc.wantPath || calls[0].fragment != tc.wantFrag || calls[0].preferBrowser {
				t.Fatalf("OpenLocalLink(%q) call=%+v", tc.href, calls)
			}
		}
	})

	t.Run("Markdown、UTF-16 文本与脚本文件严格返回 editor，绝不调用外部执行", func(t *testing.T) {
		cases := []struct {
			href     string
			wantPath string
		}{
			{"../00_从这里开始.md#目录", mdPath},
			{"script.js", jsPath},
			{"run.bat", batPath},
			{"tool.ps1", ps1Path},
			{"utf16.txt", utf16Path},
		}
		for _, tc := range cases {
			calls = nil
			res, err := app.OpenLocalLink(docPath, tc.href, false)
			if err != nil {
				t.Fatalf("OpenLocalLink(%q) failed: %v", tc.href, err)
			}
			if res.Action != "editor" || res.Path != tc.wantPath {
				t.Fatalf("OpenLocalLink(%q) = %+v, want editor:%q", tc.href, res, tc.wantPath)
			}
			if len(calls) != 0 {
				t.Fatalf("脚本/文本 %q 绝不可调用外部启动：%v", tc.href, calls)
			}
		}
	})

	t.Run("全部高危可执行程序、安装包与快捷方式一律拦截", func(t *testing.T) {
		for _, name := range dangerousFiles {
			calls = nil
			for _, preferEditor := range []bool{false, true} {
				res, err := app.OpenLocalLink(docPath, name, preferEditor)
				if err == nil {
					t.Fatalf("危险文件 %q (preferEditor=%v) 不应放行，返回了 %+v", name, preferEditor, res)
				}
				if !strings.Contains(err.Error(), "可执行程序或系统快捷方式") {
					t.Fatalf("危险文件 %q 错误文案不符：%q", name, err.Error())
				}
				if len(calls) != 0 {
					t.Fatalf("危险文件 %q 触发了外部启动", name)
				}
			}
		}
	})

	t.Run("非白名单压缩包与含 NUL 字节的未知二进制文件被拦截", func(t *testing.T) {
		for _, href := range []string{"archive.zip", "raw.custombin"} {
			calls = nil
			if _, err := app.OpenLocalLink(docPath, href, false); err == nil || !strings.Contains(err.Error(), "图片或二进制") {
				t.Fatalf("二进制文件 %q 应返回二进制拦截错误，实际：%v", href, err)
			}
			if len(calls) != 0 {
				t.Fatalf("非白名单二进制 %q 不应外部启动", href)
			}
		}
	})

	t.Run("控制字符注入与 UNC 路径均被拦截", func(t *testing.T) {
		for _, bad := range []string{
			"../00_离线阅读.html#N01\r\n--evil",
			"../00_离线阅读.html?a=1\n--evil",
			`\\evil-server\share\doc.pdf`,
			"file://evil-server/share/00.html#N01",
		} {
			calls = nil
			if _, err := app.OpenLocalLink(docPath, bad, false); err == nil {
				t.Fatalf("恶意链接 %q 应被拦截", bad)
			}
			if len(calls) != 0 {
				t.Fatalf("恶意链接 %q 触发了外部启动", bad)
			}
		}
	})
}

func TestBuildLocalFileURLAndEncoding(t *testing.T) {
	got := buildLocalFileURL(`D:\文献资料\00_离线阅读.html`, "tab=1&q=中文", "N01")
	want := "file:///D:/%E6%96%87%E7%8C%AE%E8%B5%84%E6%96%99/00_%E7%A6%BB%E7%BA%BF%E9%98%85%E8%AF%BB.html?tab=1&q=%E4%B8%AD%E6%96%87#N01"
	if got != want {
		t.Fatalf("buildLocalFileURL = %q, want %q", got, want)
	}

	// 验证文件名中的 #、空格、+ 与已编码 %E4%B8%AD 片段不会双重转义。
	got2 := buildLocalFileURL(`C:\Notes\C# & C++ 笔记.pdf`, "", "page=22&sec=%E4%B8%AD")
	want2 := "file:///C:/Notes/C%23%20&%20C++%20%E7%AC%94%E8%AE%B0.pdf#page=22&sec=%E4%B8%AD"
	if got2 != want2 {
		t.Fatalf("buildLocalFileURL(special) = %q, want %q", got2, want2)
	}
}

func TestWindowsExternalLaunchStrategies(t *testing.T) {
	htmlPath := `D:\notes\00_离线阅读.html`
	pdfPath := `D:\notes\论文.pdf`
	expectedHTMLURL := buildLocalFileURL(htmlPath, "", "N01")
	expectedPDFURL := buildLocalFileURL(pdfPath, "", "page=22")

	t.Run("HTML 优先走系统默认 https 浏览器，绕过 VS Code 或 Foolscap 的 .html 关联", func(t *testing.T) {
		var startedExe string
		var startedArgs []string
		shellCalled := false
		err := openLocalFileExternalWith(htmlPath, "", "N01", true, externalLaunchDeps{
			assocExe: func(assoc string) (string, error) {
				switch assoc {
				case "https":
					return `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`, nil
				case ".html":
					return `C:\Program Files\Microsoft VS Code\Code.exe`, nil
				default:
					return "", errors.New("not found")
				}
			},
			startCommand: func(exe string, args ...string) error {
				startedExe = exe
				startedArgs = append([]string{}, args...)
				return nil
			},
			shellExecute: func(string, string) error {
				shellCalled = true
				return nil
			},
		})
		if err != nil {
			t.Fatalf("openLocalFileExternalWith(html) failed: %v", err)
		}
		if shellCalled {
			t.Fatal("已成功启动浏览器时不应回退 ShellExecuteW")
		}
		if !strings.HasSuffix(strings.ToLower(startedExe), "msedge.exe") || !reflect.DeepEqual(startedArgs, []string{expectedHTMLURL}) {
			t.Fatalf("started=(%q, %v), want msedge + [%q]", startedExe, startedArgs, expectedHTMLURL)
		}
	})

	t.Run("PDF#page=22 关联为浏览器时以 file:///#page=22 启动", func(t *testing.T) {
		var startedExe string
		var startedArgs []string
		err := openLocalFileExternalWith(pdfPath, "", "page=22", false, externalLaunchDeps{
			assocExe: func(assoc string) (string, error) {
				if assoc == ".pdf" {
					return `C:\Program Files\Google\Chrome\Application\chrome.exe`, nil
				}
				return "", errors.New("not found")
			},
			startCommand: func(exe string, args ...string) error {
				startedExe = exe
				startedArgs = append([]string{}, args...)
				return nil
			},
			shellExecute: func(string, string) error {
				t.Fatal("不应回退 ShellExecuteW")
				return nil
			},
		})
		if err != nil {
			t.Fatalf("openLocalFileExternalWith(pdf browser) failed: %v", err)
		}
		if !strings.HasSuffix(strings.ToLower(startedExe), "chrome.exe") || !reflect.DeepEqual(startedArgs, []string{expectedPDFURL}) {
			t.Fatalf("started=(%q, %v), want chrome + [%q]", startedExe, startedArgs, expectedPDFURL)
		}
	})

	t.Run("PDF#page=22 关联为 SumatraPDF 时传递 -page 22", func(t *testing.T) {
		var startedArgs []string
		err := openLocalFileExternalWith(pdfPath, "", "page=22", false, externalLaunchDeps{
			assocExe: func(string) (string, error) {
				return `C:\Program Files\SumatraPDF\SumatraPDF.exe`, nil
			},
			startCommand: func(_ string, args ...string) error {
				startedArgs = append([]string{}, args...)
				return nil
			},
			shellExecute: func(string, string) error {
				t.Fatal("不应回退 ShellExecuteW")
				return nil
			},
		})
		if err != nil {
			t.Fatalf("openLocalFileExternalWith(SumatraPDF) failed: %v", err)
		}
		want := []string{"-page", "22", pdfPath}
		if !reflect.DeepEqual(startedArgs, want) {
			t.Fatalf("SumatraPDF args = %v, want %v", startedArgs, want)
		}
	})

	t.Run("PDF#page=22 关联为 Acrobat/PDF-XChange 时传递 /A page=22", func(t *testing.T) {
		for _, viewer := range []string{
			`C:\Program Files\Adobe\Acrobat DC\Acrobat\Acrobat.exe`,
			`C:\Program Files (x86)\Adobe\Acrobat Reader DC\Reader\AcroRd32.exe`,
			`C:\Program Files\Tracker Software\PDF Editor\PDFXEdit.exe`,
		} {
			var startedArgs []string
			err := openLocalFileExternalWith(pdfPath, "", "page=22&zoom=150", false, externalLaunchDeps{
				assocExe: func(string) (string, error) { return viewer, nil },
				startCommand: func(_ string, args ...string) error {
					startedArgs = append([]string{}, args...)
					return nil
				},
				shellExecute: func(string, string) error {
					t.Fatal("不应回退 ShellExecuteW")
					return nil
				},
			})
			if err != nil {
				t.Fatalf("openLocalFileExternalWith(%s) failed: %v", viewer, err)
			}
			want := []string{"/A", "page=22", pdfPath}
			if !reflect.DeepEqual(startedArgs, want) {
				t.Fatalf("%s args = %v, want %v", viewer, startedArgs, want)
			}
		}
	})

	t.Run("无锚点 PDF 直接走 ShellExecuteW 打开", func(t *testing.T) {
		var openedPath, openedDir string
		assocCalled := false
		err := openLocalFileExternalWith(pdfPath, "", "", false, externalLaunchDeps{
			assocExe: func(string) (string, error) {
				assocCalled = true
				return "", nil
			},
			startCommand: func(string, ...string) error {
				t.Fatal("无锚点不应直接启动进程")
				return nil
			},
			shellExecute: func(p, d string) error {
				openedPath = p
				openedDir = d
				return nil
			},
		})
		if err != nil {
			t.Fatalf("openLocalFileExternalWith(plain pdf) failed: %v", err)
		}
		if assocCalled || openedPath != pdfPath || openedDir != filepath.Dir(pdfPath) {
			t.Fatalf("assocCalled=%v opened=(%q, %q)", assocCalled, openedPath, openedDir)
		}
	})

	t.Run("未知原生查看器或进程启动失败时安全回退 ShellExecuteW", func(t *testing.T) {
		var openedPath string
		err := openLocalFileExternalWith(pdfPath, "", "page=22", false, externalLaunchDeps{
			assocExe: func(string) (string, error) {
				return `C:\Apps\CustomViewer\viewer.exe`, nil
			},
			startCommand: func(string, ...string) error {
				t.Fatal("未知查看器不应盲传参数")
				return nil
			},
			shellExecute: func(p, _ string) error {
				openedPath = p
				return nil
			},
		})
		if err != nil || openedPath != pdfPath {
			t.Fatalf("未知查看器应回退 ShellExecuteW：err=%v opened=%q", err, openedPath)
		}
	})

	t.Run("宿主机 AssocQueryStringW(https) 只读探测烟雾测试", func(t *testing.T) {
		exe, err := assocQueryExecutable("https")
		if err != nil {
			t.Skipf("当前宿主机未查询到 https 浏览器关联（%v）", err)
		}
		t.Logf("宿主机 https 默认浏览器：%s", exe)
		if isSelfOrEditorExecutable(exe) {
			t.Fatalf("https 关联不应解析到代码编辑器：%s", exe)
		}
	})
}
