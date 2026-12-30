package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"time"

	mui "github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
)

const (
	bundleIconFile      = "AppIcon.icns"
	docIconFile         = "HJPSDocIcon.icns"
	hjpsUTIdentifier    = "com.henjicc.henji-ai-ps.extension"
	finderHasCustomIcon = 0x0400
)

type mygoConfig struct {
	Name       string `json:"name"`
	Slug       string `json:"slug"`
	Identifier string `json:"identifier"`
	Version    string `json:"version"`
	Copyright  string `json:"copyright"`
	Publisher  string `json:"publisher"`
	MacOS      struct {
		DisplayName            string `json:"displayName"`
		EnglishDisplayName     string `json:"englishDisplayName"`
		TraditionalDisplayName string `json:"traditionalDisplayName"`
		BundleName             string `json:"bundleName"`
		ExecutableName         string `json:"executableName"`
		MinimumSystemVersion   string `json:"minimumSystemVersion"`
	} `json:"macos"`
}

var icnsSpec = []struct {
	osType string
	size   int
}{
	{"icp4", 16},
	{"icp5", 32},
	{"ic11", 32},
	{"icp6", 64},
	{"ic12", 64},
	{"ic07", 128},
	{"ic08", 256},
	{"ic13", 256},
	{"ic09", 512},
	{"ic14", 512},
	{"ic10", 1024},
}

func main() {
	binaryPath := flag.String("binary", "", "path to compiled macOS binary (required)")
	arch := flag.String("arch", "", "target GOARCH (arm64 or amd64)")
	configPath := flag.String("config", "mygo.json", "path to mygo.json metadata")
	versionOverride := flag.String("version", "", "optional version override (defaults to mygo.json version)")
	outApp := flag.String("out-app", "", "optional output path for HenjiAI-PS.app")
	outDMG := flag.String("out-dmg", "", "optional output path for compressed .dmg")
	volName := flag.String("volname", "", "DMG volume title (defaults to macOS displayName)")
	dmgSettings := flag.String("dmg-settings", "", "optional path to dmgbuild settings.py (auto-detected if omitted)")
	dmgBackground := flag.String("dmg-bg", "", "optional path to DMG background PNG (auto-detected if omitted)")
	dmgbuildBin := flag.String("dmgbuild", "", "optional path to dmgbuild executable (auto-detected if omitted)")
	requireDmgbuild := flag.Bool("require-dmgbuild", false, "fail instead of falling back to plain hdiutil if dmgbuild is unavailable")
	signIdentity := flag.String("sign-identity", "-", "codesign identity ('-' for ad-hoc signing)")
	notaryProfile := flag.String("notary-profile", "", "optional xcrun notarytool keychain profile for Apple notarization")
	notaryKeychain := flag.String("notary-keychain", "", "optional keychain path for xcrun notarytool")
	skipSign := flag.Bool("skip-sign", false, "skip codesign step")
	verify := flag.Bool("verify", false, "mount and verify the output .dmg or .app bundle")
	flag.Parse()

	if strings.TrimSpace(*binaryPath) == "" {
		fmt.Fprintln(os.Stderr, "pack-macos: -binary is required")
		os.Exit(1)
	}
	if strings.TrimSpace(*outApp) == "" && strings.TrimSpace(*outDMG) == "" {
		fmt.Fprintln(os.Stderr, "pack-macos: at least one of -out-app or -out-dmg must be specified")
		os.Exit(1)
	}

	cfg, err := loadConfig(*configPath, *versionOverride)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pack-macos: load config failed: %v\n", err)
		os.Exit(1)
	}

	icns, err := buildICNS()
	if err != nil {
		fmt.Fprintf(os.Stderr, "pack-macos: build icns failed: %v\n", err)
		os.Exit(1)
	}
	docICNS, err := buildICNSFromAsset("hjps-file.svg")
	if err != nil {
		fmt.Fprintf(os.Stderr, "pack-macos: build hjps doc icns failed: %v\n", err)
		os.Exit(1)
	}

	var stageDir string
	targetApp := strings.TrimSpace(*outApp)
	if targetApp == "" {
		stageDir, err = os.MkdirTemp("", "pack-macos-stage-*")
		if err != nil {
			fmt.Fprintf(os.Stderr, "pack-macos: create temp dir failed: %v\n", err)
			os.Exit(1)
		}
		defer os.RemoveAll(stageDir)
		targetApp = filepath.Join(stageDir, cfg.MacOS.BundleName)
	}

	if err := assembleAppBundleWithDocIcon(cfg, *binaryPath, targetApp, icns, docICNS); err != nil {
		fmt.Fprintf(os.Stderr, "pack-macos: assemble app bundle failed: %v\n", err)
		os.Exit(1)
	}

	identity := strings.TrimSpace(*signIdentity)
	if identity == "" {
		identity = "-"
	}
	if !*skipSign && runtime.GOOS == "darwin" {
		if err := codesignApp(targetApp, identity); err != nil {
			fmt.Fprintf(os.Stderr, "pack-macos: codesign app failed: %v\n", err)
			os.Exit(1)
		}
		if profile := strings.TrimSpace(*notaryProfile); profile != "" && identity != "-" {
			if err := notarizeApp(targetApp, profile, strings.TrimSpace(*notaryKeychain)); err != nil {
				fmt.Fprintf(os.Stderr, "pack-macos: notarize app failed: %v\n", err)
				os.Exit(1)
			}
		}
	}

	usedDmgbuild := false
	if strings.TrimSpace(*outDMG) != "" {
		if runtime.GOOS != "darwin" {
			fmt.Fprintln(os.Stderr, "pack-macos: creating .dmg requires macOS")
			os.Exit(1)
		}
		resolvedVolName := strings.TrimSpace(*volName)
		if resolvedVolName == "" {
			resolvedVolName = cfg.MacOS.DisplayName
		}
		var err error
		usedDmgbuild, err = buildDMG(dmgOptions{
			appPath:         targetApp,
			bundleName:      cfg.MacOS.BundleName,
			outDMG:          *outDMG,
			volName:         resolvedVolName,
			signIdentity:    identity,
			skipSign:        *skipSign,
			dmgSettingsPath: strings.TrimSpace(*dmgSettings),
			dmgBGPath:       strings.TrimSpace(*dmgBackground),
			dmgbuildBin:     strings.TrimSpace(*dmgbuildBin),
			requireDmgbuild: *requireDmgbuild,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "pack-macos: build dmg failed: %v\n", err)
			os.Exit(1)
		}
		if profile := strings.TrimSpace(*notaryProfile); !*skipSign && profile != "" && identity != "-" {
			if err := notarizeFile(*outDMG, profile, strings.TrimSpace(*notaryKeychain)); err != nil {
				fmt.Fprintf(os.Stderr, "pack-macos: notarize dmg failed: %v\n", err)
				os.Exit(1)
			}
		}
	}

	if *verify {
		if runtime.GOOS != "darwin" {
			fmt.Fprintln(os.Stderr, "pack-macos: -verify requires macOS")
			os.Exit(1)
		}
		if strings.TrimSpace(*outDMG) != "" {
			if err := verifyDMG(*outDMG, cfg, *arch, usedDmgbuild); err != nil {
				fmt.Fprintf(os.Stderr, "pack-macos: verify dmg failed: %v\n", err)
				os.Exit(1)
			}
		} else {
			if err := verifyAppBundle(targetApp, cfg, *arch); err != nil {
				fmt.Fprintf(os.Stderr, "pack-macos: verify app failed: %v\n", err)
				os.Exit(1)
			}
		}
	}
}

func loadConfig(path, versionOverride string) (mygoConfig, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return mygoConfig{}, err
	}
	var cfg mygoConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return mygoConfig{}, err
	}
	if strings.TrimSpace(versionOverride) != "" {
		cfg.Version = strings.TrimSpace(versionOverride)
	}
	if strings.TrimSpace(cfg.Version) == "" {
		cfg.Version = "0.1.0"
	}
	if strings.TrimSpace(cfg.Identifier) == "" {
		cfg.Identifier = appinstall.MacBundleID
	}
	if strings.TrimSpace(cfg.Name) == "" {
		cfg.Name = appinstall.AppDisplayName
	}
	if strings.TrimSpace(cfg.MacOS.DisplayName) == "" {
		cfg.MacOS.DisplayName = "痕迹 AI - PS 版"
	}
	if strings.TrimSpace(cfg.MacOS.EnglishDisplayName) == "" {
		cfg.MacOS.EnglishDisplayName = "Henji AI - PS"
	}
	if strings.TrimSpace(cfg.MacOS.TraditionalDisplayName) == "" {
		cfg.MacOS.TraditionalDisplayName = "痕跡 AI - PS 版"
	}
	if strings.TrimSpace(cfg.MacOS.BundleName) == "" {
		cfg.MacOS.BundleName = appinstall.AppBundleName
	}
	if strings.TrimSpace(cfg.MacOS.ExecutableName) == "" {
		cfg.MacOS.ExecutableName = appinstall.MacExeName
	}
	if strings.TrimSpace(cfg.MacOS.MinimumSystemVersion) == "" {
		cfg.MacOS.MinimumSystemVersion = "13.0"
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

func encodePNG(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestCompression}
	if err := enc.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// buildICNS encodes multi-resolution PNG icon chunks into a valid Apple .icns container.
func buildICNS() ([]byte, error) {
	return buildICNSFromAsset("brand-tile.svg")
}

func buildICNSFromAsset(assetName string) ([]byte, error) {
	cache := make(map[int][]byte, 7)
	var body bytes.Buffer
	for _, spec := range icnsSpec {
		pngBytes, ok := cache[spec.size]
		if !ok {
			var err error
			pngBytes, err = rasterizeAssetSVG(assetName, spec.size)
			if err != nil {
				return nil, fmt.Errorf("rasterize %s %dx%d: %w", assetName, spec.size, spec.size, err)
			}
			cache[spec.size] = pngBytes
		}
		if len(spec.osType) != 4 {
			return nil, fmt.Errorf("invalid icns OSType %q", spec.osType)
		}
		body.WriteString(spec.osType)
		_ = binary.Write(&body, binary.BigEndian, uint32(8+len(pngBytes)))
		body.Write(pngBytes)
	}

	var out bytes.Buffer
	out.WriteString("icns")
	_ = binary.Write(&out, binary.BigEndian, uint32(8+body.Len()))
	out.Write(body.Bytes())
	return out.Bytes(), nil
}

func buildInfoPlist(cfg mygoConfig) []byte {
	// Apple LaunchServices only uses .lproj/InfoPlist.strings localized display names in Finder,
	// Dock, Launchpad, and DMG windows when LSHasLocalizedDisplayName is true AND the base
	// CFBundleDisplayName matches the on-disk bundle stem (without ".app").
	bundleStem := strings.TrimSuffix(strings.TrimSpace(cfg.MacOS.BundleName), ".app")
	if bundleStem == "" {
		bundleStem = cfg.MacOS.ExecutableName
	}
	dict := map[string]any{
		"CFBundleDevelopmentRegion":            "en",
		"CFBundleDisplayName":                  bundleStem,
		"CFBundleDocumentTypes": []any{
			map[string]any{
				"CFBundleTypeExtensions": []any{"hjps"},
				"CFBundleTypeIconFile":   docIconFile,
				"CFBundleTypeName":       "痕迹 AI Photoshop 扩展包",
				"CFBundleTypeRole":       "Editor",
				"LSHandlerRank":          "Owner",
				"LSItemContentTypes":     []any{hjpsUTIdentifier},
			},
		},
		"CFBundleExecutable":                   cfg.MacOS.ExecutableName,
		"CFBundleIconFile":                     bundleIconFile,
		"CFBundleIdentifier":                   cfg.Identifier,
		"CFBundleInfoDictionaryVersion":        "6.0",
		"CFBundleLocalizations":                []any{"zh-Hans", "zh-Hant", "en"},
		"CFBundleName":                         bundleStem,
		"CFBundlePackageType":                  "APPL",
		"CFBundleShortVersionString":           cfg.Version,
		"CFBundleVersion":                      cfg.Version,
		"LSHasLocalizedDisplayName":            true,
		"LSMinimumSystemVersion":               cfg.MacOS.MinimumSystemVersion,
		"NSAppleEventsUsageDescription":        "用于安装或更新插件后向 Photoshop 发送安全退出请求（保留未保存文档提醒）并重新启动。",
		"NSHighResolutionCapable":              true,
		"NSPrincipalClass":                     "NSApplication",
		"NSSupportsAutomaticGraphicsSwitching": true,
		"UTExportedTypeDeclarations": []any{
			map[string]any{
				"UTTypeConformsTo":  []any{"public.zip-archive", "public.data"},
				"UTTypeDescription": "痕迹 AI Photoshop 扩展包",
				"UTTypeIconFile":    docIconFile,
				"UTTypeIdentifier":  hjpsUTIdentifier,
				"UTTypeTagSpecification": map[string]any{
					"public.filename-extension": []any{"hjps"},
					"public.mime-type":          "application/vnd.henjicc.hjps",
				},
			},
		},
	}
	if strings.TrimSpace(cfg.Copyright) != "" {
		dict["NSHumanReadableCopyright"] = cfg.Copyright
	}
	return marshalXMLPlist(dict)
}

func buildInfoPlistStrings(displayName string) []byte {
	esc := strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(displayName)
	return []byte(fmt.Sprintf("\"CFBundleDisplayName\" = \"%s\";\n\"CFBundleName\" = \"%s\";\n", esc, esc))
}

func marshalXMLPlist(root map[string]any) []byte {
	var b bytes.Buffer
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
`)
	writePlistValue(&b, root, "")
	b.WriteString("</plist>\n")
	return b.Bytes()
}

func writePlistValue(b *bytes.Buffer, v any, indent string) {
	esc := func(s string) string {
		var e bytes.Buffer
		_ = xml.EscapeText(&e, []byte(s))
		return e.String()
	}
	switch v := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		b.WriteString(indent + "<dict>\n")
		for _, k := range keys {
			fmt.Fprintf(b, "%s\t<key>%s</key>\n", indent, esc(k))
			writePlistValue(b, v[k], indent+"\t")
		}
		b.WriteString(indent + "</dict>\n")
	case []any:
		b.WriteString(indent + "<array>\n")
		for _, x := range v {
			writePlistValue(b, x, indent+"\t")
		}
		b.WriteString(indent + "</array>\n")
	case bool:
		if v {
			b.WriteString(indent + "<true/>\n")
		} else {
			b.WriteString(indent + "<false/>\n")
		}
	case string:
		fmt.Fprintf(b, "%s<string>%s</string>\n", indent, esc(v))
	default:
		fmt.Fprintf(b, "%s<string>%s</string>\n", indent, esc(fmt.Sprint(v)))
	}
}

func assembleAppBundle(cfg mygoConfig, binaryPath, outApp string, icns []byte) error {
	docICNS, err := buildICNSFromAsset("hjps-file.svg")
	if err != nil {
		return err
	}
	return assembleAppBundleWithDocIcon(cfg, binaryPath, outApp, icns, docICNS)
}

func assembleAppBundleWithDocIcon(cfg mygoConfig, binaryPath, outApp string, icns, docICNS []byte) error {
	if err := os.RemoveAll(outApp); err != nil {
		return err
	}
	contents := filepath.Join(outApp, "Contents")
	macosDir := filepath.Join(contents, "MacOS")
	resDir := filepath.Join(contents, "Resources")
	localizations := []struct {
		dir  string
		name string
	}{
		{"zh-Hans.lproj", cfg.MacOS.DisplayName},
		{"zh-Hant.lproj", cfg.MacOS.TraditionalDisplayName},
		{"en.lproj", cfg.MacOS.EnglishDisplayName},
	}
	for _, dir := range []string{macosDir, resDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}

	if err := copyFile(binaryPath, filepath.Join(macosDir, cfg.MacOS.ExecutableName), 0o755); err != nil {
		return fmt.Errorf("copy binary: %w", err)
	}
	if len(icns) > 0 {
		if err := os.WriteFile(filepath.Join(resDir, bundleIconFile), icns, 0o644); err != nil {
			return fmt.Errorf("write icns: %w", err)
		}
	}
	if len(docICNS) > 0 {
		if err := os.WriteFile(filepath.Join(resDir, docIconFile), docICNS, 0o644); err != nil {
			return fmt.Errorf("write doc icns: %w", err)
		}
	}
	for _, loc := range localizations {
		if strings.TrimSpace(loc.name) == "" {
			continue
		}
		locDir := filepath.Join(resDir, loc.dir)
		if err := os.MkdirAll(locDir, 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(locDir, "InfoPlist.strings"), buildInfoPlistStrings(loc.name), 0o644); err != nil {
			return fmt.Errorf("write %s InfoPlist.strings: %w", loc.dir, err)
		}
	}
	if err := os.WriteFile(filepath.Join(contents, "Info.plist"), buildInfoPlist(cfg), 0o644); err != nil {
		return fmt.Errorf("write Info.plist: %w", err)
	}
	if err := os.WriteFile(filepath.Join(contents, "PkgInfo"), []byte("APPL????"), 0o644); err != nil {
		return fmt.Errorf("write PkgInfo: %w", err)
	}
	return nil
}

func codesignApp(appPath, identity string) error {
	args := []string{"--force", "--deep", "--sign", identity}
	if identity != "-" {
		args = append(args, "--options", "runtime", "--timestamp")
	}
	args = append(args, appPath)
	return runCommand("/usr/bin/codesign", args...)
}

func notarizeApp(appPath, profile, keychain string) error {
	workDir, err := os.MkdirTemp("", "pack-macos-notary-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(workDir)
	zipPath := filepath.Join(workDir, strings.TrimSuffix(filepath.Base(appPath), ".app")+".zip")
	if err := runCommand("/usr/bin/ditto", "-c", "-k", "--keepParent", appPath, zipPath); err != nil {
		return fmt.Errorf("zip app for notarization: %w", err)
	}
	if err := submitNotary(zipPath, profile, keychain); err != nil {
		return err
	}
	return stapleRetrying(appPath)
}

func notarizeFile(path, profile, keychain string) error {
	if err := submitNotary(path, profile, keychain); err != nil {
		return err
	}
	return stapleRetrying(path)
}

func submitNotary(filePath, profile, keychain string) error {
	args := []string{"notarytool", "submit", filePath, "--keychain-profile", profile, "--wait", "--output-format", "json"}
	if keychain != "" {
		args = append(args, "--keychain", keychain)
	}
	out, err := exec.Command("/usr/bin/xcrun", args...).CombinedOutput()
	var result struct {
		ID      string `json:"id"`
		Status  string `json:"status"`
		Message string `json:"message"`
	}
	if idx := strings.LastIndexByte(string(out), '{'); idx >= 0 {
		_ = json.Unmarshal(out[idx:], &result)
	}
	if err != nil || result.Status != "Accepted" {
		return fmt.Errorf("notarytool failed (status=%q id=%q): %v\n%s", result.Status, result.ID, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func stapleRetrying(target string) error {
	var lastErr error
	for i := range 5 {
		lastErr = runCommand("/usr/bin/xcrun", "stapler", "staple", target)
		if lastErr == nil {
			return nil
		}
		if i == 4 || !strings.Contains(lastErr.Error(), "Code=-1005") {
			return lastErr
		}
		time.Sleep(time.Duration(2<<i) * time.Second)
	}
	return lastErr
}

type dmgOptions struct {
	appPath         string
	bundleName      string
	outDMG          string
	volName         string
	signIdentity    string
	skipSign        bool
	dmgSettingsPath string
	dmgBGPath       string
	dmgbuildBin     string
	requireDmgbuild bool
}

func resolveExistingFile(explicit string, candidates ...string) string {
	if explicit != "" {
		if abs, err := filepath.Abs(explicit); err == nil && fileExists(abs) {
			return abs
		}
		return ""
	}
	for _, cand := range candidates {
		if abs, err := filepath.Abs(cand); err == nil && fileExists(abs) {
			return abs
		}
	}
	return ""
}

func resolveDmgbuildBin(explicit string) string {
	check := func(bin string) string {
		if bin == "" {
			return ""
		}
		if exec.Command(bin, "--help").Run() == nil {
			return bin
		}
		return ""
	}
	if explicit != "" {
		return check(explicit)
	}
	if envBin := strings.TrimSpace(os.Getenv("DMGBUILD_BIN")); envBin != "" {
		if found := check(envBin); found != "" {
			return found
		}
	}
	for _, cand := range []string{
		"../.local/tmp/dmgbuild-venv/bin/dmgbuild",
		".local/tmp/dmgbuild-venv/bin/dmgbuild",
		"dmgbuild",
	} {
		if strings.Contains(cand, "/") {
			if abs, err := filepath.Abs(cand); err == nil {
				if found := check(abs); found != "" {
					return found
				}
			}
		} else if p, err := exec.LookPath(cand); err == nil {
			if found := check(p); found != "" {
				return found
			}
		}
	}
	return ""
}

func buildDMG(opts dmgOptions) (bool, error) {
	absOut, err := filepath.Abs(opts.outDMG)
	if err != nil {
		return false, err
	}
	if err := os.MkdirAll(filepath.Dir(absOut), 0o755); err != nil {
		return false, err
	}
	absApp, err := filepath.Abs(opts.appPath)
	if err != nil {
		return false, err
	}

	settingsPath := resolveExistingFile(opts.dmgSettingsPath, "../scripts/dmg-settings.py", "scripts/dmg-settings.py")
	bgPath := resolveExistingFile(opts.dmgBGPath, "../public/icons/dmg-background.png", "public/icons/dmg-background.png")
	dmgbuild := resolveDmgbuildBin(opts.dmgbuildBin)

	if opts.requireDmgbuild {
		if dmgbuild == "" {
			return false, errors.New("dmgbuild not found (install: python3 -m venv .local/tmp/dmgbuild-venv && .local/tmp/dmgbuild-venv/bin/pip install dmgbuild==1.6.5 ds-store==1.3.1 mac-alias==2.2.2)")
		}
		if settingsPath == "" {
			return false, errors.New("dmg-settings.py not found")
		}
		if bgPath == "" {
			return false, errors.New("dmg-background.png not found")
		}
	}

	usedDmgbuild := false
	if dmgbuild != "" && settingsPath != "" {
		if err := buildDMGWithDmgbuild(dmgbuild, settingsPath, bgPath, absApp, opts.volName, absOut); err != nil {
			return false, err
		}
		usedDmgbuild = true
	} else {
		if err := buildDMGPlain(absApp, opts.bundleName, absOut, opts.volName); err != nil {
			return false, err
		}
	}

	if !opts.skipSign && opts.signIdentity != "" && opts.signIdentity != "-" {
		if err := runCommand("/usr/bin/codesign", "--force", "--timestamp", "--sign", opts.signIdentity, absOut); err != nil {
			return usedDmgbuild, fmt.Errorf("codesign dmg: %w", err)
		}
	}
	return usedDmgbuild, nil
}

func buildDMGWithDmgbuild(dmgbuildBin, settingsPath, bgPath, appPath, volName, absOut string) error {
	_ = os.Remove(absOut)
	args := []string{
		"--detach-retries", "10",
		"-s", settingsPath,
		"-D", "app_path=" + appPath,
	}
	if bgPath != "" {
		args = append(args, "-D", "background="+bgPath)
	}
	iconSrc := filepath.Join(appPath, "Contents", "Resources", bundleIconFile)
	if fileExists(iconSrc) {
		args = append(args, "-D", "volume_icon="+iconSrc)
	}
	args = append(args, volName, absOut)
	if err := runCommand(dmgbuildBin, args...); err != nil {
		return fmt.Errorf("dmgbuild failed: %w", err)
	}
	return nil
}

func buildDMGPlain(appPath, bundleName, absOut, volName string) error {
	workDir, err := os.MkdirTemp(filepath.Dir(absOut), ".pack-dmg-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(workDir)

	srcDir := filepath.Join(workDir, "src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		return err
	}
	appName := strings.TrimSpace(bundleName)
	if appName == "" {
		appName = filepath.Base(appPath)
	}
	if err := runCommand("/usr/bin/ditto", "--noclone", appPath, filepath.Join(srcDir, appName)); err != nil {
		return fmt.Errorf("ditto app into dmg stage: %w", err)
	}
	if err := os.Symlink("/Applications", filepath.Join(srcDir, "Applications")); err != nil {
		return fmt.Errorf("create Applications symlink: %w", err)
	}
	iconSrc := filepath.Join(appPath, "Contents", "Resources", bundleIconFile)
	hasIcon := fileExists(iconSrc)
	if hasIcon {
		if err := copyFile(iconSrc, filepath.Join(srcDir, ".VolumeIcon.icns"), 0o644); err != nil {
			return fmt.Errorf("copy .VolumeIcon.icns: %w", err)
		}
	}

	rwDMG := filepath.Join(workDir, "rw.dmg")
	if err := createWritableDMG(volName, srcDir, rwDMG); err != nil {
		return err
	}

	// Mount under /tmp (never under /Users or $TMPDIR) so macOS does not leave .fseventsd behind.
	mntDir, err := os.MkdirTemp("/tmp", "henji-dmg-mnt-*")
	if err != nil {
		return err
	}
	defer os.Remove(mntDir)

	diskDev, err := hdiutilAttachRetrying("-readwrite", "-noverify", "-noautoopen", "-nobrowse", "-mountpoint", mntDir, rwDMG)
	if err != nil {
		return err
	}
	attached := true
	defer func() {
		if attached {
			_ = exec.Command("/usr/bin/hdiutil", "detach", "-force", diskDev).Run()
		}
	}()

	if hasIcon {
		if err := setFinderFlags(mntDir, finderHasCustomIcon); err != nil {
			return err
		}
	}
	_ = os.RemoveAll(filepath.Join(mntDir, ".fseventsd"))
	_ = os.RemoveAll(filepath.Join(mntDir, ".Trashes"))

	if err := hdiutilRetrying("detach", diskDev); err != nil {
		return err
	}
	attached = false

	_ = os.Remove(absOut)
	return convertDMG(rwDMG, absOut)
}

func createWritableDMG(volName, srcDir, rwDMG string) error {
	var errs []error
	for _, fs := range []string{"HFS+", "APFS"} {
		args := []string{"create", "-ov", "-volname", volName, "-srcfolder", srcDir, "-fs", fs}
		if fs == "HFS+" {
			args = append(args, "-fsargs", "-c c=64,a=16,e=16")
		}
		args = append(args, "-format", "UDRW", rwDMG)
		err := hdiutilRetrying(args...)
		if err == nil {
			return nil
		}
		errs = append(errs, fmt.Errorf("on %s: %w", fs, err))
		if isHdiutilBusy(err) {
			break
		}
	}
	return errors.Join(errs...)
}

// convertDMG converts rwDMG into a compressed ULMO read-only DMG.
// macOS 27 deprecates `hdiutil convert` (fails with "Resource temporarily unavailable")
// and provides `diskutil image create from --format ULMO` instead.
func convertDMG(rwDMG, outDMG string) error {
	if exec.Command("/usr/sbin/diskutil", "image", "create", "from", "-h").Run() == nil {
		return runCommand("/usr/sbin/diskutil", "image", "create", "from", "--format", "ULMO", rwDMG, outDMG)
	}
	return hdiutilRetrying("convert", rwDMG, "-format", "ULMO", "-ov", "-o", outDMG)
}

func verifyDMG(dmgPath string, cfg mygoConfig, goarch string, expectStyled bool) error {
	mntDir, err := os.MkdirTemp("/tmp", "henji-dmg-verify-*")
	if err != nil {
		return err
	}
	defer os.Remove(mntDir)

	diskDev, err := hdiutilAttachRetrying("-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mntDir, dmgPath)
	if err != nil {
		return fmt.Errorf("attach dmg for verification: %w", err)
	}
	defer func() {
		_ = exec.Command("/usr/bin/hdiutil", "detach", "-force", diskDev).Run()
	}()

	linkTarget, err := os.Readlink(filepath.Join(mntDir, "Applications"))
	if err != nil || linkTarget != "/Applications" {
		return fmt.Errorf("dmg Applications symlink invalid (target=%q, err=%v)", linkTarget, err)
	}
	if expectStyled {
		if !fileExists(filepath.Join(mntDir, ".DS_Store")) {
			return errors.New("dmg missing .DS_Store Finder layout")
		}
		hasBG := fileExists(filepath.Join(mntDir, ".background.tiff")) ||
			fileExists(filepath.Join(mntDir, ".background.png"))
		if !hasBG {
			if fi, err := os.Stat(filepath.Join(mntDir, ".background")); err == nil && fi.IsDir() {
				hasBG = true
			}
		}
		if !hasBG {
			return errors.New("dmg missing Finder background image (.background.tiff / .background)")
		}
	}

	appPath := filepath.Join(mntDir, cfg.MacOS.BundleName)
	return verifyAppBundle(appPath, cfg, goarch)
}

func verifyAppBundle(appPath string, cfg mygoConfig, goarch string) error {
	fi, err := os.Lstat(appPath)
	if err != nil || !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("app bundle missing or invalid at %s", appPath)
	}

	plistPath := filepath.Join(appPath, "Contents", "Info.plist")
	if err := runCommand("/usr/bin/plutil", "-lint", plistPath); err != nil {
		return fmt.Errorf("Info.plist lint failed: %w", err)
	}
	rawPlist, err := os.ReadFile(plistPath)
	if err != nil {
		return fmt.Errorf("read Info.plist: %w", err)
	}
	for _, needle := range []string{cfg.Identifier, cfg.MacOS.ExecutableName, cfg.Version} {
		if !strings.Contains(string(rawPlist), needle) {
			return fmt.Errorf("Info.plist missing expected value %q", needle)
		}
	}

	exePath := filepath.Join(appPath, "Contents", "MacOS", cfg.MacOS.ExecutableName)
	if !fileExists(exePath) {
		return fmt.Errorf("executable missing at %s", exePath)
	}

	if expectedArch := expectedLipoArch(goarch); expectedArch != "" {
		out, err := exec.Command("/usr/bin/lipo", "-archs", exePath).CombinedOutput()
		if err != nil {
			return fmt.Errorf("lipo -archs failed: %v (%s)", err, strings.TrimSpace(string(out)))
		}
		archs := strings.Fields(string(out))
		if !slices.Contains(archs, expectedArch) {
			return fmt.Errorf("lipo arch mismatch: got %v, want %q", archs, expectedArch)
		}
	}

	if err := runCommand("/usr/bin/codesign", "--verify", "--deep", "--strict", appPath); err != nil {
		return fmt.Errorf("codesign strict verify failed: %w", err)
	}

	otoolOut, err := exec.Command("/usr/bin/otool", "-L", exePath).CombinedOutput()
	if err != nil {
		return fmt.Errorf("otool -L failed: %v (%s)", err, strings.TrimSpace(string(otoolOut)))
	}
	if err := validateOtoolDependencies(parseOtoolDependencies(string(otoolOut))); err != nil {
		return err
	}
	return nil
}

func expectedLipoArch(goarch string) string {
	switch strings.ToLower(strings.TrimSpace(goarch)) {
	case "arm64", "aarch64":
		return "arm64"
	case "amd64", "x64", "x86_64":
		return "x86_64"
	default:
		return ""
	}
}

func parseOtoolDependencies(raw string) []string {
	var deps []string
	for i, line := range strings.Split(raw, "\n") {
		if i == 0 {
			continue // header "<path>:"
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if idx := strings.Index(trimmed, " (compatibility"); idx > 0 {
			trimmed = strings.TrimSpace(trimmed[:idx])
		}
		if trimmed != "" {
			deps = append(deps, trimmed)
		}
	}
	return deps
}

func validateOtoolDependencies(deps []string) error {
	for _, dep := range deps {
		if strings.HasPrefix(dep, "/usr/lib/") || strings.HasPrefix(dep, "/System/Library/") {
			continue
		}
		return fmt.Errorf("unexpected non-system dylib dependency: %s", dep)
	}
	return nil
}

func setFinderFlags(path string, flags uint16) error {
	var info [32]byte
	info[8], info[9] = byte(flags>>8), byte(flags)
	return runCommand("/usr/bin/xattr", "-wx", "com.apple.FinderInfo", hex.EncodeToString(info[:]), path)
}

func hdiutilAttachRetrying(args ...string) (string, error) {
	var first, err error
	for i := range 5 {
		var disk string
		disk, err = hdiutilAttach(args...)
		if err == nil {
			return disk, nil
		}
		if first == nil {
			first = err
		}
		if !isHdiutilBusy(err) && !strings.Contains(err.Error(), "no mountable file systems") {
			break
		}
		if i < 4 {
			time.Sleep(time.Duration(2<<i) * time.Second)
		}
	}
	if err != first {
		return "", fmt.Errorf("%w (first attempt: %v)", err, first)
	}
	return "", err
}

func hdiutilAttach(args ...string) (string, error) {
	cmd := exec.Command("/usr/bin/hdiutil", append([]string{"attach"}, args...)...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		if disk := extractAttachedDisk(string(out)); disk != "" {
			_ = exec.Command("/usr/bin/hdiutil", "detach", "-force", disk).Run()
		}
		return "", fmt.Errorf("hdiutil attach failed: %v (%s)", err, strings.TrimSpace(stderr.String()))
	}
	disk := extractAttachedDisk(string(out))
	if disk == "" {
		return "", fmt.Errorf("hdiutil attach returned no device: %s", strings.TrimSpace(string(out)))
	}
	return disk, nil
}

func extractAttachedDisk(out string) string {
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) > 0 && strings.HasPrefix(fields[0], "/dev/disk") {
			return fields[0]
		}
	}
	return ""
}

func hdiutilRetrying(args ...string) error {
	var first, err error
	for i := range 5 {
		err = runCommand("/usr/bin/hdiutil", args...)
		if err == nil {
			return nil
		}
		if first == nil {
			first = err
		}
		if !isHdiutilBusy(err) {
			break
		}
		if i < 4 {
			time.Sleep(time.Duration(2<<i) * time.Second)
		}
	}
	if err != first {
		return fmt.Errorf("%w (first attempt: %v)", err, first)
	}
	return err
}

func isHdiutilBusy(err error) bool {
	return err != nil && strings.Contains(err.Error(), "Resource busy")
}

func runCommand(bin string, args ...string) error {
	out, err := exec.Command(bin, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %v\n%s", filepath.Base(bin), strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func copyFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func fileExists(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir()
}
