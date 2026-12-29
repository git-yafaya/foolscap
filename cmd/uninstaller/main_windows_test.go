//go:build windows

// 本文件测试卸载程序入口的临时副本转发、静默模式退出码及图形界面参数 wiring。
package main

import (
	"errors"
	"fmt"
	"testing"

	"foolscap/internal/setup"
	"foolscap/internal/setupui"
)

func TestRunUninstallerRelaunchExitsImmediately(t *testing.T) {
	deleteCalled := false
	uiCalled := false
	code := runUninstaller(nil, uninstallRunner{
		maybeRelaunch: func() (bool, int, error) { return true, 0, nil },
		scheduleDelete: func() error {
			deleteCalled = true
			return nil
		},
		resolveDir:   func(setup.UninstallCLIArgs) string { return `D:\Foolscap` },
		isAppRunning: func() bool { return false },
		perform:      func(setup.UninstallOptions, func(float64, string)) error { return nil },
		runUI: func(setupui.Config) int {
			uiCalled = true
			return 0
		},
	})
	if code != 0 {
		t.Fatalf("期望退出码 0，实际 %d", code)
	}
	if deleteCalled || uiCalled {
		t.Fatalf("重拉起后不应调用清理或启动界面：delete=%v ui=%v", deleteCalled, uiCalled)
	}
}

func TestRunUninstallerSilentFlow(t *testing.T) {
	t.Run("主程序运行中返回退出码2", func(t *testing.T) {
		performCalled := false
		deleteCalled := false
		code := runUninstaller([]string{"/S"}, uninstallRunner{
			maybeRelaunch:  func() (bool, int, error) { return false, 0, nil },
			scheduleDelete: func() error { deleteCalled = true; return nil },
			resolveDir:     func(setup.UninstallCLIArgs) string { return `D:\Foolscap` },
			isAppRunning:   func() bool { return true },
			perform: func(setup.UninstallOptions, func(float64, string)) error {
				performCalled = true
				return nil
			},
			runUI: func(setupui.Config) int { return 0 },
		})
		if code != setup.ExitCodeRunning {
			t.Fatalf("期望退出码 %d，实际 %d", setup.ExitCodeRunning, code)
		}
		if performCalled {
			t.Fatal("检测到主程序运行时不应继续执行卸载")
		}
		if !deleteCalled {
			t.Fatal("退出前应触发 ScheduleSelfDeleteIfTemp")
		}
	})

	t.Run("静默卸载默认不删草稿并支持PURGE", func(t *testing.T) {
		var gotOpts setup.UninstallOptions
		code := runUninstaller([]string{"/s", "/PURGE", `--run-from-temp=D:\Foolscap`}, uninstallRunner{
			maybeRelaunch:  func() (bool, int, error) { return false, 0, nil },
			scheduleDelete: func() error { return nil },
			resolveDir:     func(cli setup.UninstallCLIArgs) string { return cli.OrigInstallDir },
			isAppRunning:   func() bool { return false },
			perform: func(opts setup.UninstallOptions, _ func(float64, string)) error {
				gotOpts = opts
				return nil
			},
			runUI: func(setupui.Config) int { return 0 },
		})
		if code != 0 {
			t.Fatalf("期望退出码 0，实际 %d", code)
		}
		if gotOpts.InstallDir != `D:\Foolscap` || !gotOpts.PurgeUserData {
			t.Fatalf("卸载参数不符合预期：%+v", gotOpts)
		}
	})

	t.Run("卸载失败返回对应错误码", func(t *testing.T) {
		code := runUninstaller([]string{"/S"}, uninstallRunner{
			maybeRelaunch:  func() (bool, int, error) { return false, 0, nil },
			scheduleDelete: func() error { return nil },
			resolveDir:     func(setup.UninstallCLIArgs) string { return `D:\Foolscap` },
			isAppRunning:   func() bool { return false },
			perform: func(setup.UninstallOptions, func(float64, string)) error {
				return fmt.Errorf("failed: %w", setup.ErrAppRunning)
			},
			runUI: func(setupui.Config) int { return 0 },
		})
		if code != setup.ExitCodeRunning {
			t.Fatalf("包裹 ErrAppRunning 时应返回 %d，实际 %d", setup.ExitCodeRunning, code)
		}

		code = runUninstaller([]string{"/S"}, uninstallRunner{
			maybeRelaunch:  func() (bool, int, error) { return false, 0, nil },
			scheduleDelete: func() error { return nil },
			resolveDir:     func(setup.UninstallCLIArgs) string { return `D:\Foolscap` },
			isAppRunning:   func() bool { return false },
			perform: func(setup.UninstallOptions, func(float64, string)) error {
				return errors.New("boom")
			},
			runUI: func(setupui.Config) int { return 0 },
		})
		if code != exitCodeError {
			t.Fatalf("普通错误应返回 %d，实际 %d", exitCodeError, code)
		}
	})
}

func TestRunUninstallerInteractiveWiring(t *testing.T) {
	var capturedCfg setupui.Config
	var gotOpts setup.UninstallOptions
	code := runUninstaller([]string{`--run-from-temp=D:\Foolscap`}, uninstallRunner{
		maybeRelaunch:  func() (bool, int, error) { return false, 0, nil },
		scheduleDelete: func() error { return nil },
		resolveDir:     func(cli setup.UninstallCLIArgs) string { return cli.OrigInstallDir },
		isAppRunning:   func() bool { return false },
		perform: func(opts setup.UninstallOptions, _ func(float64, string)) error {
			gotOpts = opts
			return nil
		},
		runUI: func(cfg setupui.Config) int {
			capturedCfg = cfg
			if err := cfg.OnExecute(setupui.Options{InstallDir: cfg.InitialDir, PurgeUserData: false}, nil); err != nil {
				t.Fatalf("OnExecute 返回错误：%v", err)
			}
			return 0
		},
	})
	if code != 0 {
		t.Fatalf("期望退出码 0，实际 %d", code)
	}
	if capturedCfg.Mode != setupui.ModeUninstall || capturedCfg.InitialDir != `D:\Foolscap` {
		t.Fatalf("UI 配置不符合预期：mode=%v dir=%q", capturedCfg.Mode, capturedCfg.InitialDir)
	}
	if gotOpts.InstallDir != `D:\Foolscap` || gotOpts.PurgeUserData {
		t.Fatalf("交互式回调传递参数异常：%+v", gotOpts)
	}
}
