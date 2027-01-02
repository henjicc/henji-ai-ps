package psbridge

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
)

func TestHostScriptErrorMetadataAndSafeLogging(t *testing.T) {
	logDir := t.TempDir()
	logger, err := applog.Init(logDir)
	if err != nil {
		t.Fatalf("applog.Init: %v", err)
	}
	t.Cleanup(func() { _ = logger.Close() })

	dir := serve(t, protocolVersion, minBridgeVersion, func(s string) (byte, string) {
		if strings.Contains(s, `"putLayerMaskFromFile"`) {
			resp := map[string]any{
				"error":     `发生了常规 Photoshop 错误 (file C:\Users\demo\temp\mask.png layer SecretPromptLayer)`,
				"line":      2063,
				"step":      "reveal_mask",
				"psVersion": "26.3.0",
			}
			raw, _ := json.Marshal(resp)
			return frameResult, string(raw)
		}
		if strings.Contains(s, `"batchPlay"`) {
			if strings.Contains(s, `"userMaskFeather"`) {
				resp := map[string]any{
					"ok": map[string]any{
						"results": []map[string]any{
							{"_obj": "error", "message": "feather failed", "result": -25920},
						},
						"failedSteps": []map[string]any{
							{
								"index":   1,
								"total":   1,
								"obj":     "set",
								"step":    "step_1/1:set",
								"line":    765,
								"message": "feather failed",
							},
						},
						"psVersion": "26.3.0",
					},
				}
				raw, _ := json.Marshal(resp)
				return frameResult, string(raw)
			}
			// Best-effort probes: get + deselect set(selection -> none)
			resp := map[string]any{
				"ok": map[string]any{
					"results": []map[string]any{
						{"_obj": "error", "message": "no artboard", "result": -1},
						{"_obj": "error", "message": "no selection", "result": -1},
					},
					"failedSteps": []map[string]any{
						{"index": 1, "total": 2, "obj": "get", "step": "step_1/2:get", "line": 751, "message": "no artboard"},
						{"index": 2, "total": 2, "obj": "set", "step": "step_2/2:set", "line": 765, "message": "no selection"},
					},
					"psVersion": "26.3.0",
				},
			}
			raw, _ := json.Marshal(resp)
			return frameResult, string(raw)
		}
		if strings.Contains(s, `"exportSingleLayerFast"`) {
			return frameResult, `{"error":"unsupported layer","line":1200,"psVersion":"26.3.0"}`
		}
		return frameResult, `{"ok":true}`
	})

	client, err := Discover(dir)
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	t.Cleanup(func() { client.Close() })
	host := &Host{Client: client}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. domOp putLayerMaskFromFile failure populates ScriptError fields while keeping Error() unchanged.
	wantMsg := `发生了常规 Photoshop 错误 (file C:\Users\demo\temp\mask.png layer SecretPromptLayer)`
	_, err = host.RawCall(ctx, "domOp", map[string]any{
		"op":          "putLayerMaskFromFile",
		"documentId":  7,
		"layerId":     42,
		"maskPath":    `C:\Users\demo\temp\mask.png`,
		"layerName":   "SecretPromptLayer",
		"commandName": "Apply Crop & Stitch Reveal Mask",
	})
	var se *ScriptError
	if !errors.As(err, &se) {
		t.Fatalf("expected *ScriptError, got %T (%v)", err, err)
	}
	if se.Error() != wantMsg {
		t.Errorf("Error() = %q, want %q", se.Error(), wantMsg)
	}
	if se.Call != "domOp" || se.Op != "putLayerMaskFromFile" || se.Step != "reveal_mask" || se.Line != 2063 {
		t.Errorf("unexpected ScriptError fields: %+v", se)
	}

	// 2. Non-best-effort batchPlay error object logs [WARN] [psbridge] without changing return value.
	var bpOut map[string]any
	err = host.Call(ctx, "batchPlay", map[string]any{
		"descriptors": []any{
			map[string]any{
				"_obj":    "set",
				"_target": []any{map[string]any{"_ref": "layer", "_id": 42}},
				"to":      map[string]any{"_obj": "layer", "userMaskFeather": map[string]any{"_unit": "pixelsUnit", "_value": 15}},
			},
		},
		"withState": false,
	}, &bpOut)
	if err != nil {
		t.Fatalf("non-throwing batchPlay should succeed at transport level, got %v", err)
	}

	// 3. Best-effort batchPlay probes (get + deselect) must NOT emit [WARN] [psbridge] logs.
	err = host.Call(ctx, "batchPlay", map[string]any{
		"descriptors": []any{
			map[string]any{"_obj": "get", "_target": []any{map[string]any{"_property": "artboard"}}},
			map[string]any{
				"_obj":    "set",
				"_target": []any{map[string]any{"_ref": "channel", "_property": "selection"}},
				"to":      map[string]any{"_enum": "ordinal", "_value": "none"},
			},
		},
		"withState": false,
	}, &bpOut)
	if err != nil {
		t.Fatalf("best-effort batchPlay failed: %v", err)
	}

	// 4. requestQuiet (used by best-effort fast probes) must NOT emit [WARN] [psbridge].
	_, qerr := host.requestQuiet(ctx, "exportSingleLayerFast", map[string]any{"documentId": 7, "layerId": 42}, new(any))
	if qerr == nil {
		t.Fatalf("expected error from exportSingleLayerFast")
	}

	rawLog, err := os.ReadFile(logger.Path())
	if err != nil {
		t.Fatalf("read log: %v", err)
	}
	logText := string(rawLog)

	for _, want := range []string{
		"[WARN] [psbridge]",
		"call=domOp",
		"op=putLayerMaskFromFile",
		"step=reveal_mask",
		"line=2063",
		"documentId=7",
		"layerId=42",
		`commandName="Apply Crop & Stitch Reveal Mask"`,
		"psVersion=26.3.0",
		"call=batchPlay",
		"step=step_1/1:set",
		"line=765",
		"err=feather failed",
	} {
		if !strings.Contains(logText, want) {
			t.Errorf("log missing %q:\n%s", want, logText)
		}
	}

	for _, forbidden := range []string{
		`C:\Users\demo\temp\mask.png`,
		"SecretPromptLayer",
		"no artboard",
		"no selection",
		"unsupported layer",
	} {
		if strings.Contains(logText, forbidden) {
			t.Errorf("log must not contain %q:\n%s", forbidden, logText)
		}
	}
}
