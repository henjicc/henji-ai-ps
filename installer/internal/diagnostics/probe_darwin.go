//go:build darwin

package diagnostics

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

func probeHost(ctx context.Context) HostProbe {
	var out HostProbe

	prodVer, _ := unix.Sysctl("kern.osproductversion")
	buildVer, _ := unix.Sysctl("kern.osversion")
	prodVer = strings.TrimSpace(prodVer)
	buildVer = strings.TrimSpace(buildVer)
	if prodVer != "" && buildVer != "" {
		out.MacOSVersion = fmt.Sprintf("%s (%s)", prodVer, buildVer)
	} else if prodVer != "" {
		out.MacOSVersion = prodVer
	}

	if memBytes, err := unix.SysctlUint64("hw.memsize"); err == nil && memBytes > 0 {
		out.PhysicalRAMBytes = memBytes
		out.OSRAMTotalBytes = memBytes
	}

	if ctx.Err() == nil {
		out.OSRAMAvailBytes = probeDarwinAvailRAMBytes(ctx)
		out.GPUs = probeDarwinGPUs(ctx, out.PhysicalRAMBytes)
	}
	return out
}

var (
	vmStatPageSizeRe = regexp.MustCompile(`page size of (\d+) bytes`)
	vmStatFieldRe    = regexp.MustCompile(`^([^:]+):\s+(\d+)`)
)

func probeDarwinAvailRAMBytes(ctx context.Context) uint64 {
	vmCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(vmCtx, "/usr/bin/vm_stat").Output()
	if err != nil {
		return 0
	}
	return parseVMStatAvailBytes(string(out))
}

func parseVMStatAvailBytes(raw string) uint64 {
	pageSize := uint64(16384)
	if runtime.GOARCH == "amd64" {
		pageSize = 4096
	}
	if m := vmStatPageSizeRe.FindStringSubmatch(raw); len(m) >= 2 {
		if ps, err := strconv.ParseUint(m[1], 10, 64); err == nil && ps > 0 {
			pageSize = ps
		}
	}

	var availPages uint64
	for _, line := range strings.Split(raw, "\n") {
		m := vmStatFieldRe.FindStringSubmatch(strings.TrimSpace(line))
		if len(m) < 3 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(m[1]))
		pages, err := strconv.ParseUint(m[2], 10, 64)
		if err != nil {
			continue
		}
		switch key {
		case "pages free", "pages inactive", "pages speculative", "pages purgeable":
			availPages += pages
		}
	}
	return availPages * pageSize
}

type spDisplaysPayload struct {
	SPDisplaysDataType []struct {
		Name       string `json:"_name"`
		Model      string `json:"sppci_model"`
		Vendor     string `json:"spdisplays_vendor"`
		Cores      string `json:"sppci_cores"`
		VRAM       string `json:"spdisplays_vram"`
		VRAMShared string `json:"spdisplays_vram_shared"`
		Metal      string `json:"spdisplays_mtlgpufamilysupport"`
	} `json:"SPDisplaysDataType"`
}

func probeDarwinGPUs(ctx context.Context, physicalRAM uint64) []GPUAdapter {
	spCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(spCtx, "/usr/sbin/system_profiler", "SPDisplaysDataType", "-json").Output()
	if err == nil && len(out) > 0 {
		if gpus := parseSPDisplaysJSON(out, physicalRAM); len(gpus) > 0 {
			return gpus
		}
	}

	// Fast fallback via sysctl when system_profiler times out or returns no entries.
	if brand, err := unix.Sysctl("machdep.cpu.brand_string"); err == nil && strings.TrimSpace(brand) != "" {
		isAppleSilicon := runtime.GOARCH == "arm64" || strings.Contains(strings.ToLower(brand), "apple")
		var vendorID uint32
		umaMethod := "unknown"
		if isAppleSilicon {
			vendorID = 0x106b
			umaMethod = "apple-silicon"
		}
		return []GPUAdapter{
			{
				Description:       strings.TrimSpace(brand),
				VendorID:          vendorID,
				SharedSystemBytes: physicalRAM,
				UMA:               isAppleSilicon,
				CacheCoherentUMA:  isAppleSilicon,
				UMAMethod:         umaMethod,
			},
		}
	}
	return nil
}

func parseSPDisplaysJSON(raw []byte, physicalRAM uint64) []GPUAdapter {
	var payload spDisplaysPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil
	}
	var adapters []GPUAdapter
	for _, item := range payload.SPDisplaysDataType {
		model := strings.TrimSpace(item.Model)
		if model == "" {
			model = strings.TrimSpace(item.Name)
		}
		if model == "" {
			continue
		}
		desc := model
		if cores := strings.TrimSpace(item.Cores); cores != "" {
			desc = fmt.Sprintf("%s (%s-core GPU)", model, cores)
		}

		vendorLow := strings.ToLower(strings.TrimSpace(item.Vendor))
		var vendorID uint32
		isApple := strings.Contains(vendorLow, "apple") || strings.HasPrefix(strings.ToLower(model), "apple ")
		switch {
		case isApple:
			vendorID = 0x106b
		case strings.Contains(vendorLow, "amd") || strings.Contains(vendorLow, "ati"):
			vendorID = 0x1002
		case strings.Contains(vendorLow, "intel"):
			vendorID = 0x8086
		case strings.Contains(vendorLow, "nvidia"):
			vendorID = 0x10de
		}

		var dedicatedBytes, sharedBytes uint64
		uma := false
		coherent := false
		umaMethod := "unknown"
		if isApple {
			uma = true
			coherent = true
			umaMethod = "apple-silicon"
			sharedBytes = physicalRAM
		} else {
			if item.VRAM != "" {
				dedicatedBytes = parseHumanMemBytes(item.VRAM)
			}
			if item.VRAMShared != "" {
				sharedBytes = parseHumanMemBytes(item.VRAMShared)
				if dedicatedBytes == 0 && sharedBytes > 0 {
					uma = true
					umaMethod = "heuristic"
				}
			}
		}

		adapters = append(adapters, GPUAdapter{
			Description:         desc,
			VendorID:            vendorID,
			DedicatedVideoBytes: dedicatedBytes,
			SharedSystemBytes:   sharedBytes,
			UMA:                 uma,
			CacheCoherentUMA:    coherent,
			UMAMethod:           umaMethod,
		})
	}
	return adapters
}

var humanMemRe = regexp.MustCompile(`(?i)(\d+(?:\.\d+)?)\s*(gb|gib|mb|mib)`)

func parseHumanMemBytes(s string) uint64 {
	m := humanMemRe.FindStringSubmatch(s)
	if len(m) < 3 {
		return 0
	}
	val, err := strconv.ParseFloat(m[1], 64)
	if err != nil || val <= 0 {
		return 0
	}
	switch strings.ToLower(m[2]) {
	case "gb", "gib":
		return uint64(val * 1024 * 1024 * 1024)
	case "mb", "mib":
		return uint64(val * 1024 * 1024)
	}
	return 0
}
