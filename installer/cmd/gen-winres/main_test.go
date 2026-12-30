package main

import (
	"bytes"
	"encoding/binary"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func TestWindowsIconSizesPut256First(t *testing.T) {
	if len(windowsIconSizes) == 0 || windowsIconSizes[0] != 256 {
		t.Fatalf("windowsIconSizes[0] = %v, want 256 first to prevent blurry taskbar icons", windowsIconSizes)
	}
}

func TestBuildWinresSysoAllArches(t *testing.T) {
	cfg := mygoConfig{
		Name:       "痕迹AI - PS版",
		Slug:       "henji-ai-ps-installer",
		Identifier: "com.henjicc.henji-ai-ps.installer",
		Version:    "1.2.3",
		Copyright:  "© 2026 痕继痕迹 (henjicc)",
		Publisher:  "痕继痕迹 (henjicc)",
	}

	for arch, expectedMachine := range map[string]uint16{
		"amd64": 0x8664,
		"arm64": 0xAA64,
	} {
		raw, err := buildWinresSyso(cfg, arch)
		if err != nil {
			t.Fatalf("buildWinresSyso(%s): %v", arch, err)
		}
		if len(raw) < 1024 {
			t.Fatalf("buildWinresSyso(%s): unexpectedly small %d bytes", arch, len(raw))
		}
		gotMachine := binary.LittleEndian.Uint16(raw[0:2])
		if gotMachine != expectedMachine {
			t.Fatalf("arch %s machine = 0x%x, want 0x%x", arch, gotMachine, expectedMachine)
		}
		if string(raw[20:25]) != ".rsrc" {
			t.Fatalf("arch %s missing .rsrc section header", arch)
		}
	}

	// Verify .hjps document icon rasterizes cleanly with zero unsupported SVG features.
	docPNG, err := rasterizeAssetSVG("hjps-file.svg", 256)
	if err != nil {
		t.Fatalf("rasterizeAssetSVG(hjps-file.svg): %v", err)
	}
	docCfg, err := png.DecodeConfig(bytes.NewReader(docPNG))
	if err != nil {
		t.Fatalf("decode hjps-file.svg png: %v", err)
	}
	if docCfg.Width != 256 || docCfg.Height != 256 {
		t.Fatalf("hjps-file.svg raster size = %dx%d, want 256x256", docCfg.Width, docCfg.Height)
	}
}

func TestGeneratePSIconsProducesExpectedDimensions(t *testing.T) {
	dir := t.TempDir()
	if err := generatePSIcons(dir); err != nil {
		t.Fatalf("generatePSIcons: %v", err)
	}
	expected := map[string][2]int{
		"dark.png":           {23, 23},
		"dark@1x.png":        {23, 23},
		"dark@2x.png":        {46, 46},
		"light.png":          {23, 23},
		"light@1x.png":       {23, 23},
		"light@2x.png":       {46, 46},
		"plugin-icon.png":    {48, 48},
		"plugin-icon@1x.png": {48, 48},
		"plugin-icon@2x.png": {96, 96},
	}
	for name, dims := range expected {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("missing %s: %v", name, err)
		}
		cfg, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			t.Fatalf("decode %s: %v", name, err)
		}
		if cfg.Width != dims[0] || cfg.Height != dims[1] {
			t.Fatalf("%s size = %dx%d, want %dx%d", name, cfg.Width, cfg.Height, dims[0], dims[1])
		}
	}
}
