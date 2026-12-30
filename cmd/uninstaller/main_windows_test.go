//go:build windows

// 本文件测试卸载程序入口的临时副本转发、启动错误提示、静默模式退出码及图形界面参数 wiring。
package main

import (
	"errors"
	"fmt"
	"strings"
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
		perform:      func(setup.UninstallOptions, func(float64, string)) (setup.UninstallOutcome, error) { return setup.UninstallOutcome{}, nil },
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

func TestRunUninstallerStartupRelaunchError(t *testing.T) {
	t.Run("交互模式弹出错误提示并返回非零退出码", func(t *testing.T) {
		var gotTitle, gotMsg string
		dialogCalled := false
		uiCalled := false
		code := runUninstaller(nil, uninstallRunner{
			maybeRelaunch: func() (bool, int, error) {
				return false, 1, errors.New("access denied")
			},
			showStartupError: func(title, msg string) {
				dialogCalled = true
				gotTitle = title
				gotMsg = msg
			},
			scheduleDelete: func() error { return nil },
			resolveDir:     func(setup.UninstallCLIArgs) string { return `D:\Foolscap` },
			isAppRunning:   func() bool { return false },
			perform:        func(setup.UninstallOptions, func(float64, string)) (setup.UninstallOutcome, error) { return setup.UninstallOutcome{}, nil },
			runUI: func(setupui.Config) int {
				uiCalled = true
				return 0
			},
		})
		if code != exitCodeError {
			t.Fatalf("期望退出码 %d，实际 %d", exitCodeError, code)
		}
		if !dialogCalled {
			t.Fatal("交互模式启动失败应调用 showStartupError 弹窗提示")
		}
		if uiCalled {
			t.Fatal("启动失败后不应继续打开图形界面")
		}
		if gotTitle == "" || !strings.Contains(gotMsg, "access denied") || !strings.Contains(gotMsg, "%TEMP%") {
			t.Fatalf("错误提示内容不完整：title=%q msg=%q", gotTitle, gotMsg)
		}
	})

	t.Run("静默模式不弹窗且返回非零退出码", func(t *testing.T) {
		dialogCalled := false
		code := runUninstaller([]string{"/S"}, uninstallRunner{
			maybeRelaunch: func() (bool, int, error) {
				return false, 1, errors.New("temp unwritable")
			},
			showStartupError: func(string, string) {
				dialogCalled = true
			},
			scheduleDelete: func() error { return nil },
			resolveDir:     func(setup.UninstallCLIArgs) string { return `D:\Foolscap` },
			isAppRunning:   func() bool { return false },
			perform:        func(setup.UninstallOptions, func(float64, string)) (setup.UninstallOutcome, error) { return setup.UninstallOutcome{}, nil },
			runUI:          func(setupui.Config) int { return 0 },
		})
		if code != exitCodeError {
			t.Fatalf("静默模式期望退出码 %d，实际 %d", exitCodeError, code)
		}
		if dialogCalled {
			t.Fatal("静默模式 /S 不应弹出任何错误窗口")
		}
	})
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
			perform: func(setup.UninstallOptions, func(float64, string)) (setup.UninstallOutcome, error) {
				performCalled = true
				return setup.UninstallOutcome{}, nil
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
			perform: func(opts setup.UninstallOptions, _ func(float64, string)) (setup.UninstallOutcome, error) {
				gotOpts = opts
				return setup.UninstallOutcome{UserDataPurged: opts.PurgeUserData}, nil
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
			perform: func(setup.UninstallOptions, func(float64, string)) (setup.UninstallOutcome, error) {
				return setup.UninstallOutcome{}, fmt.Errorf("failed: %w", setup.ErrAppRunning)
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
			perform: func(setup.UninstallOptions, func(float64, string)) (setup.UninstallOutcome, error) {
				return setup.UninstallOutcome{}, errors.New("boom")
			},
			runUI: func(setupui.Config) int { return 0 },
		})
		if code != exitCodeError {
			t.Fatalf("普通错误应返回 %d，实际 %d", exitCodeError, code)
		}
	})
}

func TestRunUninstallerInteractiveWiring(t *testing.T) {
	cases := []struct {
		name       string
		purgeOpt   bool
		outcome    setup.UninstallOutcome
		wantDetail string
	}{
		{
			name:       "未勾选清理数据时展示常规完成提示",
			purgeOpt:   false,
			outcome:    setup.UninstallOutcome{UserDataPurged: false},
			wantDetail: "已从本机移除稿纸。",
		},
		{
			name:       "成功清理用户数据时展示含个人数据提示",
			purgeOpt:   true,
			outcome:    setup.UninstallOutcome{UserDataPurged: true},
			wantDetail: "已从本机移除稿纸及个人数据。",
		},
		{
			name:     "跨账号授权跳过清理时如实展示跳过提示",
			purgeOpt: true,
			outcome: setup.UninstallOutcome{
				UserDataPurged:      false,
				UserDataSkippedNote: `已从本机移除稿纸；当前为跨账号管理员授权，未自动清理原账号数据（位于 %AppData%\Foolscap）。`,
			},
			wantDetail: `已从本机移除稿纸；当前为跨账号管理员授权，未自动清理原账号数据（位于 %AppData%\Foolscap）。`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var capturedCfg setupui.Config
			var gotOpts setup.UninstallOptions
			var gotDetail string
			code := runUninstaller([]string{`--run-from-temp=D:\Foolscap`}, uninstallRunner{
				maybeRelaunch:  func() (bool, int, error) { return false, 0, nil },
				scheduleDelete: func() error { return nil },
				resolveDir:     func(cli setup.UninstallCLIArgs) string { return cli.OrigInstallDir },
				isAppRunning:   func() bool { return false },
				perform: func(opts setup.UninstallOptions, _ func(float64, string)) (setup.UninstallOutcome, error) {
					gotOpts = opts
					return tc.outcome, nil
				},
				runUI: func(cfg setupui.Config) int {
					capturedCfg = cfg
					uiOpts := setupui.Options{InstallDir: cfg.InitialDir, PurgeUserData: tc.purgeOpt}
					if err := cfg.OnExecute(uiOpts, nil); err != nil {
						t.Fatalf("OnExecute 返回错误：%v", err)
					}
					if cfg.DoneDetailText == nil {
						t.Fatal("未设置 DoneDetailText 回调")
					}
					gotDetail = cfg.DoneDetailText(uiOpts)
					return 0
				},
			})
			if code != 0 {
				t.Fatalf("期望退出码 0，实际 %d", code)
			}
			if capturedCfg.Mode != setupui.ModeUninstall || capturedCfg.InitialDir != `D:\Foolscap` {
				t.Fatalf("UI 配置不符合预期：mode=%v dir=%q", capturedCfg.Mode, capturedCfg.InitialDir)
			}
			if gotOpts.InstallDir != `D:\Foolscap` || gotOpts.PurgeUserData != tc.purgeOpt {
				t.Fatalf("交互式回调传递参数异常：%+v", gotOpts)
			}
			if gotDetail != tc.wantDetail {
				t.Fatalf("DoneDetailText = %q, want %q", gotDetail, tc.wantDetail)
			}
		})
	}
}

func TestDefaultUninstallRunnerAndPurgeSizeFormatting(t *testing.T) {
	r := defaultUninstallRunner()
	if r.estimateUserData == nil {
		t.Fatal("defaultUninstallRunner 未接入用户数据体积估算函数")
	}
	if (mbSetForeground | mbTopmost) == mbSetForeground {
		t.Fatal("卸载启动错误弹窗标志必须包含 MB_TOPMOST")
	}

	cases := []struct {
		name  string
		bytes uint64
		ok    bool
		want  string
	}{
		{
			name:  "无法估算时展示路径说明",
			bytes: 0,
			ok:    false,
			want:  `个人偏好、草稿、下载字体与红笔标注（%AppData%\Foolscap）`,
		},
		{
			name:  "零字节展示无数据",
			bytes: 0,
			ok:    true,
			want:  "个人偏好、草稿、下载字体与红笔标注（当前无数据）",
		},
		{
			name:  "小于100KB展示不足0.1MB",
			bytes: 40 * 1024,
			ok:    true,
			want:  "个人偏好、草稿、下载字体与红笔标注（不足 0.1 MB）",
		},
		{
			name:  "正常体积展示格式化大小",
			bytes: 12*1024*1024 + 512*1024,
			ok:    true,
			want:  "个人偏好、草稿、下载字体与红笔标注（约 12 MB）",
		},
		{
			name:  "兆字节一位小数展示",
			bytes: 3*1024*1024 + 512*1024,
			ok:    true,
			want:  "个人偏好、草稿、下载字体与红笔标注（约 3.5 MB）",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := formatPurgeSubLabel(tc.bytes, tc.ok); got != tc.want {
				t.Fatalf("formatPurgeSubLabel(%d, %v) = %q, want %q", tc.bytes, tc.ok, got, tc.want)
			}
		})
	}

	// 验证 runUninstaller 将估算结果透传至 setupui.Config.PurgeSubLabel。
	var gotSubLabel string
	code := runUninstaller([]string{`--run-from-temp=D:\Foolscap`}, uninstallRunner{
		maybeRelaunch:    func() (bool, int, error) { return false, 0, nil },
		scheduleDelete:   func() error { return nil },
		resolveDir:       func(cli setup.UninstallCLIArgs) string { return cli.OrigInstallDir },
		isAppRunning:     func() bool { return false },
		estimateUserData: func() (uint64, bool) { return 4 * 1024 * 1024, true },
		perform:          func(setup.UninstallOptions, func(float64, string)) (setup.UninstallOutcome, error) { return setup.UninstallOutcome{}, nil },
		runUI: func(cfg setupui.Config) int {
			gotSubLabel = cfg.PurgeSubLabel
			return 0
		},
	})
	if code != 0 {
		t.Fatalf("期望退出码 0，实际 %d", code)
	}
	if gotSubLabel != "个人偏好、草稿、下载字体与红笔标注（约 4.0 MB）" {
		t.Fatalf("PurgeSubLabel = %q, want 约 4.0 MB 文案", gotSubLabel)
	}
}
