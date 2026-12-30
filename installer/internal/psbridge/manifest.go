package psbridge

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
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

// DefaultBridgeAssetName returns the default packaged bridge asset filename for goos.
func DefaultBridgeAssetName(goos string) string {
	if strings.EqualFold(strings.TrimSpace(goos), "darwin") {
		return "HenjiBridge.plugin.zip"
	}
	return "HenjiBridge.8li"
}

// AssetFor returns the pinned bridge asset metadata for a target platform.
// On macOS, a universal bundle entry ("darwin-universal") serves both arm64 and amd64.
func (m BridgeManifest) AssetFor(goos, goarch string) (BridgeAsset, bool) {
	if asset, ok := m.Assets[PlatformKey(goos, goarch)]; ok {
		return asset, true
	}
	if strings.EqualFold(strings.TrimSpace(goos), "darwin") {
		if asset, ok := m.Assets["darwin-universal"]; ok {
			return asset, true
		}
	}
	return BridgeAsset{}, false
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

// VerifyBridgeFile verifies a local bridge file (or macOS .plugin bundle directory) against the pinned SHA-256.
func VerifyBridgeFile(goos, goarch, path string) error {
	st, err := os.Stat(path)
	if err != nil {
		return err
	}
	if st.IsDir() {
		if strings.EqualFold(strings.TrimSpace(goos), "darwin") && strings.HasSuffix(strings.ToLower(path), ".plugin") {
			zipped, zerr := PackPluginBundleZip(path)
			if zerr != nil {
				return zerr
			}
			return VerifyBridgeBytes(goos, goarch, zipped)
		}
		return fmt.Errorf("桥插件路径不能是目录：%s", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return VerifyBridgeBytes(goos, goarch, data)
}

// LoadDevBridgeBytes resolves an unembedded bridge binary or macOS .plugin bundle during local development.
// Lookup order: HENJI_PS_BRIDGE_PATH -> HENJI_PS_BRIDGE_BUILD/<filename> -> <exeDir>/<filename>.
func LoadDevBridgeBytes(goos, goarch, exePath string) ([]byte, string, error) {
	filename := DefaultBridgeAssetName(goos)
	if asset, ok := pinnedManifest.AssetFor(goos, goarch); ok && asset.Filename != "" {
		filename = asset.Filename
	}
	isDarwin := strings.EqualFold(strings.TrimSpace(goos), "darwin")
	candidates := make([]string, 0, 6)
	if p := strings.TrimSpace(os.Getenv("HENJI_PS_BRIDGE_PATH")); p != "" {
		candidates = append(candidates, p)
	}
	if dir := strings.TrimSpace(os.Getenv("HENJI_PS_BRIDGE_BUILD")); dir != "" {
		candidates = append(candidates, filepath.Join(dir, filename))
		if isDarwin {
			candidates = append(candidates, filepath.Join(dir, "HenjiBridge.plugin"))
		}
	}
	if strings.TrimSpace(exePath) != "" {
		exeDir := filepath.Dir(exePath)
		candidates = append(candidates, filepath.Join(exeDir, filename))
		if isDarwin {
			candidates = append(candidates, filepath.Join(exeDir, "HenjiBridge.plugin"))
		}
	}
	for _, p := range candidates {
		st, err := os.Stat(p)
		if err != nil {
			continue
		}
		if st.IsDir() {
			if isDarwin && strings.HasSuffix(strings.ToLower(p), ".plugin") {
				if zipped, zerr := PackPluginBundleZip(p); zerr == nil && len(zipped) > 0 {
					return zipped, p, nil
				}
			}
			continue
		}
		data, err := os.ReadFile(p)
		if err == nil && len(data) > 0 {
			return data, p, nil
		}
	}
	return nil, "", os.ErrNotExist
}

// PackPluginBundleZip packs a macOS `<Name>.plugin` bundle directory into an in-memory ZIP
// preserving Unix file permissions (including 0755 on Contents/MacOS/*).
func PackPluginBundleZip(bundleDir string) ([]byte, error) {
	cleanBundle := filepath.Clean(strings.TrimSpace(bundleDir))
	info, err := os.Stat(cleanBundle)
	if err != nil || !info.IsDir() {
		return nil, fmt.Errorf("invalid plugin bundle directory: %s", bundleDir)
	}
	plistPath := filepath.Join(cleanBundle, "Contents", "Info.plist")
	if st, err := os.Stat(plistPath); err != nil || st.IsDir() {
		return nil, fmt.Errorf("plugin bundle missing Contents/Info.plist: %s", bundleDir)
	}

	var relPaths []string
	if err := filepath.WalkDir(cleanBundle, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink not allowed in plugin bundle: %s", path)
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(cleanBundle, path)
		if err != nil {
			return err
		}
		relPaths = append(relPaths, rel)
		return nil
	}); err != nil {
		return nil, err
	}
	sort.Strings(relPaths)

	bundleBase := filepath.Base(cleanBundle)
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, rel := range relPaths {
		full := filepath.Join(cleanBundle, rel)
		fi, err := os.Stat(full)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		hdr, err := zip.FileInfoHeader(fi)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		slashRel := filepath.ToSlash(rel)
		hdr.Name = bundleBase + "/" + slashRel
		hdr.Method = zip.Deflate
		if strings.HasPrefix(strings.ToLower(slashRel), "contents/macos/") {
			hdr.SetMode(0o755)
		} else {
			hdr.SetMode(0o644)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		in, err := os.Open(full)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		_, copyErr := io.Copy(w, in)
		_ = in.Close()
		if copyErr != nil {
			_ = zw.Close()
			return nil, copyErr
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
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
