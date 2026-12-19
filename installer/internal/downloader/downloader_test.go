package downloader

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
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

func makeValidSafetensorsPayload(body string) []byte {
	hdr := `{"__metadata__":{"format":"pt"}}`
	buf := make([]byte, 8+len(hdr)+len(body))
	binary.LittleEndian.PutUint64(buf[:8], uint64(len(hdr)))
	copy(buf[8:], hdr)
	copy(buf[8+len(hdr):], body)
	return buf
}

func TestDownloadMirrorFallbackResumeAndSHA256(t *testing.T) {
	payload := makeValidSafetensorsPayload(strings.Repeat("henji-model-chunk-0123456789abcdef", 64))
	sum := sha256.Sum256(payload)
	wantSHA := hex.EncodeToString(sum[:])

	badMirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "mirror unavailable", http.StatusBadGateway)
	}))
	defer badMirror.Close()

	var sawRange bool
	goodMirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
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
		Client:       goodMirror.Client(),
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

func TestDownloadRejectsHtml200AndFallsBack(t *testing.T) {
	payload := makeValidSafetensorsPayload(strings.Repeat("binary-safetensors-data", 32))
	htmlTrap := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("<html><body>Login Required</body></html>"))
	}))
	defer htmlTrap.Close()

	good := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer good.Close()

	destPath := filepath.Join(t.TempDir(), "weights.safetensors")
	err := DownloadWithFallback(context.Background(), Request{
		Sources: []manifest.ResolvedMirrorURL{
			{Provider: "modelscope", URL: htmlTrap.URL},
			{Provider: "hf-mirror", URL: good.URL},
		},
		DestPath:     destPath,
		ExpectedSize: int64(len(payload)),
		Client:       good.Client(),
	})
	if err != nil {
		t.Fatalf("expected fallback past HTML 200 trap, got: %v", err)
	}
	got, _ := os.ReadFile(destPath)
	if string(got) != string(payload) {
		t.Fatalf("unexpected downloaded payload")
	}
}

func TestDownloadRejectsCorruptSafetensorsLFSAndCleansPartBeforeFallback(t *testing.T) {
	payload := makeValidSafetensorsPayload(strings.Repeat("real-weights-data", 40))
	lfsPointer := []byte("version https://git-lfs.github.com/spec/v1\noid sha256:0000\nsize 123456\n")
	badMirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(lfsPointer)
	}))
	defer badMirror.Close()

	goodMirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer goodMirror.Close()

	destPath := filepath.Join(t.TempDir(), "model.safetensors")
	err := DownloadWithFallback(context.Background(), Request{
		Sources: []manifest.ResolvedMirrorURL{
			{Provider: "modelscope", URL: badMirror.URL},
			{Provider: "hf-mirror", URL: goodMirror.URL},
		},
		DestPath: destPath,
		Client:   goodMirror.Client(),
	})
	if err != nil {
		t.Fatalf("expected fallback after corrupt LFS pointer, got: %v", err)
	}
	got, _ := os.ReadFile(destPath)
	if string(got) != string(payload) {
		t.Fatalf("fallback payload corrupted by stale .part")
	}
}

func TestDownloadRetriesFromZeroOnHTTP416(t *testing.T) {
	payload := makeValidSafetensorsPayload(strings.Repeat("retry-416-data", 32))
	attempts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts++
		if r.Header.Get("Range") != "" {
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer srv.Close()

	destPath := filepath.Join(t.TempDir(), "retry416.safetensors")
	// Pre-seed oversized stale .part file with unknown ExpectedSize so the server triggers HTTP 416
	if err := os.WriteFile(destPath+".part", make([]byte, len(payload)+500), 0o644); err != nil {
		t.Fatal(err)
	}
	err := DownloadWithFallback(context.Background(), Request{
		Sources:  []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: srv.URL}},
		DestPath: destPath,
		Client:   srv.Client(),
	})
	if err != nil {
		t.Fatalf("expected HTTP 416 retry to succeed, got: %v", err)
	}
	if attempts < 2 {
		t.Fatalf("expected at least 2 attempts for 416 retry, got %d", attempts)
	}
	got, _ := os.ReadFile(destPath)
	if string(got) != string(payload) {
		t.Fatalf("payload mismatch after 416 retry")
	}
}

func TestDownloadDefaultClientRejectsPlainHTTP(t *testing.T) {
	destPath := filepath.Join(t.TempDir(), "plain_http.safetensors")
	err := DownloadWithFallback(context.Background(), Request{
		Sources:  []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: "http://example.com/model.safetensors"}},
		DestPath: destPath,
	})
	if err == nil || !strings.Contains(err.Error(), "HTTPS") {
		t.Fatalf("expected HTTPS enforcement error, got: %v", err)
	}
}
