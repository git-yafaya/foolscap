// 本文件实现纯 Go 的 x86_64 COFF .syso 资源对象生成器，用于向 Windows 可执行文件嵌入图标、清单与版本信息。
package setup

import (
	"bytes"
	"encoding/binary"
	"encoding/xml"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
)

const (
	// COFF 头部与节区常量（AMD64）。
	coffMachineAMD64      = 0x8664
	coffSectionFlagData   = 0x40000040 // IMAGE_SCN_CNT_INITIALIZED_DATA | IMAGE_SCN_MEM_READ
	coffSectionAlign4     = 0x00300000 // IMAGE_SCN_ALIGN_4BYTES
	coffRelocAMD64Addr32N = 0x0003     // IMAGE_REL_AMD64_ADDR32NB
	coffSymClassStatic    = 3

	// PE 资源类型 ID（须按升序排布）。
	rtIcon      = 3
	rtGroupIcon = 14
	rtVersion   = 16
	rtManifest  = 24

	// 资源语言与代码页（简体中文 + Unicode UTF-16）。
	rsrcLangZHCN    = 0x0804
	rsrcCharsetUTF16 = 0x04B0

	// ICO 文件结构常量。
	icoHeaderSize     = 6
	icoDirEntrySize   = 16
	icoTypeIcon       = 1
	grpIconEntrySize  = 14
	vsFixedFileSig    = 0xFEEF04BD
	vsFixedStrucVer   = 0x00010000
	vsFixedFlagsMask  = 0x0000003F
	vsFixedOSNTWin32  = 0x00040004
	vsFixedTypeApp    = 0x00000001
	rsrcSubdirBitFlag = 0x80000000
)

type rsrcItem struct {
	resType uint32
	resID   uint32
	langID  uint32
	data    []byte
}

type icoImage struct {
	width      uint8
	height     uint8
	colorCount uint8
	reserved   uint8
	planes     uint16
	bitCount   uint16
	data       []byte
}

// GenerateWindowsSyso 根据图标、描述、版本与提权要求生成 x86_64 COFF .syso 资源文件。
func GenerateWindowsSyso(icoPath, outSysoPath, fileDesc, version string, requireAdmin bool) error {
	if strings.TrimSpace(icoPath) == "" {
		return fmt.Errorf("图标路径不能为空。")
	}
	if strings.TrimSpace(outSysoPath) == "" {
		return fmt.Errorf("输出 .syso 路径不能为空。")
	}

	icoBytes, err := os.ReadFile(icoPath)
	if err != nil {
		return fmt.Errorf("读取图标文件失败：%w", err)
	}
	images, err := parseICO(icoBytes)
	if err != nil {
		return fmt.Errorf("解析图标文件失败：%w", err)
	}

	verParts, ver4, displayVer, err := parseVersionParts(version)
	if err != nil {
		return fmt.Errorf("解析版本号失败：%w", err)
	}
	desc := strings.TrimSpace(fileDesc)
	if desc == "" {
		desc = AppName
	}

	items := make([]rsrcItem, 0, len(images)+3)
	for idx, img := range images {
		items = append(items, rsrcItem{
			resType: rtIcon,
			resID:   uint32(idx + 1),
			langID:  rsrcLangZHCN,
			data:    img.data,
		})
	}
	items = append(items,
		rsrcItem{
			resType: rtGroupIcon,
			resID:   1,
			langID:  rsrcLangZHCN,
			data:    buildGroupIconData(images),
		},
		rsrcItem{
			resType: rtVersion,
			resID:   1,
			langID:  rsrcLangZHCN,
			data:    buildVersionInfoData(verParts, ver4, displayVer, desc),
		},
		rsrcItem{
			resType: rtManifest,
			resID:   1,
			langID:  rsrcLangZHCN,
			data:    buildManifestXML(ver4, desc, requireAdmin),
		},
	)

	coffBytes, err := buildCOFFResourceObject(items)
	if err != nil {
		return fmt.Errorf("构造 COFF 资源对象失败：%w", err)
	}

	if err := os.MkdirAll(filepath.Dir(outSysoPath), 0o755); err != nil {
		return fmt.Errorf("创建 .syso 输出目录失败：%w", err)
	}
	if err := os.WriteFile(outSysoPath, coffBytes, 0o644); err != nil {
		return fmt.Errorf("写入 .syso 文件失败：%w", err)
	}
	return nil
}

// parseICO 解析标准 Windows .ico 文件中的全部图标帧。
func parseICO(raw []byte) ([]icoImage, error) {
	if len(raw) < icoHeaderSize {
		return nil, fmt.Errorf("图标文件长度不足")
	}
	reserved := binary.LittleEndian.Uint16(raw[0:2])
	resType := binary.LittleEndian.Uint16(raw[2:4])
	count := int(binary.LittleEndian.Uint16(raw[4:6]))
	if reserved != 0 || resType != icoTypeIcon || count == 0 {
		return nil, fmt.Errorf("不是有效的 ICO 图标文件")
	}
	dirEnd := icoHeaderSize + count*icoDirEntrySize
	if len(raw) < dirEnd {
		return nil, fmt.Errorf("ICO 目录项不完整")
	}

	images := make([]icoImage, 0, count)
	for i := 0; i < count; i++ {
		off := icoHeaderSize + i*icoDirEntrySize
		bytesInRes := binary.LittleEndian.Uint32(raw[off+8 : off+12])
		imgOffset := binary.LittleEndian.Uint32(raw[off+12 : off+16])
		end := uint64(imgOffset) + uint64(bytesInRes)
		if bytesInRes == 0 || end > uint64(len(raw)) {
			return nil, fmt.Errorf("第 %d 帧图标数据越界", i+1)
		}

		planes := binary.LittleEndian.Uint16(raw[off+4 : off+6])
		bitCount := binary.LittleEndian.Uint16(raw[off+6 : off+8])
		// 部分工具导出的 PNG 图标帧将 planes/bitCount 置 0，补为标准值以免资源管理器回退。
		if planes == 0 {
			planes = 1
		}
		if bitCount == 0 {
			bitCount = 32
		}

		imgData := make([]byte, bytesInRes)
		copy(imgData, raw[imgOffset:imgOffset+bytesInRes])
		images = append(images, icoImage{
			width:      raw[off],
			height:     raw[off+1],
			colorCount: raw[off+2],
			reserved:   raw[off+3],
			planes:     planes,
			bitCount:   bitCount,
			data:       imgData,
		})
	}
	return images, nil
}

// buildGroupIconData 构造 PE RT_GROUP_ICON 资源体（每个目录项为 14 字节，末尾为 RT_ICON 的 16 位 ID）。
func buildGroupIconData(images []icoImage) []byte {
	buf := bytes.NewBuffer(make([]byte, 0, icoHeaderSize+len(images)*grpIconEntrySize))
	_ = binary.Write(buf, binary.LittleEndian, uint16(0))
	_ = binary.Write(buf, binary.LittleEndian, uint16(icoTypeIcon))
	_ = binary.Write(buf, binary.LittleEndian, uint16(len(images)))

	for idx, img := range images {
		buf.WriteByte(img.width)
		buf.WriteByte(img.height)
		buf.WriteByte(img.colorCount)
		buf.WriteByte(img.reserved)
		_ = binary.Write(buf, binary.LittleEndian, img.planes)
		_ = binary.Write(buf, binary.LittleEndian, img.bitCount)
		_ = binary.Write(buf, binary.LittleEndian, uint32(len(img.data)))
		_ = binary.Write(buf, binary.LittleEndian, uint16(idx+1))
	}
	return buf.Bytes()
}

// parseVersionParts 将 "0.1.0" 等版本字符串规范化为四段 16 位数字，便于写入清单与版本资源。
func parseVersionParts(raw string) (parts [4]uint16, ver4 string, display string, err error) {
	cleaned := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(raw), "v"), "V"))
	if cleaned == "" {
		cleaned = Version
	}
	display = cleaned

	tokens := strings.Split(cleaned, ".")
	if len(tokens) > 4 {
		return parts, "", "", fmt.Errorf("版本号段数超过 4 段：%q", raw)
	}
	for i, tok := range tokens {
		v, convErr := strconv.ParseUint(strings.TrimSpace(tok), 10, 16)
		if convErr != nil {
			return parts, "", "", fmt.Errorf("无效的版本号段 %q：%w", tok, convErr)
		}
		parts[i] = uint16(v)
	}
	ver4 = fmt.Sprintf("%d.%d.%d.%d", parts[0], parts[1], parts[2], parts[3])
	return parts, ver4, display, nil
}

// buildManifestXML 生成包含 PerMonitorV2 高分屏感知、Common Controls v6、Win10/11 兼容与可选管理员提权的 UTF-8 清单。
func buildManifestXML(ver4 string, fileDesc string, requireAdmin bool) []byte {
	level := "asInvoker"
	if requireAdmin {
		level = "requireAdministrator"
	}
	var escapedDesc bytes.Buffer
	_ = xml.EscapeText(&escapedDesc, []byte(fileDesc))

	xmlText := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0" xmlns:asmv3="urn:schemas-microsoft-com:asm.v3">
  <assemblyIdentity type="win32" name="Foolscap.Setup" version="%s" processorArchitecture="amd64"/>
  <description>%s</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="%s" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>
    </application>
  </compatibility>
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
  <asmv3:application>
    <asmv3:windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
    </asmv3:windowsSettings>
  </asmv3:application>
</assembly>
`, ver4, escapedDesc.String(), level)

	return []byte(xmlText)
}

// buildVersionInfoData 构造 UTF-16LE 编码的 Windows VS_VERSIONINFO 资源体。
func buildVersionInfoData(verParts [4]uint16, ver4 string, displayVer string, fileDesc string) []byte {
	fixed := buildFixedFileInfo(verParts)

	langHex := fmt.Sprintf("%04x%04x", rsrcLangZHCN, rsrcCharsetUTF16)
	stringEntries := [][2]string{
		{"CompanyName", CompanyName},
		{"FileDescription", fileDesc},
		{"FileVersion", ver4},
		{"InternalName", "foolscap"},
		{"LegalCopyright", Copyright},
		{"ProductName", AppName},
		{"ProductVersion", displayVer},
	}

	stringBlocks := make([][]byte, 0, len(stringEntries))
	for _, kv := range stringEntries {
		stringBlocks = append(stringBlocks, buildVersionStringBlock(kv[0], kv[1]))
	}
	stringTable := buildVersionBlock(langHex, 1, 0, nil, stringBlocks)
	stringFileInfo := buildVersionBlock("StringFileInfo", 1, 0, nil, [][]byte{stringTable})

	var translationVal [4]byte
	binary.LittleEndian.PutUint16(translationVal[0:2], rsrcLangZHCN)
	binary.LittleEndian.PutUint16(translationVal[2:4], rsrcCharsetUTF16)
	varBlock := buildVersionBlock("Translation", 0, uint16(len(translationVal)), translationVal[:], nil)
	varFileInfo := buildVersionBlock("VarFileInfo", 0, 0, nil, [][]byte{varBlock})

	return buildVersionBlock("VS_VERSION_INFO", 0, uint16(len(fixed)), fixed, [][]byte{stringFileInfo, varFileInfo})
}

func buildFixedFileInfo(verParts [4]uint16) []byte {
	fileVerMS := (uint32(verParts[0]) << 16) | uint32(verParts[1])
	fileVerLS := (uint32(verParts[2]) << 16) | uint32(verParts[3])

	buf := bytes.NewBuffer(make([]byte, 0, 52))
	fields := []uint32{
		vsFixedFileSig,
		vsFixedStrucVer,
		fileVerMS,
		fileVerLS,
		fileVerMS,
		fileVerLS,
		vsFixedFlagsMask,
		0,
		vsFixedOSNTWin32,
		vsFixedTypeApp,
		0,
		0,
		0,
	}
	for _, f := range fields {
		_ = binary.Write(buf, binary.LittleEndian, f)
	}
	return buf.Bytes()
}

// buildVersionStringBlock 构造单个 String 子块；按 Win32 规范其 wValueLength 以含终止符的 UTF-16 字符数计。
func buildVersionStringBlock(key, value string) []byte {
	valUnits := utf16.Encode([]rune(value))
	valUnits = append(valUnits, 0)
	valBytes := utf16ToLEBytes(valUnits)
	return buildVersionBlock(key, 1, uint16(len(valUnits)), valBytes, nil)
}

func buildVersionBlock(key string, blockType uint16, valueLen uint16, value []byte, children [][]byte) []byte {
	buf := bytes.NewBuffer(nil)
	// 先占位 wLength，构造完毕后回填。
	_ = binary.Write(buf, binary.LittleEndian, uint16(0))
	_ = binary.Write(buf, binary.LittleEndian, valueLen)
	_ = binary.Write(buf, binary.LittleEndian, blockType)

	keyUnits := utf16.Encode([]rune(key))
	keyUnits = append(keyUnits, 0)
	buf.Write(utf16ToLEBytes(keyUnits))

	if len(value) > 0 {
		padTo4(buf)
		buf.Write(value)
	}
	for _, child := range children {
		padTo4(buf)
		buf.Write(child)
	}

	out := buf.Bytes()
	binary.LittleEndian.PutUint16(out[0:2], uint16(len(out)))
	return out
}

func utf16ToLEBytes(units []uint16) []byte {
	out := make([]byte, len(units)*2)
	for i, u := range units {
		binary.LittleEndian.PutUint16(out[i*2:i*2+2], u)
	}
	return out
}

func padTo4(buf *bytes.Buffer) {
	for buf.Len()%4 != 0 {
		buf.WriteByte(0)
	}
}

type rsrcLangNode struct {
	langID uint32
	data   []byte
}

type rsrcIDNode struct {
	resID uint32
	langs []*rsrcLangNode
}

type rsrcTypeNode struct {
	resType uint32
	ids     []*rsrcIDNode
}

// buildCOFFResourceObject 将资源列表组装为包含单个 .rsrc 节区及重定位表的 AMD64 COFF 对象文件。
func buildCOFFResourceObject(items []rsrcItem) ([]byte, error) {
	if len(items) == 0 {
		return nil, fmt.Errorf("资源列表不能为空")
	}

	tree := buildResourceTree(items)
	rsrcData, relocOffsets := encodeResourceSection(tree)
	if len(relocOffsets) > 0xFFFF {
		return nil, fmt.Errorf("资源重定位数量超出 COFF 上限")
	}

	const (
		coffHeaderSize    = 20
		sectionHeaderSize = 40
		relocEntrySize    = 10
		symbolEntrySize   = 18
	)

	rawDataOffset := uint32(coffHeaderSize + sectionHeaderSize)
	relocOffset := rawDataOffset + uint32(len(rsrcData))
	symTableOffset := relocOffset + uint32(len(relocOffsets)*relocEntrySize)

	out := bytes.NewBuffer(make([]byte, 0, int(symTableOffset)+symbolEntrySize+4))

	// 1. COFF 文件头（20 字节）。
	_ = binary.Write(out, binary.LittleEndian, uint16(coffMachineAMD64))
	_ = binary.Write(out, binary.LittleEndian, uint16(1))
	_ = binary.Write(out, binary.LittleEndian, uint32(0))
	_ = binary.Write(out, binary.LittleEndian, symTableOffset)
	_ = binary.Write(out, binary.LittleEndian, uint32(1))
	_ = binary.Write(out, binary.LittleEndian, uint16(0))
	_ = binary.Write(out, binary.LittleEndian, uint16(0))

	// 2. .rsrc 节区头（40 字节）。
	var secName [8]byte
	copy(secName[:], ".rsrc")
	out.Write(secName[:])
	_ = binary.Write(out, binary.LittleEndian, uint32(0))
	_ = binary.Write(out, binary.LittleEndian, uint32(0))
	_ = binary.Write(out, binary.LittleEndian, uint32(len(rsrcData)))
	_ = binary.Write(out, binary.LittleEndian, rawDataOffset)
	_ = binary.Write(out, binary.LittleEndian, relocOffset)
	_ = binary.Write(out, binary.LittleEndian, uint32(0))
	_ = binary.Write(out, binary.LittleEndian, uint16(len(relocOffsets)))
	_ = binary.Write(out, binary.LittleEndian, uint16(0))
	_ = binary.Write(out, binary.LittleEndian, uint32(coffSectionFlagData|coffSectionAlign4))

	// 3. .rsrc 节区原始字节。
	out.Write(rsrcData)

	// 4. COFF 重定位表：将每个 IMAGE_RESOURCE_DATA_ENTRY.OffsetToData 绑定到 .rsrc 节区的相对 RVA。
	for _, off := range relocOffsets {
		_ = binary.Write(out, binary.LittleEndian, off)
		_ = binary.Write(out, binary.LittleEndian, uint32(0))
		_ = binary.Write(out, binary.LittleEndian, uint16(coffRelocAMD64Addr32N))
	}

	// 5. COFF 符号表（1 条 .rsrc 节区符号，18 字节）。
	out.Write(secName[:])
	_ = binary.Write(out, binary.LittleEndian, uint32(0))
	_ = binary.Write(out, binary.LittleEndian, int16(1))
	_ = binary.Write(out, binary.LittleEndian, uint16(0))
	out.WriteByte(coffSymClassStatic)
	out.WriteByte(0)

	// 6. 空字符串表（4 字节长度头 = 4）。
	_ = binary.Write(out, binary.LittleEndian, uint32(4))

	return out.Bytes(), nil
}

func buildResourceTree(items []rsrcItem) []*rsrcTypeNode {
	typeMap := make(map[uint32]*rsrcTypeNode)
	for _, it := range items {
		tNode, ok := typeMap[it.resType]
		if !ok {
			tNode = &rsrcTypeNode{resType: it.resType}
			typeMap[it.resType] = tNode
		}
		var idNode *rsrcIDNode
		for _, existing := range tNode.ids {
			if existing.resID == it.resID {
				idNode = existing
				break
			}
		}
		if idNode == nil {
			idNode = &rsrcIDNode{resID: it.resID}
			tNode.ids = append(tNode.ids, idNode)
		}
		idNode.langs = append(idNode.langs, &rsrcLangNode{
			langID: it.langID,
			data:   it.data,
		})
	}

	types := make([]*rsrcTypeNode, 0, len(typeMap))
	for _, tNode := range typeMap {
		sort.Slice(tNode.ids, func(i, j int) bool { return tNode.ids[i].resID < tNode.ids[j].resID })
		for _, idNode := range tNode.ids {
			sort.Slice(idNode.langs, func(i, j int) bool { return idNode.langs[i].langID < idNode.langs[j].langID })
		}
		types = append(types, tNode)
	}
	sort.Slice(types, func(i, j int) bool { return types[i].resType < types[j].resType })
	return types
}

// encodeResourceSection 线性排布三层资源目录、数据描述项与原始载荷，并返回全部需要重定位的 OffsetToData 偏移。
func encodeResourceSection(types []*rsrcTypeNode) ([]byte, []uint32) {
	const (
		dirHeaderSize = 16
		dirEntrySize  = 8
		dataEntrySize = 16
	)

	// 第一阶段：预先计算各目录表、数据描述项与原始载荷在 .rsrc 内的精确偏移。
	cursor := uint32(0)

	// 根（类型）目录。
	cursor += dirHeaderSize + uint32(len(types))*dirEntrySize

	// 二级（ID）目录偏移表。
	idDirOffsets := make([]uint32, len(types))
	for i, tNode := range types {
		idDirOffsets[i] = cursor
		cursor += dirHeaderSize + uint32(len(tNode.ids))*dirEntrySize
	}

	// 三级（语言）目录偏移表。
	langDirOffsets := make([][]uint32, len(types))
	totalLeafCount := 0
	for i, tNode := range types {
		langDirOffsets[i] = make([]uint32, len(tNode.ids))
		for j, idNode := range tNode.ids {
			langDirOffsets[i][j] = cursor
			cursor += dirHeaderSize + uint32(len(idNode.langs))*dirEntrySize
			totalLeafCount += len(idNode.langs)
		}
	}

	// IMAGE_RESOURCE_DATA_ENTRY 偏移表。
	dataEntryOffsets := make([][][]uint32, len(types))
	for i, tNode := range types {
		dataEntryOffsets[i] = make([][]uint32, len(tNode.ids))
		for j, idNode := range tNode.ids {
			dataEntryOffsets[i][j] = make([]uint32, len(idNode.langs))
			for k := range idNode.langs {
				dataEntryOffsets[i][j][k] = cursor
				cursor += dataEntrySize
			}
		}
	}

	// 载荷偏移表（每段按 4 字节对齐）。
	payloadOffsets := make([][][]uint32, len(types))
	for i, tNode := range types {
		payloadOffsets[i] = make([][]uint32, len(tNode.ids))
		for j, idNode := range tNode.ids {
			payloadOffsets[i][j] = make([]uint32, len(idNode.langs))
			for k, langNode := range idNode.langs {
				cursor = align4(cursor)
				payloadOffsets[i][j][k] = cursor
				cursor += uint32(len(langNode.data))
			}
		}
	}
	totalSize := align4(cursor)

	// 第二阶段：按预计算偏移顺序写入二进制数据。
	buf := bytes.NewBuffer(make([]byte, 0, totalSize))
	relocs := make([]uint32, 0, totalLeafCount)

	writeDirHeader(buf, len(types))
	for i, tNode := range types {
		writeDirEntry(buf, tNode.resType, rsrcSubdirBitFlag|idDirOffsets[i])
	}

	for i, tNode := range types {
		writeDirHeader(buf, len(tNode.ids))
		for j, idNode := range tNode.ids {
			writeDirEntry(buf, idNode.resID, rsrcSubdirBitFlag|langDirOffsets[i][j])
		}
	}

	for i, tNode := range types {
		for j, idNode := range tNode.ids {
			writeDirHeader(buf, len(idNode.langs))
			for k, langNode := range idNode.langs {
				writeDirEntry(buf, langNode.langID, dataEntryOffsets[i][j][k])
			}
		}
	}

	for i, tNode := range types {
		for j, idNode := range tNode.ids {
			for k, langNode := range idNode.langs {
				relocs = append(relocs, uint32(buf.Len()))
				_ = binary.Write(buf, binary.LittleEndian, payloadOffsets[i][j][k])
				_ = binary.Write(buf, binary.LittleEndian, uint32(len(langNode.data)))
				_ = binary.Write(buf, binary.LittleEndian, uint32(0))
				_ = binary.Write(buf, binary.LittleEndian, uint32(0))
			}
		}
	}

	for _, tNode := range types {
		for _, idNode := range tNode.ids {
			for _, langNode := range idNode.langs {
				padTo4(buf)
				buf.Write(langNode.data)
			}
		}
	}
	padTo4(buf)

	return buf.Bytes(), relocs
}

func writeDirHeader(buf *bytes.Buffer, idEntries int) {
	_ = binary.Write(buf, binary.LittleEndian, uint32(0))
	_ = binary.Write(buf, binary.LittleEndian, uint32(0))
	_ = binary.Write(buf, binary.LittleEndian, uint16(0))
	_ = binary.Write(buf, binary.LittleEndian, uint16(0))
	_ = binary.Write(buf, binary.LittleEndian, uint16(0))
	_ = binary.Write(buf, binary.LittleEndian, uint16(idEntries))
}

func writeDirEntry(buf *bytes.Buffer, id uint32, offset uint32) {
	_ = binary.Write(buf, binary.LittleEndian, id)
	_ = binary.Write(buf, binary.LittleEndian, offset)
}

func align4(n uint32) uint32 {
	if rem := n % 4; rem != 0 {
		return n + (4 - rem)
	}
	return n
}
