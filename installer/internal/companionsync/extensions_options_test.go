package companionsync

import (
	"archive/zip"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestExtensionSettingSelectOptionsUnmarshalAndRegistryRoundTrip(t *testing.T) {
	manifestJSON := `{
		"schemaVersion": 1,
		"id": "demo.select-opts",
		"name": "Select Demo",
		"version": "1.0.0",
		"settings": [
			{
				"id": "quality",
				"label": "Quality",
				"type": "select",
				"default": "standard",
				"options": ["standard", "hd"]
			},
			{
				"id": "mode",
				"label": "Mode",
				"type": "select",
				"default": "fast",
				"options": [
					{ "value": "fast", "label": "Fast" },
					{ "value": "balanced", "label": "Balanced" },
					{ "value": "raw" }
				]
			}
		]
	}`

	var m ExtensionManifest
	if err := json.Unmarshal([]byte(manifestJSON), &m); err != nil {
		t.Fatalf("unmarshal manifest with both select option forms failed: %v", err)
	}
	if len(m.Settings) != 2 {
		t.Fatalf("expected 2 settings, got %d", len(m.Settings))
	}

	strOpts := m.Settings[0].Options
	if len(strOpts) != 2 ||
		strOpts[0].Value != "standard" || strOpts[0].DisplayLabel() != "standard" ||
		strOpts[1].Value != "hd" || strOpts[1].DisplayLabel() != "hd" {
		t.Fatalf("unexpected string options: %+v", strOpts)
	}

	objOpts := m.Settings[1].Options
	if len(objOpts) != 3 ||
		objOpts[0].Value != "fast" || objOpts[0].DisplayLabel() != "Fast" ||
		objOpts[1].Value != "balanced" || objOpts[1].DisplayLabel() != "Balanced" ||
		objOpts[2].Value != "raw" || objOpts[2].DisplayLabel() != "raw" {
		t.Fatalf("unexpected object options: %+v", objOpts)
	}

	// Verify archive install -> extensions.json persistence -> reload preserves both option forms.
	tmp := t.TempDir()
	archivePath := filepath.Join(tmp, "select-opts.hjps")
	f, err := os.Create(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, body := range map[string]string{
		"manifest.json": manifestJSON,
		"connector.js":  "export default {};",
	} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	store := NewStore(filepath.Join(tmp, "companion"), filepath.Join(tmp, "extensions"), nil)
	if _, err := store.InstallArchive(archivePath); err != nil {
		t.Fatalf("InstallArchive failed: %v", err)
	}
	exts := store.ListExtensions()
	if len(exts) != 1 || len(exts[0].Manifest.Settings) != 2 {
		t.Fatalf("unexpected reloaded extensions: %+v", exts)
	}
	reloadedObjOpts := exts[0].Manifest.Settings[1].Options
	if len(reloadedObjOpts) != 3 || reloadedObjOpts[0].Value != "fast" || reloadedObjOpts[0].DisplayLabel() != "Fast" {
		t.Fatalf("object options lost after registry round-trip: %+v", reloadedObjOpts)
	}
}

func TestExtensionModelControlsManifestAndRegistryRoundTrip(t *testing.T) {
	manifestJSON := `{
		"schemaVersion": 1,
		"id": "demo.model-ctrls",
		"name": "Model Controls Demo",
		"version": "1.0.0",
		"contributes": {
			"provider": { "id": "demo", "name": "Demo" },
			"models": [
				{
					"id": "img-v1",
					"name": "Img V1",
					"kind": "image",
					"controls": [
						{
							"id": "mode",
							"label": "模式",
							"type": "segments",
							"default": "fast",
							"options": ["fast", { "value": "pro", "label": "精细" }]
						},
						{
							"id": "detail",
							"type": "slider",
							"placement": "advanced",
							"min": 1,
							"max": 10,
							"step": 1,
							"default": 5,
							"visibleWhen": { "mode": "pro" }
						}
					]
				}
			]
		}
	}`

	tmp := t.TempDir()
	archivePath := filepath.Join(tmp, "model-ctrls.hjps")
	f, err := os.Create(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, body := range map[string]string{
		"manifest.json": manifestJSON,
		"connector.js":  "export default {};",
	} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	store := NewStore(filepath.Join(tmp, "companion"), filepath.Join(tmp, "extensions"), nil)
	if _, err := store.InstallArchive(archivePath); err != nil {
		t.Fatalf("InstallArchive failed: %v", err)
	}
	exts := store.ListExtensions()
	if len(exts) != 1 || len(exts[0].Manifest.Contributes.Models) != 1 {
		t.Fatalf("unexpected reloaded extensions: %+v", exts)
	}
	wantCtrls := []map[string]any{
		{
			"id":      "mode",
			"label":   "模式",
			"type":    "segments",
			"default": "fast",
			"options": []any{"fast", map[string]any{"value": "pro", "label": "精细"}},
		},
		{
			"id":          "detail",
			"type":        "slider",
			"placement":   "advanced",
			"min":         float64(1),
			"max":         float64(10),
			"step":        float64(1),
			"default":     float64(5),
			"visibleWhen": map[string]any{"mode": "pro"},
		},
	}
	ctrls := exts[0].Manifest.Contributes.Models[0].Controls
	if !reflect.DeepEqual(ctrls, wantCtrls) {
		t.Fatalf("model controls changed after registry round-trip:\ngot:  %#v\nwant: %#v", ctrls, wantCtrls)
	}

	// Oversized controls in manifest JSON are dropped as a whole rather than leaving a partial set.
	overManifest := `{"id":"big","name":"Big","controls":[{"id":"a","type":"toggle"},{"id":"b","type":"textfield","default":"` + strings.Repeat("z", 129<<10) + `"}]}`
	var overModel ExtensionModelContrib
	if err := json.Unmarshal([]byte(overManifest), &overModel); err != nil {
		t.Fatalf("unmarshal oversized controls must not fail: %v", err)
	}
	if overModel.Controls != nil {
		t.Fatalf("expected oversized controls dropped entirely, got %d items", len(overModel.Controls))
	}
}
