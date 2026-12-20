package comfyext

import (
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"
)

var extraPathsMu sync.Mutex

const managedSectionPrefix = "henji_external_"

// MountedModelDir represents an external or shared model directory referenced in
// extra_model_paths.yaml or Comfy Desktop shared model configuration.
type MountedModelDir struct {
	Key        string `json:"key"`
	BasePath   string `json:"basePath"`
	Managed    bool   `json:"managed"`
	Source     string `json:"source,omitempty"`
	ModelCount int    `json:"modelCount"`
}

var standardSubdirKeys = []string{
	"checkpoints",
	"diffusion_models",
	"unet",
	"text_encoders",
	"clip",
	"vae",
	"loras",
	"model_patches",
	"controlnet",
	"upscale_models",
}

// ListMountedModelDirs parses ComfyUI's extra_model_paths.yaml and summarizes configured roots.
func ListMountedModelDirs(yamlPath string) ([]MountedModelDir, error) {
	extraPathsMu.Lock()
	defer extraPathsMu.Unlock()
	doc, err := readExtraPathsMap(yamlPath)
	if err != nil {
		return nil, err
	}
	var out []MountedModelDir
	for key, sec := range doc {
		base, _ := sec["base_path"].(string)
		base = strings.TrimSpace(base)
		if base == "" {
			continue
		}
		out = append(out, MountedModelDir{
			Key:        key,
			BasePath:   base,
			Managed:    strings.HasPrefix(key, managedSectionPrefix),
			ModelCount: countWeightFiles(base),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Key < out[j].Key
	})
	return out, nil
}

// MountModelDir appends/updates a zero-copy external model root in extra_model_paths.yaml
// while preserving all existing user-authored YAML sections.
func MountModelDir(yamlPath, dirPath string) (string, error) {
	extraPathsMu.Lock()
	defer extraPathsMu.Unlock()
	cleaned := strings.TrimSpace(strings.Trim(dirPath, `"`))
	if cleaned == "" {
		return "", errors.New("模型目录为空")
	}
	absDir, err := filepath.Abs(cleaned)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(absDir)
	if err != nil || !st.IsDir() {
		return "", fmt.Errorf("模型目录不存在或不可读：%s", absDir)
	}

	doc, err := readExtraPathsMap(yamlPath)
	if err != nil {
		return "", err
	}

	// Avoid duplicating an already mounted identical base_path.
	for k, sec := range doc {
		if existing, _ := sec["base_path"].(string); strings.EqualFold(filepath.Clean(existing), filepath.Clean(absDir)) {
			return k, nil
		}
	}

	sum := sha1.Sum([]byte(strings.ToLower(filepath.Clean(absDir))))
	sectionKey := managedSectionPrefix + hex.EncodeToString(sum[:4])

	section := map[string]any{
		"base_path": absDir,
	}
	for _, sub := range standardSubdirKeys {
		section[sub] = sub
	}
	doc[sectionKey] = section

	if err := writeExtraPathsMap(yamlPath, doc); err != nil {
		return "", err
	}
	return sectionKey, nil
}

// UnmountModelDir removes a henji-managed section from extra_model_paths.yaml.
func UnmountModelDir(yamlPath, sectionKey string) error {
	extraPathsMu.Lock()
	defer extraPathsMu.Unlock()
	if !strings.HasPrefix(sectionKey, managedSectionPrefix) {
		return errors.New("仅允许移除由痕迹 AI 挂载的外部目录条目")
	}
	doc, err := readExtraPathsMap(yamlPath)
	if err != nil {
		return err
	}
	if _, ok := doc[sectionKey]; !ok {
		return nil
	}
	delete(doc, sectionKey)
	return writeExtraPathsMap(yamlPath, doc)
}

// MergeReadOnlyModelDirs appends read-only external/shared model directories
// (such as Comfy Desktop 2.0 shared models) to an existing mounted list without
// duplicating identical paths. Merged entries always have Managed=false and a
// non-managed key so they cannot be accidentally unmounted.
func MergeReadOnlyModelDirs(existing []MountedModelDir, extraDirs []string, sourceLabel string) []MountedModelDir {
	out := append([]MountedModelDir(nil), existing...)
	if len(extraDirs) == 0 {
		return out
	}
	if strings.TrimSpace(sourceLabel) == "" {
		sourceLabel = "桌面共享"
	}

	normKey := func(p string) string {
		trimmed := strings.TrimSpace(p)
		if trimmed == "" {
			return ""
		}
		if abs, err := filepath.Abs(trimmed); err == nil {
			trimmed = abs
		}
		return strings.ToLower(filepath.Clean(trimmed))
	}

	seen := make(map[string]bool, len(out))
	for _, item := range out {
		if k := normKey(item.BasePath); k != "" {
			seen[k] = true
		}
	}

	for _, raw := range extraDirs {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		absDir := trimmed
		if abs, err := filepath.Abs(trimmed); err == nil {
			absDir = filepath.Clean(abs)
		} else {
			absDir = filepath.Clean(trimmed)
		}
		k := strings.ToLower(absDir)
		if seen[k] {
			continue
		}
		seen[k] = true
		sum := sha1.Sum([]byte(k))
		out = append(out, MountedModelDir{
			Key:        "desktop_shared_" + hex.EncodeToString(sum[:4]),
			BasePath:   absDir,
			Managed:    false,
			Source:     sourceLabel,
			ModelCount: countWeightFiles(absDir),
		})
	}
	return out
}

// ResolveAllModelRoots merges ComfyUI's own `models/<subdir>` with every path
// declared in `extra_model_paths.yaml` (preserving category aliases like unet/diffusion_models).
func ResolveAllModelRoots(comfyModelsDir, yamlPath string) map[string][]string {
	return ResolveAllModelRootsWithExtra(comfyModelsDir, yamlPath, nil)
}

// ResolveAllModelRootsWithExtra merges ComfyUI's own `models/<subdir>`, any additional
// root model directories (such as Comfy Desktop 2.0 `ComfyUI-Shared/models`), and
// every path declared in `extra_model_paths.yaml`, cross-linking canonical category aliases.
func ResolveAllModelRootsWithExtra(comfyModelsDir, yamlPath string, extraModelDirs []string) map[string][]string {
	roots := make(map[string][]string)
	seen := make(map[string]map[string]bool)

	add := func(cat, p string) {
		cat = strings.ToLower(strings.TrimSpace(cat))
		p = strings.TrimSpace(p)
		if cat == "" || p == "" {
			return
		}
		clean := filepath.Clean(p)
		if seen[cat] == nil {
			seen[cat] = make(map[string]bool)
		}
		key := strings.ToLower(clean)
		if seen[cat][key] {
			return
		}
		seen[cat][key] = true
		roots[cat] = append(roots[cat], clean)
	}

	if comfyModelsDir != "" {
		for _, sub := range standardSubdirKeys {
			add(sub, filepath.Join(comfyModelsDir, sub))
		}
	}

	for _, extraRoot := range extraModelDirs {
		extraRoot = strings.TrimSpace(extraRoot)
		if extraRoot == "" {
			continue
		}
		for _, sub := range standardSubdirKeys {
			add(sub, filepath.Join(extraRoot, sub))
		}
	}

	if doc, err := readExtraPathsMap(yamlPath); err == nil {
		for _, sec := range doc {
			base, _ := sec["base_path"].(string)
			base = strings.TrimSpace(base)
			for key, rawVal := range sec {
				if key == "base_path" || key == "is_default" {
					continue
				}
				valStr, ok := rawVal.(string)
				if !ok {
					continue
				}
				for _, line := range strings.Split(valStr, "\n") {
					line = strings.TrimSpace(line)
					if line == "" {
						continue
					}
					full := line
					if !filepath.IsAbs(full) && base != "" {
						full = filepath.Join(base, full)
					}
					add(key, full)
				}
			}
		}
	}

	// Cross-link ComfyUI canonical category aliases so matcher finds weights across either folder.
	aliasPairs := [][2]string{
		{"diffusion_models", "unet"},
		{"text_encoders", "clip"},
	}
	for _, pair := range aliasPairs {
		for _, p := range roots[pair[0]] {
			add(pair[1], p)
		}
		for _, p := range roots[pair[1]] {
			add(pair[0], p)
		}
	}

	return roots
}

func readExtraPathsMap(yamlPath string) (map[string]map[string]any, error) {
	if strings.TrimSpace(yamlPath) == "" {
		return map[string]map[string]any{}, nil
	}
	raw, err := os.ReadFile(yamlPath)
	if os.IsNotExist(err) {
		return map[string]map[string]any{}, nil
	}
	if err != nil {
		return nil, err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return map[string]map[string]any{}, nil
	}
	doc := map[string]map[string]any{}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("解析 extra_model_paths.yaml 失败：%w", err)
	}
	if doc == nil {
		doc = map[string]map[string]any{}
	}
	return doc, nil
}

func writeExtraPathsMap(yamlPath string, doc map[string]map[string]any) error {
	dir := filepath.Dir(yamlPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	out, err := yaml.Marshal(doc)
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, fmt.Sprintf(".extra_model_paths.%d.tmp", time.Now().UnixNano()))
	if err := os.WriteFile(tmp, out, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, yamlPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func countWeightFiles(root string) int {
	count := 0
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(d.Name()))
		if ext == ".safetensors" || ext == ".gguf" || ext == ".ckpt" || ext == ".pt" || ext == ".pth" || ext == ".bin" {
			count++
		}
		return nil
	})
	return count
}
