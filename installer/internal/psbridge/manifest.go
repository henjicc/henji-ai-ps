package psbridge

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

//go:embed bridge_manifest.json
var bridgeManifestRaw []byte

// BridgeAsset describes one platform build of the Photoshop bridge plugin.
type BridgeAsset struct {
	Filename string `json:"filename"`
	SHA256   string `json:"sha256"`
}

// BridgeManifest pins the companion-compatible henji-ps-bridge release metadata and checksums.
type BridgeManifest struct {
	Repository string                 `json:"repository"`
	License    string                 `json:"license"`
	Protocol   int                    `json:"protocol"`
	Version    string                 `json:"version"`
	MinVersion string                 `json:"minVersion"`
	Commit     string                 `json:"commit"`
	Assets     map[string]BridgeAsset `json:"assets"`
}

var pinnedManifest = mustParseManifest(bridgeManifestRaw)

func mustParseManifest(raw []byte) BridgeManifest {
	var m BridgeManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		panic(fmt.Sprintf("invalid bridge_manifest.json: %v", err))
	}
	if m.Protocol <= 0 || m.Version == "" || m.MinVersion == "" {
		panic("bridge_manifest.json missing required protocol/version fields")
	}
	return m
}

// PinnedManifest returns a copy of the pinned bridge metadata embedded in the binary.
func PinnedManifest() BridgeManifest {
	out := pinnedManifest
	out.Assets = make(map[string]BridgeAsset, len(pinnedManifest.Assets))
	for k, v := range pinnedManifest.Assets {
		out.Assets[k] = v
	}
	return out
}

// PlatformKey formats the GOOS-GOARCH lookup key used by BridgeManifest.Assets.
func PlatformKey(goos, goarch string) string {
	return strings.ToLower(strings.TrimSpace(goos)) + "-" + strings.ToLower(strings.TrimSpace(goarch))
}

// AssetFor returns the pinned bridge asset metadata for a target platform.
func (m BridgeManifest) AssetFor(goos, goarch string) (BridgeAsset, bool) {
	asset, ok := m.Assets[PlatformKey(goos, goarch)]
	return asset, ok
}

// VerifyBridgeBytes verifies that data matches the pinned SHA-256 checksum for goos/goarch.
func VerifyBridgeBytes(goos, goarch string, data []byte) error {
	asset, ok := pinnedManifest.AssetFor(goos, goarch)
	if !ok {
		return fmt.Errorf("未配置 %s 平台的桥插件校验信息", PlatformKey(goos, goarch))
	}
	if len(data) == 0 {
		return errors.New("桥插件文件为空")
	}
	sum := sha256.Sum256(data)
	got := hex.EncodeToString(sum[:])
	want := strings.ToLower(strings.TrimSpace(asset.SHA256))
	if got != want {
		return fmt.Errorf("桥插件 SHA-256 校验失败（期望 %s，实际 %s）", want, got)
	}
	return nil
}

// LoadDevBridgeBytes resolves an unembedded bridge binary during local development.
// Lookup order: HENJI_PS_BRIDGE_PATH -> HENJI_PS_BRIDGE_BUILD/<filename> -> <exeDir>/<filename>.
func LoadDevBridgeBytes(goos, goarch, exePath string) ([]byte, string, error) {
	filename := "HenjiBridge.8li"
	if asset, ok := pinnedManifest.AssetFor(goos, goarch); ok && asset.Filename != "" {
		filename = asset.Filename
	}
	candidates := make([]string, 0, 3)
	if p := strings.TrimSpace(os.Getenv("HENJI_PS_BRIDGE_PATH")); p != "" {
		candidates = append(candidates, p)
	}
	if dir := strings.TrimSpace(os.Getenv("HENJI_PS_BRIDGE_BUILD")); dir != "" {
		candidates = append(candidates, filepath.Join(dir, filename))
	}
	if strings.TrimSpace(exePath) != "" {
		candidates = append(candidates, filepath.Join(filepath.Dir(exePath), filename))
	}
	for _, p := range candidates {
		data, err := os.ReadFile(p)
		if err == nil && len(data) > 0 {
			return data, p, nil
		}
	}
	return nil, "", os.ErrNotExist
}

// CompareVersion compares two numeric major.minor.patch versions.
// Returns -1 if a < b, 0 if a == b, +1 if a > b.
func CompareVersion(a, b string) (int, error) {
	pa, err := parseSemverCore(a)
	if err != nil {
		return 0, err
	}
	pb, err := parseSemverCore(b)
	if err != nil {
		return 0, err
	}
	for i := range 3 {
		if pa[i] < pb[i] {
			return -1, nil
		}
		if pa[i] > pb[i] {
			return 1, nil
		}
	}
	return 0, nil
}

func parseSemverCore(raw string) ([3]int, error) {
	var out [3]int
	s := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(raw), "v"))
	if s == "" {
		return out, errors.New("empty version")
	}
	if idx := strings.IndexAny(s, "-+"); idx >= 0 {
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return out, fmt.Errorf("invalid version %q", raw)
	}
	for i, part := range parts {
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return out, fmt.Errorf("invalid version %q", raw)
		}
		out[i] = n
	}
	return out, nil
}
