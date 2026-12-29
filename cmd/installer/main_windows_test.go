//go:build windows

// 本文件测试安装程序载荷解压、静默模式退出码及图形界面参数 wiring。
package main

import (
	"bytes"
	"compress/zlib"
	"errors"
	"testing"

	"foolscap/internal/setup"
	"foolscap/internal/setupui"
)

func compressForTest(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w, err := zlib.NewWriterLevel(&buf, zlib.BestCompression)
	if err != nil {
		t.Fatalf("创建 zlib 压缩器失败：%v", err)
	}
	if _, err := w.Write(raw); err != nil {
		t.Fatalf("写入测试载荷失败：%v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("关闭 zlib 压缩器失败：%v", err)
	}
	return buf.Bytes()
}

func TestDecompressPayload(t *testing.T) {
	want := []byte("foolscap-binary-payload-sample")
	got, err := decompressPayload(compressForTest(t, want), setup.ExeName)
	if err != nil {
		t.Fatalf("解压有效载荷失败：%v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("解压结果不一致：got=%q want=%q", got, want)
	}

	if _, err := decompressPayload(nil, setup.ExeName); err == nil {
		t.Fatal("空载荷应返回错误")
	}
	if _, err := decompressPayload([]byte("not-zlib"), setup.ExeName); err == nil {
		t.Fatal("损坏载荷应返回错误")
	}
}

func TestRunInstallerSilentFlow(t *testing.T) {
	appRaw := []byte("APP_BYTES")
	uninstRaw := []byte("UNINST_BYTES")
	appZ := compressForTest(t, appRaw)
	uninstZ := compressForTest(t, uninstRaw)

	t.Run("主程序运行中返回退出码2", func(t *testing.T) {
		performCalled := false
		code := runInstaller([]string{"/S"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return true },
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				performCalled = true
				return nil
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != setup.ExitCodeRunning {
			t.Fatalf("期望退出码 %d，实际 %d", setup.ExitCodeRunning, code)
		}
		if performCalled {
			t.Fatal("主程序运行中不应执行安装")
		}
	})

	t.Run("静默安装默认开启快捷方式与打开方式", func(t *testing.T) {
		var gotOpts setup.InstallOptions
		var gotApp, gotUninst []byte
		code := runInstaller([]string{"/s", `/D=D:\My Tools\Foolscap`}, installRunner{
			defaultDir:   func(cli string) string { return cli },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform: func(opts setup.InstallOptions, appBytes, uninstBytes []byte, _ func(float64, string)) error {
				gotOpts = opts
				gotApp = appBytes
				gotUninst = uninstBytes
				return nil
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != exitCodeOK {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if gotOpts.InstallDir != `D:\My Tools\Foolscap` || !gotOpts.DesktopShortcut || !gotOpts.RegisterOpenWith {
			t.Fatalf("静默安装参数不符合预期：%+v", gotOpts)
		}
		if !bytes.Equal(gotApp, appRaw) || !bytes.Equal(gotUninst, uninstRaw) {
			t.Fatal("解压后的安装载荷与原始字节不一致")
		}
	})

	t.Run("载荷缺失或安装报错返回非零退出码", func(t *testing.T) {
		code := runInstaller([]string{"/S"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform:      func(setup.InstallOptions, []byte, []byte, func(float64, string)) error { return nil },
			launchApp:    func(string) error { return nil },
			runUI:        func(setupui.Config) int { return 0 },
		})
		if code != exitCodeError {
			t.Fatalf("空载荷时应返回 %d，实际 %d", exitCodeError, code)
		}

		code = runInstaller([]string{"/S"}, installRunner{
			defaultDir:   func(string) string { return `D:\Foolscap` },
			normalizeDir: setup.NormalizeSelectedFolder,
			isAppRunning: func() bool { return false },
			perform: func(setup.InstallOptions, []byte, []byte, func(float64, string)) error {
				return errors.New("write failed")
			},
			launchApp:      func(string) error { return nil },
			runUI:          func(setupui.Config) int { return 0 },
			appCompressed:  appZ,
			uninstCompress: uninstZ,
		})
		if code != exitCodeError {
			t.Fatalf("安装失败应返回 %d，实际 %d", exitCodeError, code)
		}
	})
}

func TestRunInstallerInteractiveWiring(t *testing.T) {
	appZ := compressForTest(t, []byte("APP"))
	uninstZ := compressForTest(t, []byte("UNINST"))

	var launchedDir string
	var gotOpts setup.InstallOptions
	code := runInstaller(nil, installRunner{
		defaultDir:   func(string) string { return `D:\Foolscap` },
		normalizeDir: setup.NormalizeSelectedFolder,
		isAppRunning: func() bool { return false },
		perform: func(opts setup.InstallOptions, _, _ []byte, _ func(float64, string)) error {
			gotOpts = opts
			return nil
		},
		launchApp: func(dir string) error {
			launchedDir = dir
			return nil
		},
		runUI: func(cfg setupui.Config) int {
			if cfg.Mode != setupui.ModeInstall || cfg.InitialDir != `D:\Foolscap` {
				t.Fatalf("UI 初始配置异常：mode=%v dir=%q", cfg.Mode, cfg.InitialDir)
			}
			if got := cfg.NormalizePickedDir(`E:\Apps`); got != `E:\Apps\Foolscap` {
				t.Fatalf("NormalizePickedDir 异常：%q", got)
			}
			if err := cfg.OnExecute(setupui.Options{
				InstallDir:       `E:\Apps\Foolscap`,
				DesktopShortcut:  false,
				RegisterOpenWith: true,
			}, nil); err != nil {
				t.Fatalf("OnExecute 返回错误：%v", err)
			}
			cfg.OnLaunchApp(`E:\Apps\Foolscap`)
			return 0
		},
		appCompressed:  appZ,
		uninstCompress: uninstZ,
	})
	if code != 0 {
		t.Fatalf("期望退出码 0，实际 %d", code)
	}
	if gotOpts.InstallDir != `E:\Apps\Foolscap` || gotOpts.DesktopShortcut || !gotOpts.RegisterOpenWith {
		t.Fatalf("OnExecute 传递选项异常：%+v", gotOpts)
	}
	if launchedDir != `E:\Apps\Foolscap` {
		t.Fatalf("OnLaunchApp 路径异常：%q", launchedDir)
	}
}
