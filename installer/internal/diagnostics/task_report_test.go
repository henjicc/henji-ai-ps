package diagnostics

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBuildTaskReportRedactionAndFields(t *testing.T) {
	t.Setenv("USERNAME", "alice")
	t.Setenv("COMPUTERNAME", "DEMO-PC-99")
	t.Setenv("USERPROFILE", `C:\Users\alice`)

	origProbe := probeHostFn
	probeHostFn = func(context.Context) HostProbe {
		return HostProbe{
			WindowsBuild:     "10.0.26100",
			PhysicalRAMBytes: 64 * 1024 * 1024 * 1024,
			OSRAMTotalBytes:  64 * 1024 * 1024 * 1024,
			OSRAMAvailBytes:  42 * 1024 * 1024 * 1024,
			GPUs: []GPUAdapter{
				{
					Description:         "NVIDIA GeForce RTX 4090",
					VendorID:            0x10de,
					DedicatedVideoBytes: 24 * 1024 * 1024 * 1024,
					SharedSystemBytes:   32 * 1024 * 1024 * 1024,
					LUIDPresent:         true,
					UMAMethod:           "d3d12",
				},
			},
			NVMLAvailable: true,
		}
	}
	t.Cleanup(func() { probeHostFn = origProbe })

	now := time.Date(2027, 1, 2, 13, 45, 0, 0, time.Local)
	created := now.Add(-12 * time.Second).UnixMilli()
	completed := now.Add(-2 * time.Second).UnixMilli()
	durCapture := int64(350)

	tmpDir := t.TempDir()
	logPath := filepath.Join(tmpDir, "companion.log")
	logContent := strings.Join([]string{
		now.Add(-20 * time.Minute).Format("2006-01-02T15:04:05.000") + " [INFO] [rpc] old unrelated log",
		now.Add(-11 * time.Second).Format("2006-01-02T15:04:05.000") + ` [INFO] [js] [TASK] taskId=7_1700000000_ab12cd stage=submit`,
		now.Add(-5 * time.Second).Format("2006-01-02T15:04:05.000") + ` [ERROR] [proxy] provider error Authorization: Bearer sk-verysecretkey1234567890 path=C:\Users\alice\work\client_secret.psd url=https://cdn.example.com/res.png?X-Amz-Signature=sig999999&Expires=999999 prompt="SuperSecretPromptPhrase"`,
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(logContent), 0o600); err != nil {
		t.Fatalf("write temp log: %v", err)
	}

	editTrue := true
	report := BuildTaskReport(context.Background(), TaskReportInput{
		Now:        now,
		AppVersion: "0.4.1",
		Platform:   "windows-x86_64",
		Bridge: TaskBridgeInfo{
			Connected:     true,
			PSVersion:     "27.3.0",
			BridgeVersion: "0.4.1",
			Theme:         "dark",
		},
		TaskID:             "7_1700000000_ab12cd",
		TabType:            "create",
		AttachCanvas:       &editTrue,
		ModelID:            "comfyui:flux-inpaint",
		ModelName:          "Flux Inpaint",
		ProviderID:         "comfyui",
		ProviderName:       "ComfyUI",
		Status:             "failed",
		CurrentStage:       "fail",
		CreatedAtMs:        created,
		CompletedAtMs:      &completed,
		TargetCount:        1,
		ResultCount:        0,
		PromptChars:        23,
		DocumentWidth:      2048,
		DocumentHeight:     1536,
		InputWidth:         1024,
		InputHeight:        1024,
		RefImageCount:      1,
		ProviderTaskID:     "prompt-uuid-1234",
		ComfyPromptID:      "prompt-uuid-1234",
		ComfyWorkflowID:    "flux-inpaint",
		ComfyErrorNodeID:   "27",
		ComfyErrorNodeName: "Main KSampler",
		ComfyErrorNodeType: "KSampler",
		HTTPStatus:         500,
		ErrorCode:          "execution_error",
		ErrorMessage:       `ComfyUI failed on C:\Users\alice\ComfyUI\models\x.safetensors with key=sk-anothersecret1234567890 for client_secret.psd`,
		ErrorDetail:        `body: {"error":"SuperSecretPromptPhrase","signed":"https://s3.example.com/o.png?X-Amz-Signature=deadbeef&Expires=123","img":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk"}`,
		ErrorStack:         "Error: boom\n    at run (/Users/alice/app/main.js:10:2)",
		SafeParams: map[string]any{
			"steps":        20,
			"resolution":   "2K",
			"prompt":       "SuperSecretPromptPhrase",
			"apiKey":       "sk-shouldneverappear123456",
			"documentName": "client_secret.psd",
		},
		HasTrace:    true,
		TotalEvents: 2,
		Events: []TaskTraceEvent{
			{Ts: created, Stage: "created", Detail: "create"},
			{Ts: created + 350, Stage: "capture", Detail: "prepared", DurationMs: &durCapture},
		},
		RedactLiterals:   []string{"SuperSecretPromptPhrase", "client_secret.psd"},
		CompanionLogPath: logPath,
	})

	// Must contain essential diagnostic fields
	for _, want := range []string{
		"appVersion: 0.4.1",
		"photoshopConnected: true",
		"bridgeVersion: 0.4.1",
		"NVIDIA GeForce RTX 4090",
		"taskId: 7_1700000000_ab12cd",
		"promptChars: 23",
		"prompt_id: prompt-uuid-1234",
		"errorNodeName: Main KSampler",
		"errorNodeType: KSampler",
		"httpStatus: 500",
		"resolution=2K",
		"steps=20",
		"[ERROR] [proxy] provider error",
	} {
		if !strings.Contains(report, want) {
			t.Errorf("report missing expected %q\n%s", want, report)
		}
	}

	// Own [TASK] lines must NOT be duplicated in Companion Log Excerpt when Stage Timeline is present.
	if strings.Contains(report, "stage=submit") {
		t.Errorf("expected own [TASK] log line to be omitted when timeline is present:\n%s", report)
	}

	// Must NEVER leak any secret, prompt, document name, username, path, signed URL, or data URL
	for _, forbidden := range []string{
		"sk-verysecretkey1234567890",
		"sk-anothersecret1234567890",
		"sk-shouldneverappear123456",
		"SuperSecretPromptPhrase",
		"client_secret.psd",
		"alice",
		`C:\Users\`,
		"/Users/",
		"sig999999",
		"deadbeef",
		"iVBORw0KGgo",
		"old unrelated log",
	} {
		if strings.Contains(report, forbidden) {
			t.Errorf("report leaked forbidden string %q\n%s", forbidden, report)
		}
	}
}

func TestBuildTaskReportLegacyNoTraceAndFilename(t *testing.T) {
	origProbe := probeHostFn
	probeHostFn = func(context.Context) HostProbe { return HostProbe{} }
	t.Cleanup(func() { probeHostFn = origProbe })

	now := time.Date(2027, 1, 2, 13, 45, 9, 0, time.UTC)
	report := BuildTaskReport(context.Background(), TaskReportInput{
		Now:      now,
		TaskID:   "3_1700000000_k9m2p4",
		TabType:  "upscale",
		ModelID:  "fal-seedvr-upscale",
		Status:   "completed",
		HasTrace: false,
	})

	if !strings.Contains(report, "无过程记录") {
		t.Fatalf("expected legacy no-trace notice in report:\n%s", report)
	}

	name := BuildTaskExportFilename("3_1700000000_k9m2p4", now)
	if name != "henji-task-diag-k9m2p4-20270102-134509.txt" {
		t.Fatalf("unexpected export filename: %q", name)
	}
	for _, r := range name {
		if r > 127 {
			t.Fatalf("export filename contains non-ASCII char: %q", name)
		}
	}
}

func TestBuildTaskReportLiveComfyProbeAndPlacementFailure(t *testing.T) {
	t.Setenv("USERNAME", "alice")
	t.Setenv("USERPROFILE", `C:\Users\alice`)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/henjicc/ps/capabilities":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"bridgeAvailable": true,
				"protocolVersion": 1,
				"nodeVersion":     "0.4.5",
				"comfyuiVersion":  "0.3.30",
				"telemetry":       true,
			})
		case "/henjicc/ps/telemetry":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"gpuName":        "NVIDIA GeForce RTX 4090",
				"gpuUtil":        15,
				"vramUsedBytes":  6 * gibBytes,
				"vramTotalBytes": 24 * gibBytes,
				"queueRunning":   0,
				"queuePending":   0,
			})
		case "/system_stats":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"system": map[string]any{
					"os":              "nt",
					"python_version":  "3.12.9",
					"pytorch_version": "2.6.0+cu124",
					"comfyui_version": "0.3.30",
					"ram_total":       64 * gibBytes,
					"ram_free":        32 * gibBytes,
					"argv":            []string{`C:\Users\alice\ComfyUI\main.py`, "--port", "2233"},
				},
				"devices": []map[string]any{
					{
						"name":       "cuda:0 NVIDIA GeForce RTX 4090",
						"vram_total": 24 * gibBytes,
						"vram_free":  18 * gibBytes,
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	origProbe := probeHostFn
	probeHostFn = func(context.Context) HostProbe { return HostProbe{WindowsBuild: "10.0.19045"} }
	t.Cleanup(func() { probeHostFn = origProbe })

	now := time.Date(2027, 1, 2, 13, 58, 27, 0, time.Local)
	created := now.Add(-14 * time.Second).UnixMilli()
	completed := now.Add(-1 * time.Second).UnixMilli()
	durPlace := int64(8)

	tmpDir := t.TempDir()
	logPath := filepath.Join(tmpDir, "companion.log")
	logContent := strings.Join([]string{
		now.Add(-13 * time.Second).Format("2006-01-02T15:04:05.000") + ` [INFO] [js] [TASK] taskId=-1_1798869478157_wn0xn7 stage=created detail=create`,
		now.Add(-12 * time.Second).Format("2006-01-02T15:04:05.000") + ` [INFO] [rpc] create.run ok in 32ms`,
		now.Add(-2 * time.Second).Format("2006-01-02T15:04:05.000") + ` [WARN] [psbridge] not connected`,
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(logContent), 0o600); err != nil {
		t.Fatalf("write temp log: %v", err)
	}

	report := BuildTaskReport(context.Background(), TaskReportInput{
		Now:        now,
		AppVersion: "0.4.0",
		SystemSnapshot: SnapshotInput{
			ComfyEndpoint: srv.URL,
		},
		Bridge: TaskBridgeInfo{Connected: false},
		TaskID: "-1_1798869478157_wn0xn7",
		TabType: "create",
		ModelID: "comfyui:henji_z_image_turbo",
		Status: "completed",
		CreatedAtMs: created,
		CompletedAtMs: &completed,
		ComfyWorkflowID: "henji_z_image_turbo",
		ComfyPromptID: "2468ee8e-d56d-4d88-82bc-a1b5982fb36c",
		LastPlacementStatus: "failed",
		LastPlacementAction: "auto",
		LastPlacementError: `未连接 Photoshop (C:\Users\alice\work\doc.psd key=sk-secret999999999999)`,
		LastPlacementStack: "Error: 未连接 Photoshop\n    at placeImage (/Users/alice/app/place.js:12:4)",
		HasTrace: true,
		TotalEvents: 3,
		Events: []TaskTraceEvent{
			{Ts: created, Stage: "created", Detail: "create"},
			{Ts: completed - 10, Stage: "place", Detail: "auto:start"},
			{Ts: completed - 2, Stage: "place", Detail: "auto:failed", DurationMs: &durPlace, Meta: map[string]any{"reason": "未连接 Photoshop"}},
		},
		CompanionLogPath: logPath,
	})

	// 1. Placement failure visible in summary + Error Details while task status stays completed
	for _, want := range []string{
		"- status: completed",
		"- lastPlacement: failed (action=auto, reason=未连接 Photoshop",
		"- placementStatus: failed",
		"- placementAction: auto",
		"- placementError:",
		"- placementStack:",
		"place (auto:start)",
		"place (auto:failed)",
		// 2. ComfyUI live probe facts present
		"- endpointKind: loopback",
		"- reachable: true",
		"- comfyuiVersion: 0.3.30",
		"- henjiccNodeVersion: 0.4.5",
		"- bridgeAvailable: true",
		`vramUsedGiB=6.00`,
		`vramTotalGiB=24.00`,
		`- device[0]: name="cuda:0 NVIDIA GeForce RTX 4090", vram_total=24.00GiB, vram_free=18.00GiB`,
		// 3. Non-[TASK] companion log lines kept
		"[rpc] create.run ok in 32ms",
		"[psbridge] not connected",
	} {
		if !strings.Contains(report, want) {
			t.Errorf("report missing expected %q\n%s", want, report)
		}
	}

	// Unprobed installation fields, leaked secrets/paths, and duplicated [TASK] lines must NOT appear
	for _, forbidden := range []string{
		"- detected:",
		"- henjiccInstalled:",
		"- mountedDirsCount:",
		"- liveTelemetry: skipped",
		"127.0.0.1",
		"argv",
		"alice",
		"sk-secret999999999999",
		"[TASK] taskId=-1_1798869478157_wn0xn7",
	} {
		if strings.Contains(report, forbidden) {
			t.Errorf("report must not contain %q\n%s", forbidden, report)
		}
	}
}

func TestBuildTaskReportKeepsTaskLogsWhenTimelineMissing(t *testing.T) {
	origProbe := probeHostFn
	probeHostFn = func(context.Context) HostProbe { return HostProbe{} }
	t.Cleanup(func() { probeHostFn = origProbe })

	now := time.Date(2027, 1, 2, 13, 58, 27, 0, time.Local)
	created := now.Add(-10 * time.Second).UnixMilli()

	tmpDir := t.TempDir()
	logPath := filepath.Join(tmpDir, "companion.log")
	logContent := strings.Join([]string{
		now.Add(-9 * time.Second).Format("2006-01-02T15:04:05.000") + ` [INFO] [js] [TASK] taskId=5_1700000000_notrc1 stage=submit detail=comfy_accepted`,
		now.Add(-5 * time.Second).Format("2006-01-02T15:04:05.000") + ` [INFO] [js] [TASK] taskId=5_1700000000_notrc1 stage=place detail=auto:failed`,
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(logContent), 0o600); err != nil {
		t.Fatalf("write temp log: %v", err)
	}

	// Case A: JSHostUnresponsive with no trace
	reportNoTrace := BuildTaskReport(context.Background(), TaskReportInput{
		Now:                now,
		JSHostUnresponsive: true,
		TaskID:             "5_1700000000_notrc1",
		TabType:            "create",
		ModelID:            "comfyui:flux",
		Status:             "running",
		CreatedAtMs:        created,
		HasTrace:           false,
		CompanionLogPath:   logPath,
	})
	if !strings.Contains(reportNoTrace, "stage=submit detail=comfy_accepted") ||
		!strings.Contains(reportNoTrace, "stage=place detail=auto:failed") {
		t.Fatalf("expected [TASK] lines to be preserved when timeline is missing:\n%s", reportNoTrace)
	}
	if !strings.Contains(reportNoTrace, "- reachable: false (no endpoint configured)") {
		t.Fatalf("expected explicit unconfigured ComfyUI status:\n%s", reportNoTrace)
	}
	if strings.Contains(reportNoTrace, "- detected:") || strings.Contains(reportNoTrace, "- henjiccInstalled:") {
		t.Fatalf("unprobed ComfyUI installation fields must not appear:\n%s", reportNoTrace)
	}

	// Case B: Only Go-side thumbnail event (no JS trace) still retains [TASK] lines
	reportThumbOnly := BuildTaskReport(context.Background(), TaskReportInput{
		Now:         now,
		TaskID:      "5_1700000000_notrc1",
		TabType:     "create",
		ModelID:     "fal-flux",
		Status:      "completed",
		CreatedAtMs: created,
		HasTrace:    true,
		Events: []TaskTraceEvent{
			{Ts: created + 5000, Stage: "thumbnail", Detail: "ok"},
		},
		CompanionLogPath: logPath,
	})
	if !strings.Contains(reportThumbOnly, "stage=submit detail=comfy_accepted") {
		t.Fatalf("expected [TASK] lines to be preserved when only thumbnail event exists:\n%s", reportThumbOnly)
	}
}

func TestBuildTaskReportPreservesPSBridgeFailureAfterCompletionAndUnderLogPressure(t *testing.T) {
	origProbe := probeHostFn
	probeHostFn = func(context.Context) HostProbe { return HostProbe{} }
	t.Cleanup(func() { probeHostFn = origProbe })

	now := time.Date(2027, 1, 2, 14, 10, 0, 0, time.Local)
	created := now.Add(-90 * time.Second).UnixMilli()
	completed := now.Add(-60 * time.Second).UnixMilli()
	placedAt := now.Add(-10 * time.Second).UnixMilli()

	tmpDir := t.TempDir()
	logPath := filepath.Join(tmpDir, "companion.log")
	var lines []string
	// Emit 120 matching [rpc] lines to exceed maxLogExcerptLines (80).
	for i := 0; i < 120; i++ {
		ts := time.UnixMilli(created + int64(i*400)).Format("2006-01-02T15:04:05.000")
		lines = append(lines, ts+` [INFO] [rpc] poll taskId=7_1700000000_psfail1 seq=`+string(rune('a'+(i%26))))
	}
	// Placement fails 50s after task completion (outside completedAt+15s, inside LastPlacementAtMs).
	psWarnLine := time.UnixMilli(placedAt).Format("2006-01-02T15:04:05.000") +
		` [WARN] [psbridge] call=domOp op=putLayerMaskFromFile step=reveal_mask line=2063 documentId=7 layerId=42 commandName="Apply Crop & Stitch Reveal Mask" psVersion=26.3.0 err=发生了常规 Photoshop 错误`
	lines = append(lines, psWarnLine)

	if err := os.WriteFile(logPath, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("write temp log: %v", err)
	}

	report := BuildTaskReport(context.Background(), TaskReportInput{
		Now:                 now,
		TaskID:              "7_1700000000_psfail1",
		TabType:             "create",
		ModelID:             "comfyui:flux-inpaint",
		Status:              "completed",
		CreatedAtMs:         created,
		CompletedAtMs:       &completed,
		LastPlacementStatus: "failed",
		LastPlacementAction: "manual",
		LastPlacementAtMs:   &placedAt,
		LastPlacementError:  "置入失败: 发生了常规 Photoshop 错误",
		HasTrace:            true,
		Events: []TaskTraceEvent{
			{Ts: created, Stage: "created", Detail: "create"},
			{Ts: placedAt, Stage: "place", Detail: "manual:failed"},
		},
		CompanionLogPath: logPath,
	})

	for _, want := range []string{
		"call=domOp op=putLayerMaskFromFile step=reveal_mask line=2063",
		"documentId=7 layerId=42",
		`commandName="Apply Crop & Stitch Reveal Mask"`,
		"psVersion=26.3.0",
	} {
		if !strings.Contains(report, want) {
			t.Errorf("expected preserved [psbridge] warning containing %q in report:\n%s", want, report)
		}
	}
}
