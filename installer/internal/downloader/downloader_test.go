package downloader

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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

func TestManagerPauseInterruptsStreamAndResumesViaRange(t *testing.T) {
	payload := makeValidSafetensorsPayload(strings.Repeat("streaming-pause-resume-chunk-0123456789", 256))
	sum := sha256.Sum256(payload)
	wantSHA := hex.EncodeToString(sum[:])

	firstChunk := 512
	firstChunkSent := make(chan struct{}, 1)
	var reqCount atomic.Int32
	var sawRange atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := reqCount.Add(1)
		w.Header().Set("Content-Type", "application/octet-stream")
		if n == 1 {
			w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload[:firstChunk])
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			select {
			case firstChunkSent <- struct{}{}:
			default:
			}
			// Stall stream until client cancels or test ends.
			select {
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
			}
			return
		}

		rng := r.Header.Get("Range")
		if strings.HasPrefix(rng, "bytes=") {
			sawRange.Store(true)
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
	defer srv.Close()

	completedCh := make(chan TaskSnapshot, 2)
	mgr := NewManager(ManagerOptions{
		MaxConcurrent: 1,
		Client:        srv.Client(),
		OnComplete: func(snap TaskSnapshot) {
			completedCh <- snap
		},
	})

	destPath := filepath.Join(t.TempDir(), "stream_model.safetensors")
	snap, outcome := mgr.Enqueue(TaskSpec{
		ModelID:      "m1",
		Filename:     "stream_model.safetensors",
		Subdir:       "diffusion_models",
		DestPath:     destPath,
		ExpectedSize: int64(len(payload)),
		ExpectedSHA:  wantSHA,
		Sources:      []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: srv.URL + "/model.safetensors"}},
	})
	if outcome != EnqueueAdded {
		t.Fatalf("expected EnqueueAdded, got %v", outcome)
	}

	// Wait until the first chunk is written to the client and the stream stalls.
	select {
	case <-firstChunkSent:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial streamed chunk")
	}
	// Wait briefly for the client to flush the initial chunk to `.part`.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if st, err := os.Stat(destPath + ".part"); err == nil && st.Size() >= int64(firstChunk) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	pauseStart := time.Now()
	if !mgr.Pause(snap.ID) {
		t.Fatal("expected Pause to succeed on downloading task")
	}
	if !mgr.WaitIdle(500 * time.Millisecond) {
		t.Fatalf("expected Pause to interrupt blocked HTTP stream within 500ms (elapsed %v)", time.Since(pauseStart))
	}

	list := mgr.Snapshot()
	if len(list) != 1 || list[0].Status != StatusPaused || list[0].Error != "" {
		t.Fatalf("expected single Paused task without error, got %+v", list)
	}
	st, err := os.Stat(destPath + ".part")
	if err != nil || st.Size() < int64(firstChunk) || st.Size() >= int64(len(payload)) {
		t.Fatalf("expected partial .part file preserved after pause, err=%v size=%d", err, func() int64 {
			if st == nil {
				return -1
			}
			return st.Size()
		}())
	}
	if list[0].BytesDone != st.Size() {
		t.Fatalf("expected paused BytesDone=%d to match .part size=%d", list[0].BytesDone, st.Size())
	}

	// Resume and verify HTTP Range continuation + SHA-256 verification + rename.
	if _, ok := mgr.Resume(snap.ID, nil); !ok {
		t.Fatal("expected Resume to succeed on paused task")
	}
	select {
	case doneSnap := <-completedCh:
		if doneSnap.Status != StatusDone || doneSnap.BytesDone != int64(len(payload)) {
			t.Fatalf("unexpected completed snapshot: %+v", doneSnap)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for resumed download completion")
	}
	if !sawRange.Load() {
		t.Fatal("expected resumed request to send HTTP Range header")
	}
	got, err := os.ReadFile(destPath)
	if err != nil || string(got) != string(payload) {
		t.Fatalf("resumed file content mismatch: err=%v", err)
	}
	if _, err := os.Stat(destPath + ".part"); !os.IsNotExist(err) {
		t.Fatal("expected .part file removed after completion")
	}
}

func TestManagerPauseQueuedPreventsStartAndNoRangeFallbackResumes(t *testing.T) {
	payloadB := makeValidSafetensorsPayload(strings.Repeat("fallback-200-no-range-data", 64))
	blockA := make(chan struct{})
	startedA := make(chan struct{}, 1)
	var bRequests atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		if strings.HasSuffix(r.URL.Path, "/a") {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("partial-a"))
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			select {
			case startedA <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
			case <-blockA:
			}
			return
		}
		// Server for /b ignores Range header and returns 200 OK (safe full fallback).
		bRequests.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payloadB)
	}))
	defer func() {
		close(blockA)
		srv.Close()
	}()

	completedCh := make(chan TaskSnapshot, 2)
	mgr := NewManager(ManagerOptions{
		MaxConcurrent: 1,
		Client:        srv.Client(),
		OnComplete:    func(s TaskSnapshot) { completedCh <- s },
	})

	tmp := t.TempDir()
	destA := filepath.Join(tmp, "a.safetensors")
	destB := filepath.Join(tmp, "b.safetensors")
	// Pre-seed `.part` for B to verify 200 OK fallback overwrites cleanly without corruption.
	if err := os.WriteFile(destB+".part", []byte("stale-partial-prefix"), 0o644); err != nil {
		t.Fatal(err)
	}

	snapA, _ := mgr.Enqueue(TaskSpec{
		ModelID:      "a",
		Filename:     "a.safetensors",
		DestPath:     destA,
		ExpectedSize: 4096,
		Sources:      []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: srv.URL + "/a"}},
	})
	<-startedA

	snapB, _ := mgr.Enqueue(TaskSpec{
		ModelID:      "b",
		Filename:     "b.safetensors",
		DestPath:     destB,
		ExpectedSize: int64(len(payloadB)),
		Sources:      []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: srv.URL + "/b"}},
	})
	if snapB.Status != StatusQueued {
		t.Fatalf("expected task B to start Queued while A is active, got %s", snapB.Status)
	}

	// Pausing a Queued task transitions directly to Paused and prevents worker pickup.
	if !mgr.Pause(snapB.ID) {
		t.Fatal("expected Pause to succeed on Queued task")
	}
	if !mgr.Cancel(snapA.ID) {
		t.Fatal("expected Cancel to succeed on active task A")
	}
	if !mgr.WaitIdle(500 * time.Millisecond) {
		t.Fatal("timed out waiting for canceled task A to exit")
	}

	if bRequests.Load() != 0 {
		t.Fatalf("paused Queued task B must not be picked up by worker, got %d requests", bRequests.Load())
	}
	snaps := mgr.Snapshot()
	if len(snaps) != 1 || snaps[0].ID != snapB.ID || snaps[0].Status != StatusPaused {
		t.Fatalf("expected only paused task B remaining, got %+v", snaps)
	}

	// Resuming task B succeeds via 200 OK fallback even when server does not honor Range.
	if _, ok := mgr.Resume(snapB.ID, nil); !ok {
		t.Fatal("expected Resume to succeed on paused task B")
	}
	select {
	case done := <-completedCh:
		if done.ID != snapB.ID || done.Status != StatusDone {
			t.Fatalf("unexpected completion: %+v", done)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for task B completion")
	}
	gotB, err := os.ReadFile(destB)
	if err != nil || string(gotB) != string(payloadB) {
		t.Fatalf("task B payload mismatch after 200 OK fallback: err=%v", err)
	}
}

func TestManagerCancelActiveQueuedPausedAndFailedDeletesPartFile(t *testing.T) {
	started := make(chan string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/fail") {
			http.Error(w, "upstream error", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", "1048576")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(make([]byte, 1024))
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		started <- r.URL.Path
		select {
		case <-r.Context().Done():
		case <-time.After(10 * time.Second):
		}
	}))
	defer srv.Close()

	mgr := NewManager(ManagerOptions{
		MaxConcurrent: 1,
		Client:        srv.Client(),
	})
	tmp := t.TempDir()

	// 1. Active Downloading + Queued: cancel Queued first (verifies immediate `.part` deletion),
	// then cancel Active (verifies immediate interrupt + `.part` deletion).
	destActive := filepath.Join(tmp, "active.safetensors")
	destQueued := filepath.Join(tmp, "queued.safetensors")
	if err := os.WriteFile(destQueued+".part", []byte("queued-partial"), 0o644); err != nil {
		t.Fatal(err)
	}

	snapActive, _ := mgr.Enqueue(TaskSpec{
		ModelID: "active", Filename: "active.safetensors", DestPath: destActive, ExpectedSize: 1048576,
		Sources: []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: srv.URL + "/active"}},
	})
	<-started
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if st, err := os.Stat(destActive + ".part"); err == nil && st.Size() > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	snapQueued, _ := mgr.Enqueue(TaskSpec{
		ModelID: "queued", Filename: "queued.safetensors", DestPath: destQueued, ExpectedSize: 1048576,
		Sources: []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: srv.URL + "/queued"}},
	})

	if !mgr.Cancel(snapQueued.ID) {
		t.Fatal("expected Cancel on Queued task to succeed")
	}
	if _, err := os.Stat(destQueued + ".part"); !os.IsNotExist(err) {
		t.Fatalf("expected queued .part file deleted immediately on Cancel, err=%v", err)
	}

	cancelStart := time.Now()
	if !mgr.Cancel(snapActive.ID) {
		t.Fatal("expected Cancel on Downloading task to succeed")
	}
	if len(mgr.Snapshot()) != 0 {
		t.Fatalf("expected canceled task removed immediately from snapshot, got %+v", mgr.Snapshot())
	}
	if !mgr.WaitIdle(500 * time.Millisecond) {
		t.Fatalf("expected Cancel to abort active download within 500ms (elapsed %v)", time.Since(cancelStart))
	}
	if _, err := os.Stat(destActive + ".part"); !os.IsNotExist(err) {
		t.Fatalf("expected active .part file deleted after Cancel, err=%v", err)
	}

	// 2. Paused task: pause active download then cancel -> `.part` deleted.
	destPaused := filepath.Join(tmp, "paused.safetensors")
	snapPaused, _ := mgr.Enqueue(TaskSpec{
		ModelID: "paused", Filename: "paused.safetensors", DestPath: destPaused, ExpectedSize: 1048576,
		Sources: []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: srv.URL + "/paused"}},
	})
	<-started
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if st, err := os.Stat(destPaused + ".part"); err == nil && st.Size() > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !mgr.Pause(snapPaused.ID) || !mgr.WaitIdle(500*time.Millisecond) {
		t.Fatal("expected pause on task before cancel")
	}
	if _, err := os.Stat(destPaused + ".part"); err != nil {
		t.Fatalf("expected .part to exist while paused: %v", err)
	}
	if !mgr.Cancel(snapPaused.ID) {
		t.Fatal("expected Cancel on Paused task to succeed")
	}
	if _, err := os.Stat(destPaused + ".part"); !os.IsNotExist(err) {
		t.Fatalf("expected paused .part deleted on Cancel, err=%v", err)
	}

	// 3. Failed task: cancel removes task and cleans leftover `.part`.
	destFailed := filepath.Join(tmp, "failed.safetensors")
	if err := os.WriteFile(destFailed+".part", []byte("stale-failed-part"), 0o644); err != nil {
		t.Fatal(err)
	}
	snapFailed, _ := mgr.Enqueue(TaskSpec{
		ModelID: "failed", Filename: "failed.safetensors", DestPath: destFailed, ExpectedSize: 1024,
		Sources: []manifest.ResolvedMirrorURL{{Provider: "hf-mirror", URL: srv.URL + "/fail"}},
	})
	if !mgr.WaitIdle(2 * time.Second) {
		t.Fatal("timed out waiting for failed download worker")
	}
	if list := mgr.Snapshot(); len(list) != 1 || list[0].Status != StatusFailed {
		t.Fatalf("expected Failed task in snapshot, got %+v", list)
	}
	if !mgr.Cancel(snapFailed.ID) {
		t.Fatal("expected Cancel on Failed task to succeed")
	}
	if len(mgr.Snapshot()) != 0 {
		t.Fatalf("expected Failed task removed after Cancel, got %+v", mgr.Snapshot())
	}
	if _, err := os.Stat(destFailed + ".part"); !os.IsNotExist(err) {
		t.Fatalf("expected failed .part deleted on Cancel, err=%v", err)
	}
}

func TestManagerDeduplicatesDestAndIgnoresLateProgressAfterPause(t *testing.T) {
	started := make(chan struct{}, 1)
	var workerCalls atomic.Int32
	mgr := NewManager(ManagerOptions{
		MaxConcurrent: 2,
		DownloadFunc: func(ctx context.Context, req Request) error {
			workerCalls.Add(1)
			req.OnProgress(Progress{
				BytesDone:    512,
				TotalBytes:   2048,
				SpeedBps:     1024 * 1024,
				ActiveMirror: "modelscope",
				Status:       StatusDownloading,
			})
			select {
			case started <- struct{}{}:
			default:
			}
			<-ctx.Done()
			// Simulate a stale progress callback arriving after Pause already cancelled ctx.
			req.OnProgress(Progress{
				BytesDone:    768,
				TotalBytes:   2048,
				SpeedBps:     2 * 1024 * 1024,
				ActiveMirror: "modelscope",
				Status:       StatusDownloading,
			})
			return ctx.Err()
		},
	})

	destPath := filepath.Join(t.TempDir(), "dup.safetensors")
	spec := TaskSpec{
		ModelID:      "dup",
		Filename:     "dup.safetensors",
		DestPath:     destPath,
		ExpectedSize: 2048,
		Sources:      []manifest.ResolvedMirrorURL{{Provider: "modelscope", URL: "https://example.com/dup.safetensors"}},
	}

	snap1, outcome1 := mgr.Enqueue(spec)
	if outcome1 != EnqueueAdded {
		t.Fatalf("expected EnqueueAdded, got %v", outcome1)
	}
	<-started

	// Second enqueue of the exact same destination must deduplicate cleanly.
	snap2, outcome2 := mgr.Enqueue(spec)
	if outcome2 != EnqueueAlreadyActive || snap2.ID != snap1.ID {
		t.Fatalf("expected EnqueueAlreadyActive for same DestPath, got outcome=%v id=%s", outcome2, snap2.ID)
	}
	if workerCalls.Load() != 1 {
		t.Fatalf("expected single worker for deduplicated DestPath, got %d", workerCalls.Load())
	}

	if !mgr.Pause(snap1.ID) {
		t.Fatal("expected Pause to succeed")
	}
	if !mgr.WaitIdle(500 * time.Millisecond) {
		t.Fatal("timed out waiting for paused worker to exit")
	}

	list := mgr.Snapshot()
	if len(list) != 1 || list[0].Status != StatusPaused || list[0].SpeedBps != 0 || list[0].Error != "" {
		t.Fatalf("stale progress callback must not overwrite Paused state, got %+v", list)
	}
	if list[0].BytesDone != 512 {
		t.Fatalf("expected stale post-pause progress bytes (768) ignored, got %d", list[0].BytesDone)
	}
}

func TestManagerWaitIdleAcrossQueuedHandoff(t *testing.T) {
	firstStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	var calls atomic.Int32

	mgr := NewManager(ManagerOptions{
		MaxConcurrent: 1,
		DownloadFunc: func(_ context.Context, _ Request) error {
			if calls.Add(1) == 1 {
				firstStarted <- struct{}{}
				<-releaseFirst
			}
			return errors.New("simulated failure")
		},
	})

	dir := t.TempDir()
	mgr.Enqueue(TaskSpec{
		ModelID:      "m1",
		Filename:     "m1.safetensors",
		DestPath:     filepath.Join(dir, "m1.safetensors"),
		ExpectedSize: 1024,
		Sources:      []manifest.ResolvedMirrorURL{{Provider: "modelscope", URL: "https://example.com/m1.safetensors"}},
	})
	mgr.Enqueue(TaskSpec{
		ModelID:      "m2",
		Filename:     "m2.safetensors",
		DestPath:     filepath.Join(dir, "m2.safetensors"),
		ExpectedSize: 1024,
		Sources:      []manifest.ResolvedMirrorURL{{Provider: "modelscope", URL: "https://example.com/m2.safetensors"}},
	})

	<-firstStarted
	waitDone := make(chan bool, 1)
	go func() {
		waitDone <- mgr.WaitIdle(2 * time.Second)
	}()
	// Ensure WaitIdle has captured idleCh before task 1 hands off to queued task 2.
	time.Sleep(20 * time.Millisecond)
	close(releaseFirst)

	select {
	case ok := <-waitDone:
		if !ok {
			t.Fatal("WaitIdle timed out across queued task handoff")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("WaitIdle goroutine hung across queued task handoff")
	}
	if calls.Load() != 2 {
		t.Fatalf("expected both queued tasks to execute, got %d", calls.Load())
	}
}

func TestClearCompletedKeepsUnfinishedTasks(t *testing.T) {
	m := NewManager(ManagerOptions{})
	for id, st := range map[string]Status{"done": StatusDone, "paused": StatusPaused, "failed": StatusFailed} {
		m.tasks = append(m.tasks, &managedTask{snap: TaskSnapshot{ID: id, Status: st}})
	}
	if n := m.ClearCompleted(); n != 1 {
		t.Fatalf("expected 1 cleared task, got %d", n)
	}
	for _, s := range m.Snapshot() {
		if s.Status == StatusDone {
			t.Fatal("completed task still listed")
		}
	}
	if len(m.Snapshot()) != 2 {
		t.Fatal("unfinished tasks must stay in the queue")
	}
}
