//go:build !windows

// 本文件提供非 Windows 平台下的原子文件替换实现。
package desktop

import "os"

// replaceFileAtomic 将同目录下的临时文件原子重命名为目标文件。
func replaceFileAtomic(src, dst string) error {
	return os.Rename(src, dst)
}

// moveFileAtomic 在非 Windows 平台下将源文件原子重命名为目标路径。
func moveFileAtomic(src, dst string) error {
	return os.Rename(src, dst)
}
