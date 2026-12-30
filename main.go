// 本文件是稿纸桌面端入口，负责配置 Wails 窗口、单实例锁与文件拖放。
package main

import (
	"log"
	"os"

	"foolscap/frontend"
	"foolscap/internal/desktop"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

const (
	appTitle               = "稿纸"
	defaultWindowWidth     = 1040
	defaultWindowHeight    = 720
	minWindowWidth         = 480
	minWindowHeight        = 320
	paperLightR            = 0xf3
	paperLightG            = 0xf6
	paperLightB            = 0xf1
	singleInstanceUniqueID = "foolscap-d8e1a9b2-7c4e-4f2a-9b5a-1c3d5e7f9a0b"
)

func main() {
	// 在单实例检测向首实例转发消息前先交出前台激活权，确保已有窗口能弹出到最前。
	desktop.AllowAnySetForeground()

	wd, _ := os.Getwd()
	launch := desktop.ParseLaunchOptions(os.Args[1:], wd)

	alreadyRunning, releaseRunningMutex := desktop.AcquireRunningInstanceMutex()
	defer releaseRunningMutex()

	gotPrimaryMutex := false
	releasePrimaryMutex := func() {}
	if !launch.ForceNewWindow() {
		gotPrimaryMutex, releasePrimaryMutex = desktop.AcquirePrimaryWindowMutex()
	}
	defer releasePrimaryMutex()

	isSecondary, enableSingleInstanceLock := desktop.ResolveWindowRole(launch, gotPrimaryMutex, alreadyRunning)
	app := desktop.NewAppWithLaunch(launch, isSecondary, alreadyRunning)

	var singleInstanceLock *options.SingleInstanceLock
	if enableSingleInstanceLock {
		singleInstanceLock = &options.SingleInstanceLock{
			UniqueId:               singleInstanceUniqueID,
			OnSecondInstanceLaunch: app.OnSecondInstanceLaunch,
		}
	}

	err := wails.Run(&options.App{
		Title:            appTitle,
		Width:            defaultWindowWidth,
		Height:           defaultWindowHeight,
		MinWidth:         minWindowWidth,
		MinHeight:        minWindowHeight,
		Frameless:        true,
		BackgroundColour: options.NewRGB(paperLightR, paperLightG, paperLightB),
		AssetServer: &assetserver.Options{
			Assets:  frontend.Assets,
			Handler: app.BlobHTTPHandler(),
		},
		DragAndDrop: &options.DragAndDrop{
			EnableFileDrop: true,
			// Windows 下 Wails 的 OnFileDrop 依赖 WebView2 外部拖放事件，不能关闭 WebViewDrop。
			DisableWebViewDrop: false,
		},
		SingleInstanceLock: singleInstanceLock,
		OnStartup:          app.Startup,
		OnDomReady:         app.DomReady,
		OnBeforeClose:      app.BeforeClose,
		OnShutdown:         app.Shutdown,
		Bind: []interface{}{
			app,
		},
		Windows: &windows.Options{
			// 禁用 WebView2 页面缩放，交由前端字号命令接管 Ctrl+加减号与 Ctrl+0。
			IsZoomControlEnabled: false,
			DisablePinchZoom:     true,
		},
	})
	if err != nil {
		log.Fatal(err)
	}
}
