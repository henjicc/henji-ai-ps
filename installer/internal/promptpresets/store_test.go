package promptpresets

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStoreCRUDOrderingAndAutoName(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	st := NewStore(path)

	// Missing file loads empty without creating disk artifact.
	res, err := st.Load()
	if err != nil {
		t.Fatalf("Load missing: %v", err)
	}
	if len(res.Presets) != 0 || res.BackupPath != "" {
		t.Fatalf("expected empty load result, got %+v", res)
	}

	// Empty content rejected.
	if _, _, _, err := st.Create("名称", "   \n\t ", false); !errors.Is(err, ErrEmptyContent) {
		t.Fatalf("expected ErrEmptyContent, got %v", err)
	}

	// Auto-derived name uses up to 12 runes (CJK + emoji safe).
	p1, list, _, err := st.Create("", "赛博朋克霓虹夜景摄影🎨超精细质感光线", false)
	if err != nil {
		t.Fatalf("Create p1: %v", err)
	}
	if want := "赛博朋克霓虹夜景摄影🎨超"; p1.Name != want {
		t.Fatalf("auto name = %q, want %q", p1.Name, want)
	}
	if len(list) != 1 {
		t.Fatalf("len(list) = %d, want 1", len(list))
	}

	p2, list, _, err := st.Create("人像布光", "影棚伦勃朗光，保留 @图1 人物面部特征", false)
	if err != nil {
		t.Fatalf("Create p2: %v", err)
	}
	// Most recently created comes first among unpinned.
	if list[0].ID != p2.ID || list[1].ID != p1.ID {
		t.Fatalf("expected newest first, got %+v", list)
	}

	// Pin p1 -> p1 moves ahead of p2.
	p1Pinned, list, _, err := st.TogglePin(p1.ID)
	if err != nil {
		t.Fatalf("TogglePin p1: %v", err)
	}
	if !p1Pinned.Pinned || list[0].ID != p1.ID {
		t.Fatalf("expected pinned p1 first, got %+v", list)
	}

	// Update p2 content and empty name -> auto-derives new name and refreshes UpdatedAt.
	p2Updated, list, _, err := st.Update(p2.ID, "", "极简产品白底精修，柔光阴影")
	if err != nil {
		t.Fatalf("Update p2: %v", err)
	}
	if p2Updated.Name != "极简产品白底精修，柔光阴" {
		t.Fatalf("updated auto name = %q", p2Updated.Name)
	}
	if list[0].ID != p1.ID || list[1].ID != p2.ID {
		t.Fatalf("pinned p1 should stay first, got %+v", list)
	}

	// Delete p1 -> only p2 remains, persisted across reload.
	list, _, err = st.Delete(p1.ID)
	if err != nil {
		t.Fatalf("Delete p1: %v", err)
	}
	if len(list) != 1 || list[0].ID != p2.ID {
		t.Fatalf("after delete got %+v", list)
	}

	reloaded, err := st.Load()
	if err != nil {
		t.Fatalf("Reload: %v", err)
	}
	if len(reloaded.Presets) != 1 || reloaded.Presets[0].Content != "极简产品白底精修，柔光阴影" {
		t.Fatalf("reloaded mismatch: %+v", reloaded.Presets)
	}
}

func TestStoreImportMergeDedupeAndSameNameDifferentContent(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	st := NewStore(path)

	if _, _, _, err := st.Create("电影感", "胶片颗粒，暖色调", true); err != nil {
		t.Fatalf("seed 1: %v", err)
	}
	if _, _, _, err := st.Create("水彩插画", "淡彩手绘风景", false); err != nil {
		t.Fatalf("seed 2: %v", err)
	}

	payload := ExportFile{
		Format:  FormatID,
		Version: SchemaVersion,
		Presets: []ExportItem{
			{Name: "电影感", Content: "胶片颗粒，暖色调", Pinned: false},          // exact duplicate -> skipped
			{Name: "电影感", Content: "冷色调科幻电影帧，@图1 主体不变", Pinned: true}, // same name, different content -> added
			{Name: "新增样式", Content: "国风工笔画质感", Pinned: false},            // new -> added
			{Name: "新增样式", Content: "国风工笔画质感", Pinned: false},            // duplicate inside import -> skipped
		},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal import: %v", err)
	}

	imp, err := st.ImportBytes(raw)
	if err != nil {
		t.Fatalf("ImportBytes: %v", err)
	}
	if imp.Added != 2 || imp.Skipped != 2 {
		t.Fatalf("got Added=%d Skipped=%d, want Added=2 Skipped=2", imp.Added, imp.Skipped)
	}
	if len(imp.Presets) != 4 {
		t.Fatalf("total presets = %d, want 4", len(imp.Presets))
	}

	sameNameCount := 0
	for _, p := range imp.Presets {
		if p.Name == "电影感" {
			sameNameCount++
		}
	}
	if sameNameCount != 2 {
		t.Fatalf("expected both same-name presets to be kept, got %d", sameNameCount)
	}
}

func TestStoreCorruptedFileBackedUpBeforeContinuing(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, FileName)
	corruptBytes := []byte("{broken json preset data!!!")
	if err := os.WriteFile(path, corruptBytes, 0o600); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}

	st := NewStore(path)
	loadRes, err := st.Load()
	if err != nil {
		t.Fatalf("Load on corrupt file should recover after backup, got err: %v", err)
	}
	if len(loadRes.Presets) != 0 {
		t.Fatalf("expected empty presets after recovery, got %+v", loadRes.Presets)
	}
	if loadRes.BackupPath == "" {
		t.Fatal("expected BackupPath to be populated when file was corrupted")
	}
	gotBackup, err := os.ReadFile(loadRes.BackupPath)
	if err != nil {
		t.Fatalf("read backup file: %v", err)
	}
	if !bytes.Equal(gotBackup, corruptBytes) {
		t.Fatalf("backup bytes mismatch: got %q, want %q", string(gotBackup), string(corruptBytes))
	}

	// Subsequent save succeeds cleanly and leaves backup intact.
	if _, _, _, err := st.Create("恢复后新建", "新提示词", false); err != nil {
		t.Fatalf("Create after recovery: %v", err)
	}
	if gotAfter, err := os.ReadFile(loadRes.BackupPath); err != nil || !bytes.Equal(gotAfter, corruptBytes) {
		t.Fatalf("backup must remain untouched after new save: err=%v", err)
	}
}

func TestStoreImportInvalidLeavesExistingDataUntouched(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, FileName)
	st := NewStore(path)

	orig, _, _, err := st.Create("原始预设", "保持原样不被破坏", true)
	if err != nil {
		t.Fatalf("seed: %v", err)
	}

	cases := []struct {
		name    string
		raw     []byte
		wantErr error
	}{
		{
			name:    "invalid json",
			raw:     []byte("not json"),
			wantErr: ErrInvalidFormat,
		},
		{
			name:    "wrong format id",
			raw:     []byte(`{"format":"other-app","version":1,"presets":[{"name":"a","content":"b","pinned":false}]}`),
			wantErr: ErrInvalidFormat,
		},
		{
			name:    "version too high",
			raw:     []byte(`{"format":"henji-ai-ps-prompt-presets","version":99,"presets":[]}`),
			wantErr: ErrUnsupportedVersion,
		},
		{
			name:    "empty item content",
			raw:     []byte(`{"format":"henji-ai-ps-prompt-presets","version":1,"presets":[{"name":"ok","content":"valid","pinned":false},{"name":"bad","content":"   ","pinned":false}]}`),
			wantErr: ErrInvalidFormat,
		},
		{
			name:    "content exceeds rune limit",
			raw:     []byte(`{"format":"henji-ai-ps-prompt-presets","version":1,"presets":[{"name":"long","content":"` + strings.Repeat("字", MaxContentRunes+1) + `","pinned":false}]}`),
			wantErr: ErrContentTooLong,
		},
		{
			name:    "file too large",
			raw:     bytes.Repeat([]byte("a"), MaxImportFileBytes+1),
			wantErr: ErrFileTooLarge,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := st.ImportBytes(tc.raw); !errors.Is(err, tc.wantErr) {
				t.Fatalf("ImportBytes(%s) err = %v, want %v", tc.name, err, tc.wantErr)
			}
			after, err := st.Load()
			if err != nil {
				t.Fatalf("Load after rejected import: %v", err)
			}
			if len(after.Presets) != 1 || after.Presets[0].ID != orig.ID || after.Presets[0].Content != orig.Content {
				t.Fatalf("existing data was mutated after invalid import: %+v", after.Presets)
			}
		})
	}

	// File-based size limit check.
	oversizePath := filepath.Join(dir, "huge.json")
	if err := os.WriteFile(oversizePath, bytes.Repeat([]byte(" "), MaxImportFileBytes+16), 0o600); err != nil {
		t.Fatalf("write oversize file: %v", err)
	}
	if _, err := st.ImportFromFile(oversizePath); !errors.Is(err, ErrFileTooLarge) {
		t.Fatalf("ImportFromFile oversize err = %v, want ErrFileTooLarge", err)
	}
}

func TestStoreExportRoundTripAndNoMachineMetadata(t *testing.T) {
	dir := t.TempDir()
	srcStore := NewStore(filepath.Join(dir, "src-"+FileName))

	if _, _, _, err := srcStore.Create("精修人像", "保留皮肤纹理，参考 @图1 色调", true); err != nil {
		t.Fatalf("create 1: %v", err)
	}
	if _, _, _, err := srcStore.Create("建筑透视", "广角自然光\n保留结构线条", false); err != nil {
		t.Fatalf("create 2: %v", err)
	}

	exportPath := filepath.Join(dir, DefaultExportFileName)
	count, err := srcStore.ExportToFile(exportPath)
	if err != nil {
		t.Fatalf("ExportToFile: %v", err)
	}
	if count != 2 {
		t.Fatalf("export count = %d, want 2", count)
	}

	raw, err := os.ReadFile(exportPath)
	if err != nil {
		t.Fatalf("read exported file: %v", err)
	}
	// Verify schema contains only format, version, and presets[].{name, content, pinned}.
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("unmarshal exported top: %v", err)
	}
	if len(top) != 3 {
		t.Fatalf("unexpected top-level keys in export: %v", top)
	}
	var rawItems []map[string]any
	if err := json.Unmarshal(top["presets"], &rawItems); err != nil {
		t.Fatalf("unmarshal exported items: %v", err)
	}
	for i, item := range rawItems {
		if len(item) != 3 {
			t.Fatalf("export item[%d] has unexpected extra keys: %+v", i, item)
		}
		if _, ok := item["id"]; ok {
			t.Fatalf("export must not leak internal id: %+v", item)
		}
		if _, ok := item["createdAt"]; ok {
			t.Fatalf("export must not leak timestamps: %+v", item)
		}
	}

	// Import into a fresh store -> exact round-trip match.
	dstStore := NewStore(filepath.Join(dir, "dst-"+FileName))
	imp, err := dstStore.ImportFromFile(exportPath)
	if err != nil {
		t.Fatalf("ImportFromFile: %v", err)
	}
	if imp.Added != 2 || imp.Skipped != 0 || len(imp.Presets) != 2 {
		t.Fatalf("unexpected round-trip import result: %+v", imp)
	}
	if imp.Presets[0].Name != "精修人像" || !imp.Presets[0].Pinned || imp.Presets[0].Content != "保留皮肤纹理，参考 @图1 色调" {
		t.Fatalf("item[0] mismatch: %+v", imp.Presets[0])
	}
	if imp.Presets[1].Name != "建筑透视" || imp.Presets[1].Pinned || imp.Presets[1].Content != "广角自然光\n保留结构线条" {
		t.Fatalf("item[1] mismatch: %+v", imp.Presets[1])
	}
}
