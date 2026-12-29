// 本文件负责解压安装包内嵌的 zlib 压缩载荷。
package main

import (
	"bytes"
	"compress/zlib"
	"fmt"
	"io"
)

// decompressPayload 解压内嵌的 zlib 压缩字节流；未嵌入或数据损坏时返回可读中文错误。
func decompressPayload(compressed []byte, name string) ([]byte, error) {
	if len(compressed) == 0 {
		return nil, fmt.Errorf("安装包未嵌入“%s”程序数据，请使用 build/windows/build_installer.ps1 构建完整安装包。", name)
	}
	r, err := zlib.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return nil, fmt.Errorf("解压“%s”失败：%w", name, err)
	}
	defer r.Close()

	raw, err := io.ReadAll(r)
	if err != nil {
		return nil, fmt.Errorf("读取“%s”解压内容失败：%w", name, err)
	}
	if len(raw) == 0 {
		return nil, fmt.Errorf("解压后的“%s”内容为空。", name)
	}
	return raw, nil
}
