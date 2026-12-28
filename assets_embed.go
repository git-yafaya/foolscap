//go:build desktop || dev || production

// 本文件在 Wails 开发与打包模式下嵌入前端静态资源。
package main

import "embed"

//go:embed all:frontend/dist
var assets embed.FS
