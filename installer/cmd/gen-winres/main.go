package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"encoding/xml"
	"flag"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"

	mui "github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
)

// Place 256px first so Windows shells/frameworks that pick the first ICO entry stay crisp on HiDPI,
// followed by exact taskbar scaling steps (100%–200% DPI).
var windowsIconSizes = []int{256, 128, 96, 72, 64, 48, 36, 32, 24, 16}

type mygoConfig struct {
	Name       string `json:"name"`
	Slug       string `json:"slug"`
	Identifier string `json:"identifier"`
	Version    string `json:"version"`
	Copyright  string `json:"copyright"`
	Publisher  string `json:"publisher"`
}

func main() {
	arch := flag.String("arch", "amd64", "target Windows GOARCH (amd64 or arm64)")
	outPath := flag.String("out", "", "output .syso path (defaults to rsrc_windows_<arch>.syso)")
	configPath := flag.String("config", "mygo.json", "path to mygo.json metadata")
	nameOverride := flag.String("name", "", "override FileDescription / ProductName")
	slugOverride := flag.String("slug", "", "override InternalName / OriginalFilename base")
	idOverride := flag.String("identifier", "", "override Win32 assemblyIdentity name")
	verOverride := flag.String("version", "", "override FileVersion / ProductVersion")
	psIconsDir := flag.String("ps-icons", "", "if set, also rasterize Photoshop UXP PNG icons into this directory")
	includeDocIcon := flag.Bool("doc-icon", true, "embed .hjps document icon as Windows resource icon group #2")
	skipSyso := flag.Bool("skip-syso", false, "skip generating Windows .syso file")
	flag.Parse()

	if *psIconsDir != "" {
		if err := generatePSIcons(*psIconsDir); err != nil {
			fmt.Fprintf(os.Stderr, "generate PS icons failed: %v\n", err)
			os.Exit(1)
		}
	}

	if *skipSyso {
		return
	}

	cfg, err := loadConfig(*configPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "load config failed: %v\n", err)
		os.Exit(1)
	}
	if s := strings.TrimSpace(*nameOverride); s != "" {
		cfg.Name = s
	}
	if s := strings.TrimSpace(*slugOverride); s != "" {
		cfg.Slug = s
	}
	if s := strings.TrimSpace(*idOverride); s != "" {
		cfg.Identifier = s
	}
	if s := strings.TrimSpace(*verOverride); s != "" {
		cfg.Version = s
	}

	syso, err := buildWinresSysoWithOptions(cfg, *arch, *includeDocIcon)
	if err != nil {
		fmt.Fprintf(os.Stderr, "build winres syso failed: %v\n", err)
		os.Exit(1)
	}

	target := *outPath
	if target == "" {
		target = fmt.Sprintf("rsrc_windows_%s.syso", *arch)
	}
	if err := os.WriteFile(target, syso, 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "write %s failed: %v\n", target, err)
		os.Exit(1)
	}
}

func loadConfig(path string) (mygoConfig, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return mygoConfig{}, err
	}
	var cfg mygoConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return mygoConfig{}, err
	}
	if cfg.Name == "" {
		cfg.Name = "痕迹AI - PS版"
	}
	if cfg.Version == "" {
		cfg.Version = "1.0.0"
	}
	if cfg.Identifier == "" {
		cfg.Identifier = "com.henjicc.henji-ai-ps.installer"
	}
	if cfg.Slug == "" {
		cfg.Slug = "henji-ai-ps-installer"
	}
	return cfg, nil
}

func rasterizeAssetSVG(assetName string, size int) ([]byte, error) {
	raw, err := installerAssets.FS.ReadFile(assetName)
	if err != nil {
		return nil, err
	}
	svgDoc, err := mui.ParseSVG(raw)
	if err != nil {
		return nil, err
	}
	if unsup := svgDoc.Unsupported(); len(unsup) > 0 {
		return nil, fmt.Errorf("%s contains unsupported SVG features: %v", assetName, unsup)
	}
	img := svgDoc.Image(size, size, nil)
	return encodePNG(img)
}

func rasterizeTilePNG(size int) ([]byte, error) {
	return rasterizeAssetSVG("brand-tile.svg", size)
}

func rasterizePanelMarkPNG(size int, fillHex string) ([]byte, error) {
	raw, err := installerAssets.FS.ReadFile("brand-mark.svg")
	if err != nil {
		return nil, err
	}
	// Wrap the 760x880 mark centered inside a square canvas with crisp breathing margin
	// matching Photoshop's native 23x23 dock strip iconography (~82% height).
	body := string(raw)
	start := strings.Index(body, "<path")
	end := strings.LastIndex(body, "/>")
	if start < 0 || end < start {
		return nil, fmt.Errorf("invalid brand-mark.svg path")
	}
	pathTag := body[start : end+2]
	pathTag = strings.Replace(pathTag, `fill="#09A8F7"`, fmt.Sprintf(`fill="%s"`, fillHex), 1)
	wrapped := fmt.Sprintf(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1060 1060" width="%d" height="%d"><g transform="translate(150 90)">%s</g></svg>`,
		size, size, pathTag,
	)
	svgDoc, err := mui.ParseSVG([]byte(wrapped))
	if err != nil {
		return nil, err
	}
	img := svgDoc.Image(size, size, nil)
	return encodePNG(img)
}

func encodePNG(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestCompression}
	if err := enc.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func generatePSIcons(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}

	dark1x, err := rasterizePanelMarkPNG(23, "#EAEAEA")
	if err != nil {
		return err
	}
	dark2x, err := rasterizePanelMarkPNG(46, "#EAEAEA")
	if err != nil {
		return err
	}
	light1x, err := rasterizePanelMarkPNG(23, "#3E3E3E")
	if err != nil {
		return err
	}
	light2x, err := rasterizePanelMarkPNG(46, "#3E3E3E")
	if err != nil {
		return err
	}
	plugin1x, err := rasterizeTilePNG(48)
	if err != nil {
		return err
	}
	plugin2x, err := rasterizeTilePNG(96)
	if err != nil {
		return err
	}

	outputs := map[string][]byte{
		"dark.png":           dark1x,
		"dark@1x.png":        dark1x,
		"dark@2x.png":        dark2x,
		"light.png":          light1x,
		"light@1x.png":       light1x,
		"light@2x.png":       light2x,
		"plugin-icon.png":    plugin1x,
		"plugin-icon@1x.png": plugin1x,
		"plugin-icon@2x.png": plugin2x,
	}
	for name, data := range outputs {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
			return err
		}
	}
	return nil
}

// buildWinresSyso builds a COFF object (.syso) embedding multi-resolution app + .hjps doc icons,
// PerMonitorV2 DPI manifest, and version info so go build links them into the Windows .exe.
func buildWinresSyso(cfg mygoConfig, goarch string) ([]byte, error) {
	return buildWinresSysoWithOptions(cfg, goarch, true)
}

func buildWinresSysoWithOptions(cfg mygoConfig, goarch string, includeDocIcon bool) ([]byte, error) {
	arch, ok := map[string]struct{ machine, relocation uint16 }{
		"amd64": {0x8664, 0x0003}, // IMAGE_REL_AMD64_ADDR32NB
		"arm64": {0xAA64, 0x0002}, // IMAGE_REL_ARM64_ADDR32NB
		"386":   {0x014C, 0x0007}, // IMAGE_REL_I386_DIR32NB
	}[goarch]
	if !ok {
		return nil, fmt.Errorf("unsupported Windows arch %q", goarch)
	}

	const (
		rtIcon      = 3
		rtGroupIcon = 14
		rtVersion   = 16
		rtManifest  = 24
		langZHCN    = 0x0804
	)

	iconAssets := []string{"brand-tile.svg"}
	if includeDocIcon {
		// Group #2 is referenced by Windows shell as `<exePath>,1` for .hjps file association.
		iconAssets = append(iconAssets, "hjps-file.svg")
	}

	iconEntries := make(map[uint16][]byte, len(windowsIconSizes)*len(iconAssets))
	groupEntries := make(map[uint16][]byte, len(iconAssets))
	nextIconID := uint16(1)
	for groupIdx, assetName := range iconAssets {
		var group bytes.Buffer
		_ = binary.Write(&group, binary.LittleEndian, [3]uint16{0, 1, uint16(len(windowsIconSizes))})
		for _, sz := range windowsIconSizes {
			pngBytes, err := rasterizeAssetSVG(assetName, sz)
			if err != nil {
				return nil, fmt.Errorf("rasterize %s %dx%d: %w", assetName, sz, sz, err)
			}
			id := nextIconID
			nextIconID++
			iconEntries[id] = pngBytes
			dim := byte(sz)
			if sz >= 256 {
				dim = 0
			}
			group.Write([]byte{dim, dim, 0, 0})
			_ = binary.Write(&group, binary.LittleEndian, [2]uint16{1, 32})
			_ = binary.Write(&group, binary.LittleEndian, uint32(len(pngBytes)))
			_ = binary.Write(&group, binary.LittleEndian, id)
		}
		groupEntries[uint16(groupIdx+1)] = group.Bytes()
	}

	res := map[uint16]map[uint16][]byte{
		rtIcon:      iconEntries,
		rtGroupIcon: groupEntries,
		rtVersion:   {1: buildVersionInfo(cfg, langZHCN)},
		rtManifest:  {1: []byte(buildManifest(cfg))},
	}

	types := sortedKeys(res)
	dirSize := func(n int) int { return 16 + 8*n }
	size := dirSize(len(types))
	for _, t := range types {
		size += dirSize(len(res[t])) + len(res[t])*dirSize(1)
	}
	entriesAt := size
	count := 0
	for _, t := range types {
		count += len(res[t])
	}
	dataAt := entriesAt + 16*count

	raw := make([]byte, dataAt)
	le := binary.LittleEndian
	dir := func(at, n int) {
		le.PutUint16(raw[at+14:], uint16(n))
	}
	var relocs []uint32
	var data bytes.Buffer
	dir(0, len(types))
	next := dirSize(len(types))
	entry := entriesAt
	for i, t := range types {
		le.PutUint32(raw[16+8*i:], uint32(t))
		le.PutUint32(raw[16+8*i+4:], uint32(next)|0x80000000)
		ids := sortedKeys(res[t])
		idDir := next
		dir(idDir, len(ids))
		next += dirSize(len(ids))
		for j, id := range ids {
			le.PutUint32(raw[idDir+16+8*j:], uint32(id))
			le.PutUint32(raw[idDir+16+8*j+4:], uint32(next)|0x80000000)
			dir(next, 1)
			le.PutUint32(raw[next+16:], uint32(langZHCN))
			le.PutUint32(raw[next+20:], uint32(entry))
			next += dirSize(1)

			for data.Len()%8 != 0 {
				data.WriteByte(0)
			}
			le.PutUint32(raw[entry:], uint32(dataAt+data.Len()))
			le.PutUint32(raw[entry+4:], uint32(len(res[t][id])))
			relocs = append(relocs, uint32(entry))
			entry += 16
			data.Write(res[t][id])
		}
	}
	raw = append(raw, data.Bytes()...)
	for len(raw)%4 != 0 {
		raw = append(raw, 0)
	}

	var out bytes.Buffer
	const headerSize, sectionHeaderSize = 20, 40
	rawAt := headerSize + sectionHeaderSize
	relocAt := rawAt + len(raw)
	symbolsAt := relocAt + 10*len(relocs)
	_ = binary.Write(&out, le, struct {
		Machine, Sections                   uint16
		Time, Symbols, SymbolCount          uint32
		OptionalHeaderSize, Characteristics uint16
	}{arch.machine, 1, 0, uint32(symbolsAt), 1, 0, 0})
	_ = binary.Write(&out, le, struct {
		Name                                        [8]byte
		VirtualSize, VirtualAddress, RawSize, RawAt uint32
		RelocAt, LineNumbersAt                      uint32
		Relocs, LineNumbers                         uint16
		Characteristics                             uint32
	}{[8]byte{'.', 'r', 's', 'r', 'c'}, 0, 0, uint32(len(raw)), uint32(rawAt), uint32(relocAt), 0, uint16(len(relocs)), 0, 0x40000040})
	out.Write(raw)
	for _, r := range relocs {
		_ = binary.Write(&out, le, r)
		_ = binary.Write(&out, le, uint32(0))
		_ = binary.Write(&out, le, arch.relocation)
	}
	out.Write([]byte{'.', 'r', 's', 'r', 'c', 0, 0, 0})
	_ = binary.Write(&out, le, uint32(0))
	_ = binary.Write(&out, le, uint16(1))
	_ = binary.Write(&out, le, uint16(0))
	out.Write([]byte{3, 0})
	_ = binary.Write(&out, le, uint32(4))
	return out.Bytes(), nil
}

func sortedKeys[V any](m map[uint16]V) []uint16 {
	keys := make([]uint16, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

func parseVersion(v string) [4]uint16 {
	var out [4]uint16
	v, _, _ = strings.Cut(v, "-")
	for i, part := range strings.SplitN(v, ".", 4) {
		n, _ := strconv.Atoi(part)
		out[i] = uint16(n)
	}
	return out
}

func buildManifest(cfg mygoConfig) string {
	v := parseVersion(cfg.Version)
	name := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '-' {
			return r
		}
		return -1
	}, cfg.Identifier)
	var esc bytes.Buffer
	_ = xml.EscapeText(&esc, []byte(name))
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity type="win32" name="%s" version="%d.%d.%d.%d" processorArchitecture="*"/>
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>
    </application>
  </compatibility>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
    </windowsSettings>
  </application>
</assembly>
`, esc.String(), v[0], v[1], v[2], v[3])
}

func buildVersionInfo(cfg mygoConfig, langID uint16) []byte {
	v := parseVersion(cfg.Version)
	fixed := make([]byte, 52)
	le := binary.LittleEndian
	le.PutUint32(fixed[0:], 0xFEEF04BD)
	le.PutUint32(fixed[4:], 0x00010000)
	le.PutUint32(fixed[8:], uint32(v[0])<<16|uint32(v[1]))
	le.PutUint32(fixed[12:], uint32(v[2])<<16|uint32(v[3]))
	copy(fixed[16:24], fixed[8:16])
	le.PutUint32(fixed[24:], 0x3F)
	le.PutUint32(fixed[32:], 0x00040004)
	le.PutUint32(fixed[36:], 1)

	exe := cfg.Slug + ".exe"
	var table []verNode
	for _, kv := range [][2]string{
		{"CompanyName", cfg.Publisher},
		{"FileDescription", cfg.Name},
		{"FileVersion", cfg.Version},
		{"InternalName", exe},
		{"LegalCopyright", cfg.Copyright},
		{"OriginalFilename", exe},
		{"ProductName", cfg.Name},
		{"ProductVersion", cfg.Version},
	} {
		if kv[1] == "" {
			continue
		}
		text := utf16.Encode([]rune(kv[1] + "\x00"))
		val := make([]byte, 2*len(text))
		for i, u := range text {
			le.PutUint16(val[2*i:], u)
		}
		table = append(table, verNode{key: kv[0], text: true, value: val, valueLen: len(text)})
	}
	langTable := verNode{key: fmt.Sprintf("%04x%04x", langID, 1200), text: true, children: table}
	translation := []byte{byte(langID), byte(langID >> 8), 0xB0, 0x04}
	root := verNode{
		key:      "VS_VERSION_INFO",
		value:    fixed,
		valueLen: len(fixed),
		children: []verNode{
			{key: "StringFileInfo", text: true, children: []verNode{langTable}},
			{key: "VarFileInfo", text: true, children: []verNode{{key: "Translation", value: translation, valueLen: len(translation)}}},
		},
	}
	return root.encode()
}

type verNode struct {
	key      string
	text     bool
	value    []byte
	valueLen int
	children []verNode
}

func (n verNode) encode() []byte {
	b := make([]byte, 6)
	for _, u := range utf16.Encode([]rune(n.key + "\x00")) {
		b = binary.LittleEndian.AppendUint16(b, u)
	}
	pad := func() {
		for len(b)%4 != 0 {
			b = append(b, 0)
		}
	}
	pad()
	b = append(b, n.value...)
	for _, child := range n.children {
		pad()
		b = append(b, child.encode()...)
	}
	binary.LittleEndian.PutUint16(b[0:], uint16(len(b)))
	binary.LittleEndian.PutUint16(b[2:], uint16(n.valueLen))
	if n.text {
		binary.LittleEndian.PutUint16(b[4:], 1)
	}
	return b
}
