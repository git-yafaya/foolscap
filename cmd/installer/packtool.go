//go:build ignore

// 本文件是安装包构建辅助工具，由 build/windows/build_installer.ps1 通过 go run 调用，负责生成 .syso 资源与压缩内嵌载荷。
package main

import (
	"compress/zlib"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"

	"foolscap/internal/setup"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "用法：packtool.go <syso|compress|compress-batch> [flags]")
		os.Exit(2)
	}

	var err error
	switch os.Args[1] {
	case "syso":
		err = runSyso(os.Args[2:])
	case "compress":
		err = runCompress(os.Args[2:])
	case "compress-batch":
		err = runCompressBatch(os.Args[2:])
	default:
		err = fmt.Errorf("未知子命令：%s", os.Args[1])
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "packtool: %v\n", err)
		os.Exit(1)
	}
}

// runSyso 生成嵌入图标、PerMonitorV2 清单、管理员提权与版本信息的 COFF .syso 文件。
func runSyso(args []string) error {
	fs := flag.NewFlagSet("syso", flag.ContinueOnError)
	ico := fs.String("ico", "build/windows/icon.ico", "ICO 图标路径")
	out := fs.String("out", "", "输出 .syso 文件路径")
	role := fs.String("role", "", "目标角色（installer 或 uninstaller），用于默认中文描述")
	desc := fs.String("desc", "", "自定义文件描述")
	version := fs.String("version", setup.Version, "版本号")
	admin := fs.Bool("admin", true, "是否声明 requireAdministrator")
	if err := fs.Parse(args); err != nil {
		return err
	}

	fileDesc := *desc
	if fileDesc == "" {
		switch *role {
		case "installer":
			fileDesc = "稿纸安装程序"
		case "uninstaller":
			fileDesc = "稿纸卸载程序"
		default:
			fileDesc = setup.AppName
		}
	}
	return setup.GenerateWindowsSyso(*ico, *out, fileDesc, *version, *admin)
}

// runCompress 使用最高压缩率 zlib 压缩输入文件并写入目标路径。
func runCompress(args []string) error {
	fs := flag.NewFlagSet("compress", flag.ContinueOnError)
	inPath := fs.String("in", "", "输入文件路径")
	outPath := fs.String("out", "", "输出压缩文件路径")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *inPath == "" || *outPath == "" {
		return fmt.Errorf("必须同时指定 -in 与 -out")
	}
	return compressFile(*inPath, *outPath)
}

// runCompressBatch 并发压缩多组 <输入路径> <输出路径> 文件，缩短打包耗时。
func runCompressBatch(args []string) error {
	if len(args) == 0 || len(args)%2 != 0 {
		return fmt.Errorf("compress-batch 需要成对的 <in> <out> 参数")
	}
	errs := make([]error, len(args)/2)
	var wg sync.WaitGroup
	for i := 0; i < len(args); i += 2 {
		idx := i / 2
		inPath, outPath := args[i], args[i+1]
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[idx] = compressFile(inPath, outPath)
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

// compressFile 使用最高压缩率 zlib 压缩单个文件并写入目标路径。
func compressFile(inPath string, outPath string) error {
	inFile, err := os.Open(inPath)
	if err != nil {
		return fmt.Errorf("打开输入文件失败：%w", err)
	}
	defer inFile.Close()

	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return fmt.Errorf("创建输出目录失败：%w", err)
	}
	outFile, err := os.Create(outPath)
	if err != nil {
		return fmt.Errorf("创建输出文件失败：%w", err)
	}

	zw, err := zlib.NewWriterLevel(outFile, zlib.BestCompression)
	if err != nil {
		_ = outFile.Close()
		_ = os.Remove(outPath)
		return fmt.Errorf("初始化 zlib 压缩器失败：%w", err)
	}
	if _, err := io.Copy(zw, inFile); err != nil {
		_ = zw.Close()
		_ = outFile.Close()
		_ = os.Remove(outPath)
		return fmt.Errorf("压缩文件内容失败：%w", err)
	}
	if err := zw.Close(); err != nil {
		_ = outFile.Close()
		_ = os.Remove(outPath)
		return fmt.Errorf("结束 zlib 压缩流失败：%w", err)
	}
	if err := outFile.Close(); err != nil {
		_ = os.Remove(outPath)
		return fmt.Errorf("关闭输出文件失败：%w", err)
	}
	return nil
}
