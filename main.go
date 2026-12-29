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
	wd, _ := os.Getwd()
	app := desktop.NewApp(desktop.ResolveCLIPaths(os.Args[1:], wd))

	err := wails.Run(&options.App{
		Title:            appTitle,
		Width:            defaultWindowWidth,
		Height:           defaultWindowHeight,
		MinWidth:         minWindowWidth,
		MinHeight:        minWindowHeight,
		Frameless:        true,
		BackgroundColour: options.NewRGB(paperLightR, paperLightG, paperLightB),
		AssetServer: &assetserver.Options{
			Assets: frontend.Assets,
		},
		DragAndDrop: &options.DragAndDrop{
			EnableFileDrop: true,
			// Windows 下 Wails 的 OnFileDrop 依赖 WebView2 外部拖放事件，不能关闭 WebViewDrop。
			DisableWebViewDrop: false,
		},
		SingleInstanceLock: &options.SingleInstanceLock{
			UniqueId:               singleInstanceUniqueID,
			OnSecondInstanceLaunch: app.OnSecondInstanceLaunch,
		},
		OnStartup:     app.Startup,
		OnBeforeClose: app.BeforeClose,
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
