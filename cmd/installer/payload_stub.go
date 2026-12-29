//go:build !embedpayload

// 本文件提供未构建安装包载荷时的空占位，保证全新克隆下 go vet 与 go test 可直接通过。
package main

var (
	compressedAppPayload       []byte
	compressedUninstallPayload []byte
)
