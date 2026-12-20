package updater

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCompareSemver(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"1.0.1", "1.0.0", 1},
		{"2.0.0-beta.10", "2.0.0-beta.2", 1},
		{"2.0.0", "2.0.0-beta.10", 1},
		{"1.2.3-alpha.1", "1.2.3-beta.1", -1},
		{"1.2.3-alpha", "1.2.3-alpha.1", -1},
		{"1.0.1", "1.0.1", 0},
	}
	for _, tc := range cases {
		got, err := CompareSemver(tc.a, tc.b)
		if err != nil {
			t.Fatalf("CompareSemver(%q, %q) err: %v", tc.a, tc.b, err)
		}
		if got != tc.want {
			t.Fatalf("CompareSemver(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestVerifySignedManifestAndTamperRejection(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.StdEncoding.EncodeToString(pub)

	payloadObj := ManifestPayload{
		FormatVersion: FormatVersion,
		GeneratedAt:   "2026-12-20T00:00:00Z",
		Channels: ManifestChannels{
			Stable: &ReleaseEntry{
				Version: "1.1.0",
				Tag:     "v1.1.0",
				Notes:   "- 修复若干问题",
			},
		},
	}
	payloadBytes, _ := json.Marshal(payloadObj)
	sig := ed25519.Sign(priv, payloadBytes)
	env := SignedEnvelope{
		FormatVersion: FormatVersion,
		KeyID:         KeyID,
		Payload:       string(payloadBytes),
		Signature:     base64.StdEncoding.EncodeToString(sig),
	}
	raw, _ := json.Marshal(env)

	got, err := VerifySignedManifest(raw, pubB64, KeyID)
	if err != nil {
		t.Fatalf("VerifySignedManifest failed: %v", err)
	}
	if got.Channels.Stable == nil || got.Channels.Stable.Version != "1.1.0" {
		t.Fatalf("unexpected payload: %+v", got)
	}

	// Tampered payload must be rejected
	env.Payload = string(payloadBytes) + " "
	tampered, _ := json.Marshal(env)
	if _, err := VerifySignedManifest(tampered, pubB64, KeyID); err == nil {
		t.Fatal("expected tampered manifest to fail verification")
	}
}

func TestSecurityValidators(t *testing.T) {
	if err := ValidateTrustedHTTPSURL("https://henjihenji.com/t/henji-ai-ps/update.json"); err != nil {
		t.Fatalf("expected trusted host allowed: %v", err)
	}
	if err := ValidateTrustedHTTPSURL("http://henjihenji.com/t/henji-ai-ps/update.json"); err == nil {
		t.Fatal("expected http rejected")
	}
	if err := ValidateTrustedHTTPSURL("https://ghfast.top/https://github.com/a/b"); err == nil {
		t.Fatal("expected untrusted proxy domain rejected")
	}
	if err := ValidateSafeFilename("HenjiAI-PS_1.1.0_windows-x64-installer.exe", ".exe"); err != nil {
		t.Fatalf("expected safe filename accepted: %v", err)
	}
	if err := ValidateSafeFilename("../evil.exe", ".exe"); err == nil {
		t.Fatal("expected path traversal rejected")
	}
}

func TestDownloadVerifiedAssetFallbackAndCacheReuse(t *testing.T) {
	content := []byte("fake-installer-binary-payload-0123456789")
	sum := sha256.Sum256(content)
	shaHex := hex.EncodeToString(sum[:])

	hitsGood := 0
	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("corrupted-bytes-of-same-length-01234567"))
	}))
	defer badSrv.Close()

	goodSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitsGood++
		if r.Header.Get("User-Agent") == "" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = w.Write(content)
	}))
	defer goodSrv.Close()

	spec := AssetSpec{
		Filename:  "HenjiAI-PS_1.1.0_windows-x64-installer.exe",
		SizeBytes: int64(len(content)),
		SHA256:    shaHex,
		URLs:      []string{badSrv.URL + "/bad.exe", goodSrv.URL + "/good.exe"},
	}

	dir := t.TempDir()
	path1, err := DownloadVerifiedAsset(context.Background(), spec, ".exe", dir, true, nil)
	if err != nil {
		t.Fatalf("DownloadVerifiedAsset failed: %v", err)
	}
	if filepath.Base(path1) != spec.Filename {
		t.Fatalf("unexpected path: %s", path1)
	}
	if hitsGood != 1 {
		t.Fatalf("expected 1 hit on good mirror, got %d", hitsGood)
	}

	// Second call must reuse verified local cache without network
	path2, err := DownloadVerifiedAsset(context.Background(), spec, ".exe", dir, true, nil)
	if err != nil {
		t.Fatalf("cached call failed: %v", err)
	}
	if path2 != path1 || hitsGood != 1 {
		t.Fatalf("expected cache hit with no extra request, hitsGood=%d", hitsGood)
	}
	if _, err := os.Stat(path1 + ".part"); !os.IsNotExist(err) {
		t.Fatal("stale .part file should not exist after completion")
	}
}

func serveSignedTestManifest(t *testing.T, payload ManifestPayload) (string, string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.StdEncoding.EncodeToString(pub)
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	sig := ed25519.Sign(priv, payloadBytes)
	env := SignedEnvelope{
		FormatVersion: FormatVersion,
		KeyID:         KeyID,
		Payload:       string(payloadBytes),
		Signature:     base64.StdEncoding.EncodeToString(sig),
	}
	raw, err := json.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(raw)
	}))
	t.Cleanup(srv.Close)
	return srv.URL + "/update.json", pubB64
}

func makeValidInstallerAsset(version string) AssetSpec {
	filename := "HenjiAI-PS_" + version + "_windows-x64-installer.exe"
	if runtime.GOOS == "darwin" {
		if runtime.GOARCH == "arm64" {
			filename = "HenjiAI-PS_" + version + "_macos-arm64.dmg"
		} else {
			filename = "HenjiAI-PS_" + version + "_macos-x64.dmg"
		}
	}
	return AssetSpec{
		Filename:  filename,
		SizeBytes: 1024 * 1024,
		SHA256:    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		URLs: []string{
			"https://github.com/henjicc/henji-ai-ps/releases/download/v" + version + "/" + filename,
		},
	}
}

func TestCheckPluginUpdateRejectsEmptyAndInvalidPlaceholderAssets(t *testing.T) {
	// 1. High-version stub manifest with empty assets: {} must NOT trigger HasUpdate for v0.1.0.
	emptyURL, emptyPub := serveSignedTestManifest(t, ManifestPayload{
		FormatVersion: FormatVersion,
		GeneratedAt:   "2026-12-20T00:00:00Z",
		Channels: ManifestChannels{
			Stable: &ReleaseEntry{
				Version: "1.0.1",
				Tag:     "v1.0.1",
				Notes:   "- 空壳占位",
				Assets:  map[string]AssetSpec{},
			},
			Beta: &ReleaseEntry{
				Version: "1.0.1",
				Tag:     "v1.0.1",
				Notes:   "- 空壳占位",
				Assets:  map[string]AssetSpec{},
			},
		},
	})
	res, err := checkPluginUpdateWithKey(context.Background(), "0.1.0", "stable", []string{emptyURL}, emptyPub, KeyID)
	if err != nil {
		t.Fatalf("checkPluginUpdateWithKey(empty assets) err: %v", err)
	}
	if res.HasUpdate {
		t.Fatalf("expected HasUpdate=false for empty-assets placeholder 1.0.1, got true (latest=%s)", res.LatestVersion)
	}
	if res.LatestVersion != "0.1.0" || res.Entry != nil || res.Asset != nil {
		t.Fatalf("expected fallback to current version with nil entry/asset, got %+v", res)
	}

	// 2. Stub manifest whose assets have invalid URL/SHA-256 must also return HasUpdate=false.
	invalidURL, invalidPub := serveSignedTestManifest(t, ManifestPayload{
		FormatVersion: FormatVersion,
		GeneratedAt:   "2026-12-20T00:00:00Z",
		Channels: ManifestChannels{
			Stable: &ReleaseEntry{
				Version: "1.0.1",
				Tag:     "v1.0.1",
				Assets: map[string]AssetSpec{
					CurrentInstallerPlatformKey(): {
						Filename:  "HenjiAI-PS_1.0.1_windows-x64-installer.exe",
						SizeBytes: 1024,
						SHA256:    "not-a-sha256",
						URLs:      []string{"http://untrusted.example.com/file.exe"},
					},
				},
			},
		},
	})
	res, err = checkPluginUpdateWithKey(context.Background(), "0.1.0", "stable", []string{invalidURL}, invalidPub, KeyID)
	if err != nil {
		t.Fatalf("checkPluginUpdateWithKey(invalid assets) err: %v", err)
	}
	if res.HasUpdate {
		t.Fatalf("expected HasUpdate=false for invalid assets, got true")
	}

	// 3. Real release 0.1.1 with valid platform asset triggers HasUpdate=true for v0.1.0.
	realAsset := makeValidInstallerAsset("0.1.1")
	realURL, realPub := serveSignedTestManifest(t, ManifestPayload{
		FormatVersion: FormatVersion,
		GeneratedAt:   "2026-12-20T00:00:00Z",
		Channels: ManifestChannels{
			Stable: &ReleaseEntry{
				Version: "0.1.1",
				Tag:     "v0.1.1",
				Notes:   "- 正式版本更新",
				Assets: map[string]AssetSpec{
					CurrentInstallerPlatformKey(): realAsset,
				},
			},
		},
	})
	res, err = checkPluginUpdateWithKey(context.Background(), "0.1.0", "stable", []string{realURL}, realPub, KeyID)
	if err != nil {
		t.Fatalf("checkPluginUpdateWithKey(real 0.1.1) err: %v", err)
	}
	if !res.HasUpdate || res.LatestVersion != "0.1.1" || res.Asset == nil {
		t.Fatalf("expected HasUpdate=true with matched asset for real 0.1.1, got %+v", res)
	}

	// 4. In beta channel, a higher-version empty stable stub must NOT shadow a valid beta release.
	betaAsset := makeValidInstallerAsset("0.2.0-beta.1")
	mixedURL, mixedPub := serveSignedTestManifest(t, ManifestPayload{
		FormatVersion: FormatVersion,
		GeneratedAt:   "2026-12-20T00:00:00Z",
		Channels: ManifestChannels{
			Stable: &ReleaseEntry{
				Version: "1.0.1",
				Tag:     "v1.0.1",
				Assets:  map[string]AssetSpec{},
			},
			Beta: &ReleaseEntry{
				Version:    "0.2.0-beta.1",
				Tag:        "v0.2.0-beta.1",
				Prerelease: true,
				Assets: map[string]AssetSpec{
					CurrentInstallerPlatformKey(): betaAsset,
				},
			},
		},
	})
	res, err = checkPluginUpdateWithKey(context.Background(), "0.1.0-beta.1", "beta", []string{mixedURL}, mixedPub, KeyID)
	if err != nil {
		t.Fatalf("checkPluginUpdateWithKey(beta with empty stable stub) err: %v", err)
	}
	if !res.HasUpdate || res.LatestVersion != "0.2.0-beta.1" || res.Asset == nil {
		t.Fatalf("expected valid beta 0.2.0-beta.1 not shadowed by empty stable stub, got %+v", res)
	}
}

func TestCheckNodeUpdateRequiresValidZipAsset(t *testing.T) {
	// Empty assets stub must return HasUpdate=false even when installedVersion is empty.
	emptyURL, emptyPub := serveSignedTestManifest(t, ManifestPayload{
		FormatVersion: FormatVersion,
		Component:     "comfyui-henjicc",
		GeneratedAt:   "2026-12-20T00:00:00Z",
		Channels: ManifestChannels{
			Stable: &ReleaseEntry{
				Version: "1.0.1",
				Tag:     "v1.0.1",
				Assets:  map[string]AssetSpec{},
			},
		},
	})
	for _, installed := range []string{"", "0.1.0"} {
		res, err := checkNodeUpdateWithKey(context.Background(), installed, []string{emptyURL}, emptyPub, KeyID)
		if err != nil {
			t.Fatalf("checkNodeUpdateWithKey(empty, installed=%q) err: %v", installed, err)
		}
		if res.HasUpdate || res.Asset != nil {
			t.Fatalf("expected HasUpdate=false and Asset=nil for empty node stub (installed=%q), got %+v", installed, res)
		}
	}

	// Valid node zip asset reports HasUpdate=true for 0.1.0 -> 0.1.1.
	realURL, realPub := serveSignedTestManifest(t, ManifestPayload{
		FormatVersion: FormatVersion,
		Component:     "comfyui-henjicc",
		GeneratedAt:   "2026-12-20T00:00:00Z",
		Channels: ManifestChannels{
			Stable: &ReleaseEntry{
				Version: "0.1.1",
				Tag:     "v0.1.1",
				Assets: map[string]AssetSpec{
					"zip": {
						Filename:  "ComfyUI-Henjicc_0.1.1.zip",
						SizeBytes: 20480,
						SHA256:    "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
						URLs: []string{
							"https://github.com/henjicc/ComfyUI-Henjicc/releases/download/v0.1.1/ComfyUI-Henjicc_0.1.1.zip",
						},
					},
				},
			},
		},
	})
	res, err := checkNodeUpdateWithKey(context.Background(), "0.1.0", []string{realURL}, realPub, KeyID)
	if err != nil {
		t.Fatalf("checkNodeUpdateWithKey(real 0.1.1) err: %v", err)
	}
	if !res.HasUpdate || res.LatestVersion != "0.1.1" || res.Asset == nil {
		t.Fatalf("expected HasUpdate=true with zip asset for 0.1.1, got %+v", res)
	}
}

func TestVerifyAndLaunchOTAUpdateValidationAndArgs(t *testing.T) {
	dir := t.TempDir()
	fakeExe := filepath.Join(dir, "HenjiAI-PS_0.2.0_windows-x64-installer.exe")
	content := []byte("ota-payload-bytes")
	if err := os.WriteFile(fakeExe, content, 0o644); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(content)
	goodSHA := hex.EncodeToString(sum[:])

	// Wrong SHA-256 must fail before spawning anything.
	if err := VerifyAndLaunchOTAUpdate(fakeExe, "0000000000000000000000000000000000000000000000000000000000000000", filepath.Join(dir, "HenjiAI-PS.exe"), "0.1.0"); err == nil {
		t.Fatal("expected SHA-256 mismatch to be rejected before launch")
	}

	// Empty targetExe must fail even when SHA matches.
	if err := VerifyAndLaunchOTAUpdate(fakeExe, goodSHA, "   ", "0.1.0"); err == nil {
		t.Fatal("expected empty targetExe to be rejected before launch")
	}

	// Verify exact headless CLI args constructed for OTA handoff.
	args := buildOTAUpdateArgs(`C:\Users\Demo\AppData\Local\HenjiAI-PS\HenjiAI-PS.exe`, 4242, "0.1.0")
	want := []string{
		"--apply-ota-update",
		"--target", `C:\Users\Demo\AppData\Local\HenjiAI-PS\HenjiAI-PS.exe`,
		"--parent-pid", "4242",
		"--from-version", "0.1.0",
	}
	if len(args) != len(want) {
		t.Fatalf("args len = %d, want %d: %v", len(args), len(want), args)
	}
	for i := range want {
		if args[i] != want[i] {
			t.Fatalf("args[%d] = %q, want %q", i, args[i], want[i])
		}
	}
}
