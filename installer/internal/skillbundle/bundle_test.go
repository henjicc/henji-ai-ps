package skillbundle

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
)

func TestMaterializeBundledSkillAndUpdateFlow(t *testing.T) {
	base := t.TempDir()
	targetDir := filepath.Join(base, "skills", SkillName)

	// 1. Fresh materialization from real embedded assets.
	gotDir, err := MaterializeTo(installerAssets.FS, targetDir)
	if err != nil {
		t.Fatalf("MaterializeTo failed: %v", err)
	}
	if gotDir != filepath.Clean(targetDir) {
		t.Fatalf("gotDir = %q, want %q", gotDir, filepath.Clean(targetDir))
	}

	// Verify 1:1 presence of embedded files and absence of internal metadata inside skill dir.
	embeddedCount := 0
	err = fs.WalkDir(installerAssets.FS, embeddedSkillRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		rel := strings.TrimPrefix(p, embeddedSkillRoot+"/")
		dstFile := filepath.Join(gotDir, filepath.FromSlash(rel))
		wantBytes, rerr := fs.ReadFile(installerAssets.FS, p)
		if rerr != nil {
			t.Fatalf("read embedded %s: %v", p, rerr)
		}
		gotBytes, rerr := os.ReadFile(dstFile)
		if rerr != nil {
			t.Fatalf("missing materialized file %s: %v", rel, rerr)
		}
		if string(gotBytes) != string(wantBytes) {
			t.Fatalf("content mismatch for %s", rel)
		}
		embeddedCount++
		return nil
	})
	if err != nil {
		t.Fatalf("walk embedded assets: %v", err)
	}
	if embeddedCount == 0 {
		t.Fatal("expected bundled skill to contain files")
	}
	if _, err := os.Stat(filepath.Join(gotDir, digestFileName)); !os.IsNotExist(err) {
		t.Fatalf("digest file must stay outside %s directory so agent copies stay clean", SkillName)
	}
	if BundledVersion() == "" {
		t.Fatal("expected BundledVersion() to parse frontmatter version from embedded SKILL.md")
	}

	// 2. Idempotent fast path skips rewriting when unchanged.
	skillMD := filepath.Join(gotDir, "SKILL.md")
	stBefore, err := os.Stat(skillMD)
	if err != nil {
		t.Fatalf("stat SKILL.md: %v", err)
	}
	if _, err := MaterializeTo(installerAssets.FS, targetDir); err != nil {
		t.Fatalf("second MaterializeTo failed: %v", err)
	}
	stAfter, err := os.Stat(skillMD)
	if err != nil {
		t.Fatalf("stat SKILL.md after idempotent call: %v", err)
	}
	if !stBefore.ModTime().Equal(stAfter.ModTime()) {
		t.Fatalf("expected idempotent MaterializeTo to skip rewriting unchanged directory")
	}

	// 3. Missing file repair: deleting a file triggers full self-heal.
	entryPy := filepath.Join(gotDir, "scripts", "comfy_ctl.py")
	if err := os.Remove(entryPy); err != nil {
		t.Fatalf("remove entry script: %v", err)
	}
	if _, err := MaterializeTo(installerAssets.FS, targetDir); err != nil {
		t.Fatalf("repair MaterializeTo failed: %v", err)
	}
	if _, err := os.Stat(entryPy); err != nil {
		t.Fatalf("expected missing entry script to be restored: %v", err)
	}

	// 4. Version upgrade replaces content atomically and clears removed stale files.
	staleFile := filepath.Join(gotDir, "obsolete.txt")
	if err := os.WriteFile(staleFile, []byte("stale"), 0o644); err != nil {
		t.Fatalf("write stale file: %v", err)
	}
	upgradedFS := fstest.MapFS{
		embeddedSkillRoot + "/SKILL.md":             {Data: []byte("---\nname: comfyui-control\nversion: \"9.9.9\"\n---\n# upgraded\n")},
		embeddedSkillRoot + "/scripts/comfy_ctl.py": {Data: []byte("print('v9')\n")},
	}
	if _, err := MaterializeTo(upgradedFS, targetDir); err != nil {
		t.Fatalf("upgrade MaterializeTo failed: %v", err)
	}
	if _, err := os.Stat(staleFile); !os.IsNotExist(err) {
		t.Fatal("expected atomic upgrade swap to remove stale files from old directory")
	}
	gotUpgraded, err := os.ReadFile(skillMD)
	if err != nil || !strings.Contains(string(gotUpgraded), "9.9.9") {
		t.Fatalf("expected upgraded SKILL.md content, got %q (err=%v)", string(gotUpgraded), err)
	}
}

func TestValidateTargetSkillDirSecurityBoundaries(t *testing.T) {
	base := t.TempDir()
	cases := []struct {
		name string
		dir  string
	}{
		{"empty", ""},
		{"relative", filepath.Join("skills", SkillName)},
		{"unc", `\\server\share\skills\` + SkillName},
		{"drive root", `C:\`},
		{"wrong leaf name", filepath.Join(base, "skills", "other-skill")},
		{"missing skills parent", filepath.Join(base, SkillName)},
		{"system dir", filepath.Join(`C:\Windows`, "skills", SkillName)},
	}
	for _, tc := range cases {
		if _, err := validateTargetSkillDir(tc.dir, appinstallDefaultSysDirsForTest()); err == nil {
			t.Fatalf("%s: expected validateTargetSkillDir(%q) to fail", tc.name, tc.dir)
		}
	}
}

func appinstallDefaultSysDirsForTest() []string {
	return []string{`C:\Windows`, "/System", "/usr"}
}

func TestBuildInstallPromptIncludesPathAndSanitizesComfyContext(t *testing.T) {
	skillPath := filepath.Join(`C:\Users\demo\AppData\Roaming\HenjiAI-PS-Installer`, "skills", SkillName)
	comfyRoot := `D:\Tools\ComfyUI`
	modelsDir := `D:\Tools\ComfyUI\models`

	// With full ComfyUI context (endpoint carrying credentials must be stripped).
	prompt := BuildInstallPrompt(PromptContext{
		SkillDir:         skillPath,
		ComfyRoot:        comfyRoot,
		ComfyEndpoint:    "http://user:secret@127.0.0.1:8188/?token=abc#frag",
		ModelsDir:        modelsDir,
		HenjiccInstalled: true,
	})
	for _, want := range []string{
		skillPath,
		"comfyui-control",
		"SKILL.md",
		"scripts/comfy_ctl.py",
		comfyRoot,
		modelsDir,
		"http://127.0.0.1:8188",
		"ComfyUI-Henjicc",
		`--comfy-root "` + comfyRoot + `"`,
		`--models-dir "` + modelsDir + `"`,
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("prompt missing expected content %q:\n%s", want, prompt)
		}
	}
	for _, forbid := range []string{"secret", "token=abc", "user:", `\\Tools\\`} {
		if strings.Contains(prompt, forbid) {
			t.Fatalf("prompt leaked credential/query or double-escaped backslash %q:\n%s", forbid, prompt)
		}
	}

	// Without ComfyUI context: no empty ComfyUI section.
	minimal := BuildInstallPrompt(PromptContext{SkillDir: skillPath})
	if !strings.Contains(minimal, skillPath) {
		t.Fatalf("minimal prompt missing skill path:\n%s", minimal)
	}
	if strings.Contains(minimal, "本机 ComfyUI 参考信息") {
		t.Fatalf("minimal prompt should omit ComfyUI section when none detected:\n%s", minimal)
	}
}
