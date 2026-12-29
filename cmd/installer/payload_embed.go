//go:build embedpayload

// 本文件在安装包构建阶段嵌入压缩后的主程序与卸载程序载荷。
package main

import _ "embed"

//go:embed payload/foolscap.exe.zlib
var compressedAppPayload []byte

//go:embed payload/uninstall.exe.zlib
var compressedUninstallPayload []byte
