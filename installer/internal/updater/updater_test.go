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
