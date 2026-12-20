//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestDetectNativeArchOnWindowsHost(t *testing.T) {
	arch, err := detectNativeArch()
	if err != nil {
		t.Fatalf("detectNativeArch() failed on Windows host: %v", err)
	}
	if arch != "amd64" && arch != "arm64" {
		t.Fatalf("detectNativeArch() = %q, want amd64 or arm64", arch)
	}
}

// TestHelperChildSpawnsGrandchild is invoked as a subprocess by
// TestRunExtractedChildDoesNotBlockOnDetachedGrandchild.
func TestHelperChildSpawnsGrandchild(t *testing.T) {
	mode := os.Getenv("HENJI_UNIVERSAL_TEST_HELPER")
	switch mode {
	case "child":
		// Spawn a detached grandchild (mimicking native setup launching installed HenjiAI-PS.exe)
		// and exit immediately with code 0.
		cmd := exec.Command(os.Args[0], "-test.run=^TestHelperChildSpawnsGrandchild$")
		cmd.Env = append(os.Environ(), "HENJI_UNIVERSAL_TEST_HELPER=grandchild")
		if err := cmd.Start(); err != nil {
			t.Fatalf("start grandchild: %v", err)
		}
		os.Exit(0)
	case "grandchild":
		time.Sleep(1500 * time.Millisecond)
		os.Exit(0)
	}
}

func TestRunExtractedChildDoesNotBlockOnDetachedGrandchild(t *testing.T) {
	tempDir, err := os.MkdirTemp(t.TempDir(), tempDirPrefix+"test-")
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(tempDir, "dummy.dat")
	if err := os.WriteFile(marker, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv("HENJI_UNIVERSAL_TEST_HELPER", "child")
	start := time.Now()
	code, startErr := runExtractedChild(os.Args[0], []string{"-test.run=^TestHelperChildSpawnsGrandchild$"})
	elapsed := time.Since(start)
	if startErr != nil {
		t.Fatalf("runExtractedChild startErr: %v", startErr)
	}
	if code != 0 {
		t.Fatalf("runExtractedChild exitCode = %d, want 0", code)
	}
	if elapsed > 1200*time.Millisecond {
		t.Fatalf("runExtractedChild blocked for %v (looks like it waited on the detached grandchild)", elapsed)
	}

	if err := removeDirWithRetry(tempDir, 3*time.Second); err != nil {
		t.Fatalf("removeDirWithRetry failed: %v", err)
	}
	if _, err := os.Stat(tempDir); !os.IsNotExist(err) {
		t.Fatalf("expected tempDir %s to be deleted, stat err=%v", tempDir, err)
	}
}
