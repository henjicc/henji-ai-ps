package psdeploy

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

func buildTestPluginZip(t *testing.T, prefix, version string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	files := map[string]string{
		prefix + "manifest.json": `{"id":"com.henjicc.henji-ai-ps","version":"` + version + `"}`,
		prefix + "index.html":    `<html><body>henji</body></html>`,
	}
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestInstallUpgradeUninstallAndCleanCcx(t *testing.T) {
	tmp := t.TempDir()
	pluginsDir := filepath.Join(tmp, "Plug-ins")

	// Install v1.0.0 from wrapped zip (e.g. dist/manifest.json inside zip)
	zipV1 := buildTestPluginZip(t, "henji-ai-ps/", "1.0.0")
	if err := InstallFromPayload(pluginsDir, PayloadSource{ZipBytes: zipV1}); err != nil {
		t.Fatalf("install v1 failed: %v", err)
	}
	if got := psdetect.ReadInstalledPluginVersion(pluginsDir); got != "1.0.0" {
		t.Fatalf("got version %q, want 1.0.0", got)
	}

	// Upgrade to v1.0.1 cleans stale files cleanly
	staleFile := filepath.Join(pluginsDir, psdetect.PluginFolderName, "stale.js")
	_ = os.WriteFile(staleFile, []byte("old"), 0o644)

	zipV2 := buildTestPluginZip(t, "", "1.0.1")
	if err := InstallFromPayload(pluginsDir, PayloadSource{ZipBytes: zipV2}); err != nil {
		t.Fatalf("upgrade v2 failed: %v", err)
	}
	if got := psdetect.ReadInstalledPluginVersion(pluginsDir); got != "1.0.1" {
		t.Fatalf("got version %q, want 1.0.1", got)
	}
	if _, err := os.Stat(staleFile); !os.IsNotExist(err) {
		t.Fatalf("expected stale file to be removed on clean upgrade")
	}

	// Uninstall removes plugin dir cleanly
	if err := Uninstall(pluginsDir); err != nil {
		t.Fatalf("uninstall failed: %v", err)
	}
	if got := psdetect.ReadInstalledPluginVersion(pluginsDir); got != "" {
		t.Fatalf("expected empty version after uninstall, got %q", got)
	}

	// Clean CCX conflict preserves other plugins
	psJSON := filepath.Join(tmp, "PS.json")
	raw := `{"plugins":[{"pluginId":"com.henjicc.henji-ai-ps","status":"enabled"},{"pluginId":"com.other.plugin","status":"enabled"}]}`
	if err := os.WriteFile(psJSON, []byte(raw), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := CleanCcxConflict(psJSON); err != nil {
		t.Fatalf("CleanCcxConflict failed: %v", err)
	}
	if psdetect.HasCcxConflictInFile(psJSON) {
		t.Fatal("expected conflict removed")
	}
	after, _ := os.ReadFile(psJSON)
	if !bytes.Contains(after, []byte("com.other.plugin")) {
		t.Fatal("expected unrelated plugin preserved")
	}
}

func buildCustomZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestInstallFromCcxFlatZipAndRejectWrapperZip(t *testing.T) {
	cases := []struct {
		name     string
		manifest string
		version  string
	}{
		{
			name:     "ccx single-object host",
			manifest: `{"id":"com.henjicc.henji-ai-ps","version":"1.0.1","manifestVersion":5,"host":{"app":"PS","minVersion":"27.0.0","apiVersion":2}}`,
			version:  "1.0.1",
		},
		{
			name:     "dist array host",
			manifest: `{"id":"com.henjicc.henji-ai-ps","version":"1.0.2","manifestVersion":5,"host":[{"app":"PS","minVersion":"27.0.0","apiVersion":2}]}`,
			version:  "1.0.2",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pluginsDir := filepath.Join(t.TempDir(), "Plug-ins")
			ccxZip := buildCustomZip(t, map[string]string{
				"manifest.json":                tc.manifest,
				"index.html":                   `<html></html>`,
				"assets/index.js":              `console.log("ok");`,
				"icons/dark.png":               "png",
				"webview-ui/ai-gen-panel.html": `<html><body>panel</body></html>`,
			})
			if err := InstallFromPayload(pluginsDir, PayloadSource{ZipBytes: ccxZip}); err != nil {
				t.Fatalf("install failed: %v", err)
			}
			if got := psdetect.ReadInstalledPluginVersion(pluginsDir); got != tc.version {
				t.Fatalf("got version %q, want %q", got, tc.version)
			}
			webviewPanel := filepath.Join(pluginsDir, psdetect.PluginFolderName, "webview-ui", "ai-gen-panel.html")
			if _, err := os.Stat(webviewPanel); err != nil {
				t.Fatalf("expected extracted webview panel html: %v", err)
			}
		})
	}

	t.Run("reject outer wrapper zip without manifest", func(t *testing.T) {
		pluginsDir := filepath.Join(t.TempDir(), "Plug-ins")
		wrapperZip := buildCustomZip(t, map[string]string{
			"com.henjicc.henji-ai-ps_PS.ccx": "nested-ccx",
			"readme.txt":                     "sample readme",
		})
		if err := InstallFromPayload(pluginsDir, PayloadSource{ZipBytes: wrapperZip}); err == nil {
			t.Fatal("expected wrapper zip without manifest.json to fail")
		}
	})
}

func TestInstallUpgradeUninstallBridgeAndCompanionApp(t *testing.T) {
	tmp := t.TempDir()
	pluginsDir := filepath.Join(tmp, "Plug-ins")

	// 1. Tampered bridge bytes must fail verification when SkipBridgeVerify is false.
	if err := InstallBridge(pluginsDir, PayloadSource{BridgeBytes: []byte("tampered")}); err == nil {
		t.Fatal("expected tampered bridge bytes to be rejected by SHA-256 verification")
	}

	// 2. Fresh bridge install -> upgrade -> uninstall via ExecutePlan.
	bridgeV1 := filepath.Join(tmp, "bridge-v1.8li")
	bridgeV2 := filepath.Join(tmp, "bridge-v2.8li")
	_ = os.WriteFile(bridgeV1, []byte("bridge-v1"), 0o644)
	_ = os.WriteFile(bridgeV2, []byte("bridge-v2"), 0o644)

	planInstall := OpPlan{
		BridgePath:       bridgeV1,
		SkipBridgeVerify: true,
		Actions:          []OpAction{{Kind: "install_bridge", PluginsDir: pluginsDir}},
	}
	if err := ValidatePlanActionPaths(planInstall); err != nil {
		t.Fatalf("ValidatePlanActionPaths failed: %v", err)
	}
	if _, err := ExecutePlan(planInstall); err != nil {
		t.Fatalf("install_bridge v1 failed: %v", err)
	}
	if ver := psdetect.ReadInstalledBridgeVersion(pluginsDir); ver == "" {
		t.Fatal("expected bridge to be detected after install")
	}

	planUpgrade := OpPlan{
		BridgePath:       bridgeV2,
		SkipBridgeVerify: true,
		Actions:          []OpAction{{Kind: "install_bridge", PluginsDir: pluginsDir}},
	}
	if _, err := ExecutePlan(planUpgrade); err != nil {
		t.Fatalf("install_bridge v2 upgrade failed: %v", err)
	}
	rawInstalled, err := os.ReadFile(filepath.Join(pluginsDir, psdetect.BridgeFileName))
	if err != nil || string(rawInstalled) != "bridge-v2" {
		t.Fatalf("expected upgraded bridge-v2 contents, got %q (%v)", string(rawInstalled), err)
	}

	if _, err := ExecutePlan(OpPlan{Actions: []OpAction{{Kind: "uninstall_bridge", PluginsDir: pluginsDir}}}); err != nil {
		t.Fatalf("uninstall_bridge failed: %v", err)
	}
	if ver := psdetect.ReadInstalledBridgeVersion(pluginsDir); ver != "" {
		t.Fatalf("expected bridge removed after uninstall, got %q", ver)
	}

	// 3. Companion app install -> upgrade -> uninstall & companion-path.txt lifecycle.
	compDst := filepath.Join(tmp, "HenjiAI", "companion", "henji-companion.exe")
	regPath := filepath.Join(tmp, "HenjiAI", "companion-path.txt")
	if _, err := DeployCompanionAppTo(compDst, PayloadSource{
		CompanionBytes:        []byte("companion-v1"),
		CompanionVersion:      "0.3.0",
		CompanionRegistryPath: regPath,
	}); err != nil {
		t.Fatalf("DeployCompanionAppTo v1 failed: %v", err)
	}
	regRaw, err := os.ReadFile(regPath)
	if err != nil || string(regRaw) != compDst {
		t.Fatalf("companion-path.txt = %q (%v), want %q", string(regRaw), err, compDst)
	}
	if _, err := DeployCompanionAppTo(compDst, PayloadSource{
		CompanionBytes:        []byte("companion-v2"),
		CompanionVersion:      "0.3.1",
		CompanionRegistryPath: regPath,
	}); err != nil {
		t.Fatalf("DeployCompanionAppTo v2 upgrade failed: %v", err)
	}
	if got, _ := os.ReadFile(compDst); string(got) != "companion-v2" {
		t.Fatalf("upgraded companion bytes = %q, want companion-v2", string(got))
	}
	if err := RemoveCompanionAppAt(compDst, regPath, nil); err != nil {
		t.Fatalf("RemoveCompanionAppAt failed: %v", err)
	}
	if _, err := os.Stat(compDst); !os.IsNotExist(err) {
		t.Fatal("expected companion binary removed")
	}
	if _, err := os.Stat(regPath); !os.IsNotExist(err) {
		t.Fatal("expected companion-path.txt removed")
	}
}

func makeSyntheticMacBridgeBundle(t *testing.T, parentDir, version, extraFile string) string {
	t.Helper()
	bundleDir := filepath.Join(parentDir, psdetect.MacBridgeBundleName)
	_ = os.MkdirAll(filepath.Join(bundleDir, "Contents", "MacOS"), 0o755)
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>com.henjicc.ps-bridge</string>
	<key>CFBundleShortVersionString</key>
	<string>` + version + `</string>
</dict>
</plist>`
	if err := os.WriteFile(filepath.Join(bundleDir, "Contents", "Info.plist"), []byte(plist), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bundleDir, "Contents", "MacOS", "HenjiBridge"), []byte("bridge-"+version), 0o644); err != nil {
		t.Fatal(err)
	}
	if extraFile != "" {
		if err := os.WriteFile(filepath.Join(bundleDir, "Contents", extraFile), []byte("stale"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return bundleDir
}

func TestMacPluginBundleInstallUpgradeAndFailedInstallPreservesUXP(t *testing.T) {
	tmp := t.TempDir()
	pluginsDir := filepath.Join(tmp, "Plug-ins")

	// 1. Install macOS HenjiBridge.plugin from packed .plugin.zip and verify version & executable bit.
	srcV1 := makeSyntheticMacBridgeBundle(t, filepath.Join(tmp, "v1"), "0.4.0", "stale.rsrc")
	zipV1, err := psbridge.PackPluginBundleZip(srcV1)
	if err != nil {
		t.Fatalf("PackPluginBundleZip: %v", err)
	}
	if err := InstallBridge(pluginsDir, PayloadSource{BridgeBytes: zipV1, SkipBridgeVerify: true}); err != nil {
		t.Fatalf("InstallBridge from .plugin.zip failed: %v", err)
	}
	if got := psdetect.ReadInstalledBridgeVersion(pluginsDir); got != "0.4.0" {
		t.Fatalf("ReadInstalledBridgeVersion = %q, want 0.4.0", got)
	}
	if runtime.GOOS != "windows" {
		fi, serr := os.Stat(filepath.Join(pluginsDir, psdetect.MacBridgeBundleName, "Contents", "MacOS", "HenjiBridge"))
		if serr != nil || fi.Mode().Perm()&0o111 == 0 {
			t.Fatalf("expected Contents/MacOS/HenjiBridge to be executable, err=%v mode=%v", serr, fi.Mode())
		}
	}

	// 2. Upgrade from local .plugin directory removes stale files from previous bundle.
	srcV2 := makeSyntheticMacBridgeBundle(t, filepath.Join(tmp, "v2"), "0.5.0", "")
	if err := InstallBridge(pluginsDir, PayloadSource{BridgeFilePath: srcV2, SkipBridgeVerify: true}); err != nil {
		t.Fatalf("InstallBridge upgrade from .plugin dir failed: %v", err)
	}
	if got := psdetect.ReadInstalledBridgeVersion(pluginsDir); got != "0.5.0" {
		t.Fatalf("ReadInstalledBridgeVersion after upgrade = %q, want 0.5.0", got)
	}
	if _, err := os.Stat(filepath.Join(pluginsDir, psdetect.MacBridgeBundleName, "Contents", "stale.rsrc")); !os.IsNotExist(err) {
		t.Fatal("expected stale file inside previous HenjiBridge.plugin bundle to be removed on upgrade")
	}

	// 3. Failed install_bridge in ExecutePlan must NEVER uninstall existing legacy UXP folder.
	uxpZip := buildTestPluginZip(t, "", "0.1.7")
	if err := InstallFromPayload(pluginsDir, PayloadSource{ZipBytes: uxpZip}); err != nil {
		t.Fatalf("seed legacy UXP failed: %v", err)
	}
	_, planErr := ExecutePlan(OpPlan{
		BridgePath:       filepath.Join(tmp, "nonexistent-bridge.zip"),
		SkipBridgeVerify: true,
		Actions: []OpAction{
			{Kind: "install_bridge", PluginsDir: pluginsDir},
			{Kind: "uninstall", PluginsDir: pluginsDir},
		},
	})
	if planErr == nil {
		t.Fatal("expected ExecutePlan to fail when bridge source is missing")
	}
	if gotUXP := psdetect.ReadInstalledPluginVersion(pluginsDir); gotUXP != "0.1.7" {
		t.Fatalf("failed install_bridge wiped existing UXP plugin: got %q, want 0.1.7", gotUXP)
	}

	if err := UninstallBridge(pluginsDir); err != nil {
		t.Fatalf("UninstallBridge failed: %v", err)
	}
	if got := psdetect.ReadInstalledBridgeVersion(pluginsDir); got != "" {
		t.Fatalf("expected empty bridge version after UninstallBridge, got %q", got)
	}
}
