package diagnostics

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
)

func TestBuildReportRedactionAndFormatting(t *testing.T) {
	t.Setenv("USERNAME", "alice")
	t.Setenv("COMPUTERNAME", "DEMO-WORKSTATION-99")
	t.Setenv("USERPROFILE", `C:\Users\alice`)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/henjicc/ps/capabilities":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"bridgeAvailable": true,
				"protocolVersion": 1,
				"nodeVersion":     "0.4.2",
				"comfyuiVersion":  "0.3.27",
				"telemetry":       true,
				"secretPath":      `D:\PrivateModels\never_leak.safetensors`,
			})
		case "/henjicc/ps/telemetry":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"gpuName":           "AMD Radeon(TM) 8060S Graphics",
				"gpuUtil":           18,
				"gpuTemp":           52,
				"vramUsedBytes":     4 * gibBytes,
				"vramTotalBytes":    96 * gibBytes,
				"vramReservedBytes": 5 * gibBytes,
				"ramUsedBytes":      12 * gibBytes,
				"ramTotalBytes":     32 * gibBytes,
				"cpuUtil":           11,
				"queueRunning":      1,
				"queuePending":      0,
				"unifiedMemory":     true,
				"leakedToken":       "Bearer sk-neverleak1234567890",
			})
		case "/system_stats":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"system": map[string]any{
					"os":                 "nt",
					"python_version":     "3.12.9 (tags/v3.12.9:demo)",
					"pytorch_version":    "2.6.0+rocm6.3",
					"comfyui_version":    "0.3.27",
					"deploy_environment": "desktop",
					"ram_total":          32 * gibBytes,
					"ram_free":           20 * gibBytes,
					"argv": []string{
						`C:\Users\alice\ComfyUI\.venv\Scripts\python.exe`,
						`D:\PrivateLab\ComfyUI\main.py`,
						"--listen",
						"192.168.50.77",
						"--extra-model-paths-config",
						`\\FAKE-NAS\SecretShare\models.yaml`,
					},
				},
				"devices": []map[string]any{
					{
						"name":       "cuda:0 AMD Radeon(TM) 8060S Graphics",
						"type":       "cuda",
						"vram_total": 96 * gibBytes,
						"vram_free":  90 * gibBytes,
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	origProbe := probeHostFn
	probeHostFn = func(context.Context) HostProbe {
		return HostProbe{
			WindowsBuild:     "10.0.26100",
			PhysicalRAMBytes: 128 * 1024 * 1024 * 1024,
			OSRAMTotalBytes:  32 * 1024 * 1024 * 1024,
			OSRAMAvailBytes:  20 * 1024 * 1024 * 1024,
			HWReservedBytes:  96 * 1024 * 1024 * 1024,
			GPUs: []GPUAdapter{
				{
					Description:         "AMD Radeon(TM) 8060S Graphics",
					VendorID:            0x1002,
					DedicatedVideoBytes: 96 * 1024 * 1024 * 1024,
					SharedSystemBytes:   16 * 1024 * 1024 * 1024,
					LUIDPresent:         true,
					UMA:                 true,
					CacheCoherentUMA:    true,
					UMAMethod:           "d3d12",
				},
			},
			NVMLAvailable:   false,
			PDHGPUAvailable: true,
		}
	}
	t.Cleanup(func() { probeHostFn = origProbe })

	report := BuildReport(context.Background(), SnapshotInput{
		AppVersion: "9.8.7-test",
		Platform:   "windows-x86_64",
		PSInstances: []psdetect.PSInstance{
			{
				ID:               `C:\Program Files\Adobe\Adobe Photoshop 2026\Photoshop.exe`,
				Name:             "Adobe Photoshop 2026 (alice)",
				Version:          "27.3.0.123",
				Compatible:       true,
				ExePath:          `C:\Program Files\Adobe\Adobe Photoshop 2026\Photoshop.exe`,
				InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
				PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
				Kind:             "系统安装",
				Running:          true,
				NeedsAdmin:       true,
				InstalledVersion: "9.8.6",
			},
		},
		PsPreflight: psdetect.PreflightEnv{
			WebView2Available:   true,
			WebView2Version:     "134.0.3124.93",
			CcxConflictDetected: false,
			CcxPluginInfoPath:   `C:\Users\alice\AppData\Roaming\Adobe\UXP\PluginsInfo\v1\PS.json`,
		},
		ComfyInstance: &comfydetect.ComfyInstance{
			RootDir:          `D:\PrivateLab\ComfyUI`,
			Kind:             "Comfy Desktop",
			Version:          "0.3.27",
			CustomNodesDir:   `D:\PrivateLab\ComfyUI\custom_nodes`,
			ModelsDir:        `D:\PrivateLab\ComfyUI\models`,
			ExtraPathsFile:   `D:\PrivateLab\ComfyUI\extra_model_paths.yaml`,
			WorkflowStoreDir: `D:\PrivateLab\ComfyUI\user\default\henjicc\ps_workflows`,
			HenjiccDir:       `D:\PrivateLab\ComfyUI\custom_nodes\ComfyUI-Henjicc`,
			HenjiccInstalled: true,
			HenjiccVersion:   "0.4.2",
			HenjiccHasGit:    false,
			Endpoint:         srv.URL,
			EndpointSource:   "运行进程",
			Running:          true,
			BridgeAvailable:  true,
		},
		ComfyEndpoint:    srv.URL + "?token=supersecret_query_val",
		MountedDirsCount: 3,
		PluginUpdate: &updater.CheckResult{
			CurrentVersion: "9.8.7-test",
			LatestVersion:  "9.9.0",
			HasUpdate:      true,
			Channel:        "beta",
			SourceURL:      "https://henjihenji.com/t/henji-ai-ps/update.json?token=supersecret_query_val",
		},
		NodeUpdate: &updater.CheckResult{
			CurrentVersion: "0.4.2",
			LatestVersion:  "0.4.2",
			HasUpdate:      false,
			Channel:        "stable",
			SourceURL:      "http://192.168.50.77:9000/private/comfyui-update.json?api_key=sk-secret999999999999",
		},
		UpdateError: `GET https://henjihenji.com/update.json?token=supersecret_query_val on DEMO-WORKSTATION-99: dial tcp 192.168.50.77:443 -> 203.0.113.42:443 failed; open C:\Users\alice\AppData\cache.tmp & \\FAKE-NAS\SecretShare\pkg.exe; Authorization: Bearer sk-secret999999999999 HENJICC_PS_TOKEN=tok_hidden_123`,
	})

	requiredSnippets := []string{
		"# Henji AI Installer Diagnostics",
		"## 1. Installer & System",
		"- appVersion: 9.8.7-test",
		"- platformKey: windows-x86_64",
		"- windowsBuild: 10.0.26100",
		"- physicalRamGiB: 128.00",
		"- osRamTotalGiB: 32.00",
		"- hwReservedGiB: 96.00",
		"## 2. GPU & Unified Memory",
		"- nvmlAvailable: false",
		"- pdhGpuAvailable: true",
		`name="AMD Radeon(TM) 8060S Graphics"`,
		"vendorId=0x1002",
		"dedicatedGiB=96.00",
		"uma=true",
		"## 3. Photoshop",
		"version=134.0.3124.93",
		"version=27.3.0.123",
		"installedVersion=9.8.6",
		"## 4. ComfyUI",
		"- detected: true",
		"- endpointKind: loopback",
		"- mountedDirsCount: 3",
		"- capabilities: ok",
		"- telemetry: ok",
		`- systemStats: ok (os=nt, python_version="3.12.9 (tags/v3.12.9:demo)", pytorch_version="2.6.0+rocm6.3", comfyui_version="0.3.27", deploy_environment="desktop", ram_total=32.00GiB, ram_free=20.00GiB)`,
		`- systemStats.device[0]: name="cuda:0 AMD Radeon(TM) 8060S Graphics", vram_total=96.00GiB, vram_free=90.00GiB`,
		"## 5. Updater",
		"sourceHost=henjihenji.com",
		"sourceHost=<redacted-ip>",
	}
	for _, want := range requiredSnippets {
		if !strings.Contains(report, want) {
			t.Fatalf("report missing expected snippet %q\nfull report:\n%s", want, report)
		}
	}

	forbiddenSnippets := []string{
		`C:\`,
		`D:\`,
		`\\FAKE-NAS`,
		"SecretShare",
		"alice",
		"DEMO-WORKSTATION-99",
		"Photoshop.exe",
		"PS.json",
		"PrivateLab",
		"PrivateModels",
		"extra_model_paths.yaml",
		"192.168.50.77",
		"203.0.113.42",
		"127.0.0.1",
		"supersecret_query_val",
		"sk-secret",
		"sk-neverleak",
		"tok_hidden_123",
		"argv",
		"--extra-model-paths-config",
		"--listen",
		"never_leak.safetensors",
	}
	for _, bad := range forbiddenSnippets {
		if strings.Contains(report, bad) {
			t.Fatalf("SECURITY VIOLATION: report leaked forbidden token %q\nfull report:\n%s", bad, report)
		}
	}
}

func TestEndpointClassificationAndOfflineSkipsLiveProbe(t *testing.T) {
	cases := []struct {
		raw      string
		wantKind string
		wantPort int
	}{
		{"", "empty", 0},
		{"not-a-url", "empty", 0},
		{"file:///C:/secret", "empty", 0},
		{"http://127.0.0.1:8188", "loopback", 8188},
		{"http://localhost:8000/foo?token=abc", "loopback", 8000},
		{"http://[::1]:8188", "loopback", 8188},
		{"http://192.168.1.42:8188", "lan", 8188},
		{"http://10.0.0.5:8188", "lan", 8188},
		{"http://workstation.local:8188", "lan", 8188},
		{"https://comfy.example.com", "remote", 443},
	}
	for _, tc := range cases {
		gotKind, gotPort, _ := classifyEndpoint(tc.raw)
		if gotKind != tc.wantKind || gotPort != tc.wantPort {
			t.Fatalf("classifyEndpoint(%q) = (%q, %d), want (%q, %d)", tc.raw, gotKind, gotPort, tc.wantKind, tc.wantPort)
		}
	}

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	origProbe := probeHostFn
	probeHostFn = func(context.Context) HostProbe { return HostProbe{} }
	t.Cleanup(func() { probeHostFn = origProbe })

	report := BuildReport(context.Background(), SnapshotInput{
		AppVersion: "1.0.0",
		ComfyInstance: &comfydetect.ComfyInstance{
			Running:  false,
			Endpoint: "http://192.168.10.25:8188",
		},
		ComfyEndpoint: "http://192.168.10.25:8188",
	})
	if hits.Load() != 0 {
		t.Fatalf("expected 0 live HTTP probes when ComfyUI is offline, got %d", hits.Load())
	}
	if !strings.Contains(report, "- endpointKind: lan") || !strings.Contains(report, "- endpointPort: 8188") {
		t.Fatalf("expected sanitized lan endpoint metadata, got:\n%s", report)
	}
	if strings.Contains(report, "192.168.10.25") {
		t.Fatalf("report must never expose LAN IP:\n%s", report)
	}
}

func TestSanitizeTextRedactionRules(t *testing.T) {
	got := SanitizeText(`open "C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins\a.json" failed; UNC \\SERVER01\Share\file.bin; linux /home/alice/ComfyUI/main.py; url https://user:pw@henjihenji.com/p?k=secret#h; ip 10.1.2.3:8188 [fe80::1]:8188; Bearer abcdef123456; api_key=sk-1234567890abcdef`)
	for _, bad := range []string{
		`C:\`, "Adobe Photoshop", `\\SERVER01`, "Share", "/home/alice",
		"user:pw", "k=secret", "10.1.2.3", "fe80::1", "abcdef123456", "sk-1234567890abcdef",
	} {
		if strings.Contains(got, bad) {
			t.Fatalf("SanitizeText leaked %q in %q", bad, got)
		}
	}
	if !strings.Contains(got, "https://henjihenji.com/p") {
		t.Fatalf("expected clean domain URL without query/userinfo to remain readable: %q", got)
	}

	keep := "cuda:0 NVIDIA GeForce RTX 4090"
	if out := SanitizeText(keep); out != keep {
		t.Fatalf("SanitizeText unexpectedly altered benign hardware string: got %q, want %q", out, keep)
	}
}

func TestInferUMAFromMemoryAndHostProbeSmoke(t *testing.T) {
	const gib = uint64(1024 * 1024 * 1024)
	if !inferUMAFromMemory(96*gib, 16*gib, 128*gib, 32*gib, 96*gib) {
		t.Fatal("expected BIOS-carved unified memory (96GiB/128GiB) to classify as UMA")
	}
	if inferUMAFromMemory(24*gib, 32*gib, 64*gib, 63*gib, 1*gib) {
		t.Fatal("expected 24GiB discrete GPU on 64GiB host to classify as non-UMA")
	}
	if !inferUMAFromMemory(512*1024*1024, 16*gib, 32*gib, 31*gib, 512*1024*1024) {
		t.Fatal("expected low-dedicated high-shared iGPU to classify as UMA")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	p := probeHost(ctx)
	if runtime.GOOS == "windows" {
		if p.WindowsBuild == "" {
			t.Fatal("expected non-empty WindowsBuild on Windows host")
		}
		if p.OSRAMTotalBytes == 0 {
			t.Fatal("expected non-zero OSRAMTotalBytes on Windows host")
		}
	}
}
