//go:build !desktop && !dev && !production

// 本文件提供未构建前端时的空资源占位，保证 go test 与绑定生成可独立运行。
package frontend

import "embed"

var Assets embed.FS
