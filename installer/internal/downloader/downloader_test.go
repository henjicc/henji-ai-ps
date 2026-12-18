package downloader

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
)

func TestDownloadMirrorFallbackResumeAndSHA256(t *testing.T) {
	payload := []byte(strings.Repeat("henji-model-chunk-0123456789abcdef", 64))
	sum := sha256.Sum256(payload)
	wantSHA := hex.EncodeToString(sum[:])

	badMirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "mirror unavailable", http.StatusBadGateway)
	}))
	defer badMirror.Close()

	var sawRange bool
	goodMirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
			sawRange = true
			startStr := strings.TrimSuffix(strings.TrimPrefix(rng, "bytes="), "-")
			start, _ := strconv.Atoi(startStr)
			w.Header().Set("Content-Range", "bytes "+startStr+"-"+strconv.Itoa(len(payload)-1)+"/"+strconv.Itoa(len(payload)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(payload[start:])
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer goodMirror.Close()

	destDir := t.TempDir()
	destPath := filepath.Join(destDir, "test_model.safetensors")

	// Pre-seed first 100 bytes as an interrupted `.part` file to verify HTTP Range resume!
	if err := os.WriteFile(destPath+".part", payload[:100], 0o644); err != nil {
		t.Fatal(err)
	}

	err := DownloadWithFallback(context.Background(), Request{
		Sources: []manifest.ResolvedMirrorURL{
			{Provider: "modelscope", URL: badMirror.URL + "/model.safetensors"},
			{Provider: "hf-mirror", URL: goodMirror.URL + "/model.safetensors"},
		},
		DestPath:     destPath,
		ExpectedSize: int64(len(payload)),
		ExpectedSHA:  wantSHA,
	})
	if err != nil {
		t.Fatalf("DownloadWithFallback failed: %v", err)
	}
	if !sawRange {
		t.Fatal("expected Range resume header on .part continuation")
	}
	got, err := os.ReadFile(destPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(payload) {
		t.Fatal("downloaded payload mismatch")
	}
	if _, err := os.Stat(destPath + ".part"); !os.IsNotExist(err) {
		t.Fatal("expected .part file renamed away on completion")
	}
}
