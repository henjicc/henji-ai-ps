//go:build darwin

package diagnostics

import (
	"context"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestDarwinHostProbeAndParsers(t *testing.T) {
	vmSample := `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    1000.
Pages active:                                  2000.
Pages inactive:                                3000.
Pages speculative:                              500.
Pages purgeable:                                500.
`
	wantAvail := uint64(1000+3000+500+500) * 16384
	if got := parseVMStatAvailBytes(vmSample); got != wantAvail {
		t.Fatalf("parseVMStatAvailBytes = %d, want %d", got, wantAvail)
	}

	spSample := `{"SPDisplaysDataType":[{"_name":"Apple M4","sppci_model":"Apple M4","spdisplays_vendor":"sppci_vendor_Apple","sppci_cores":"8"}]}`
	const ram16 = uint64(16) * 1024 * 1024 * 1024
	gpus := parseSPDisplaysJSON([]byte(spSample), ram16)
	if len(gpus) != 1 || !gpus[0].UMA || !gpus[0].CacheCoherentUMA || gpus[0].UMAMethod != "apple-silicon" || gpus[0].VendorID != 0x106b || gpus[0].SharedSystemBytes != ram16 {
		t.Fatalf("unexpected parsed Apple Silicon GPU: %+v", gpus)
	}
	if !strings.Contains(gpus[0].Description, "Apple M4") {
		t.Fatalf("expected Apple M4 in description, got %q", gpus[0].Description)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	p := probeHost(ctx)
	if p.MacOSVersion == "" {
		t.Fatal("expected non-empty MacOSVersion on macOS host")
	}
	if p.PhysicalRAMBytes == 0 || p.OSRAMTotalBytes == 0 {
		t.Fatalf("expected non-zero RAM on macOS host, got %+v", p)
	}
	if runtime.GOARCH == "arm64" {
		if len(p.GPUs) == 0 || !p.GPUs[0].UMA {
			t.Fatalf("expected UMA Apple Silicon GPU on arm64 macOS, got %+v", p.GPUs)
		}
	}
}
