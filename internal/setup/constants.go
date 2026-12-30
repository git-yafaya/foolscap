// 本文件定义稿纸安装与卸载流程共用的元数据常量、错误标识与公开配置类型。
package setup

import "errors"

const (
	// AppName 为产品中文名称，用于界面展示、快捷方式与卸载注册表。
	AppName = "稿纸"
	// CompanyName 为纯英文目录名标识，用于安装路径避免中文路径问题。
	CompanyName = "Foolscap"
	// Publisher 为作者与发布者标识，用于卸载注册表 Publisher 与版本信息 CompanyName 字段。
	Publisher = "git-yafaya"
	// ExeName 为主程序可执行文件名。
	ExeName = "foolscap.exe"
	// UninstallExeName 为卸载程序可执行文件名。
	UninstallExeName = "uninstall.exe"
	// Version 为当前产品版本号。
	Version = "0.8.9"
	// Copyright 为版本信息中的版权声明。
	Copyright = "Copyright © 2026 git-yafaya"
	// AppDescription 为快捷方式与文件版本信息的简短描述。
	AppDescription = "面向 Windows 的简洁文本编辑器"
	// UninstallRegKey 为 Windows“已安装的应用”注册表子键路径。
	UninstallRegKey = `Software\Microsoft\Windows\CurrentVersion\Uninstall\Foolscap稿纸`
	// PreviousVersionValueName 为升级安装时记录原版本号的注册表值名，供新版本首次启动展示更新内容。
	PreviousVersionValueName = "PreviousVersion"
	// SingleInstanceMutex 为 Wails v2 单实例锁在 Windows 下创建的命名互斥体名称。
	SingleInstanceMutex = "wails-app-foolscap-d8e1a9b2-7c4e-4f2a-9b5a-1c3d5e7f9a0bsim"
	// RunningInstanceMutex 为所有稿纸主程序实例（含单标签与拖出副窗口）共同持有的命名互斥体名称。
	RunningInstanceMutex = "foolscap-running-instance-d8e1a9b2-7c4e-4f2a-9b5a-1c3d5e7f9a0b"
	// PrimaryWindowMutex 为唯一有权读写主草稿 drafts.json 的主窗口独占持有的命名互斥体名称。
	PrimaryWindowMutex = "foolscap-primary-window-d8e1a9b2-7c4e-4f2a-9b5a-1c3d5e7f9a0b"
	// StoreLockMutex 为多窗口并发合并 preferences.json 与 annotations.json 时使用的跨进程命名互斥体名称。
	StoreLockMutex = "foolscap-store-lock-d8e1a9b2-7c4e-4f2a-9b5a-1c3d5e7f9a0b"
	// AppDataDirName 为 %AppData% 下保存草稿与个人偏好的目录名。
	AppDataDirName = "Foolscap"
	// ProgID 为稿纸注册为默认程序时使用的文档类型标识。
	ProgID = "Foolscap.Document"
	// RegisteredAppKey 为 Windows“默认应用”注册表中的程序键名。
	RegisteredAppKey = "Foolscap"
	// CapabilitiesRegKey 为 Windows 10/11 默认应用能力声明注册表路径。
	CapabilitiesRegKey = `Software\Foolscap\Capabilities`

	// ExitCodeRunning 表示静默模式下检测到稿纸正在运行而中止的退出码。
	ExitCodeRunning = 2
)

// ErrAppRunning 表示检测到稿纸正在运行，无法覆盖或删除程序文件。
var ErrAppRunning = errors.New("稿纸正在运行，请先关闭窗口以保存草稿后再试。")

// OpenWithExtensions 为注册到右键“打开方式”候选列表的 33 种文本与代码后缀。
var OpenWithExtensions = []string{
	".txt",
	".md",
	".markdown",
	".json",
	".yaml",
	".yml",
	".toml",
	".ini",
	".cfg",
	".conf",
	".log",
	".csv",
	".xml",
	".html",
	".css",
	".js",
	".mjs",
	".ts",
	".tsx",
	".jsx",
	".py",
	".go",
	".rs",
	".c",
	".h",
	".cpp",
	".java",
	".cs",
	".sh",
	".bat",
	".cmd",
	".ps1",
	".sql",
}

// DefaultAppExtensions 为勾选“设为默认程序”时关联的安全文本、Markdown 与配置文件后缀（不包含网页与可执行脚本）。
var DefaultAppExtensions = []string{
	".txt",
	".md",
	".markdown",
	".log",
	".ini",
	".cfg",
	".conf",
	".toml",
	".yaml",
	".yml",
	".json",
}

// InstallCLIArgs 表示安装程序命令行参数的解析结果。
type InstallCLIArgs struct {
	Silent     bool
	SetDefault bool
	InstallDir string
	TargetDir  string
	WaitPID    int
	Relaunch   bool
}

// UninstallCLIArgs 表示卸载程序命令行参数的解析结果。
type UninstallCLIArgs struct {
	Silent         bool
	PurgeUserData  bool
	RunFromTemp    bool
	OrigInstallDir string
}

// InstallOptions 表示执行安装时的配置选项。
type InstallOptions struct {
	InstallDir       string
	DesktopShortcut  bool
	RegisterOpenWith bool
	SetDefaultApp    bool
	// RemoveUnselected 为 true 时，未勾选的项目会从系统中移除；静默安装与自动更新保持 false，只沿用原有设置。
	RemoveUnselected bool
}

// UninstallOptions 表示执行卸载时的配置选项。
type UninstallOptions struct {
	InstallDir    string
	PurgeUserData bool
}
