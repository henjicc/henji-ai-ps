package ui

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	mui "github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/skillbundle"
)

func waitCopiedPrompt(t *testing.T, tester *mui.Tester, ch <-chan string) string {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tester.Frame()
		select {
		case got := <-ch:
			return got
		default:
			time.Sleep(5 * time.Millisecond)
		}
	}
	t.Fatal("timed out waiting for skill install prompt to be copied")
	return ""
}

func TestComfyGuideInstallsSkillAndCopiesPrompt(t *testing.T) {
	app := newTestApp()
	tmpBase := t.TempDir()
	skillTarget := filepath.Join(tmpBase, "skills", skillbundle.SkillName)
	comfyRoot := filepath.Join(tmpBase, "ComfyUI")
	modelsDir := filepath.Join(comfyRoot, "models")

	app.ComfyInstance.Set(&comfydetect.ComfyInstance{
		RootDir:          comfyRoot,
		ModelsDir:        modelsDir,
		Endpoint:         "http://127.0.0.1:8188",
		HenjiccInstalled: true,
	})
	app.ComfyEndpoint.Set("http://127.0.0.1:8188")

	app.materializeComfySkill = func() (string, error) {
		return skillbundle.MaterializeTo(installerAssets.FS, skillTarget)
	}

	copiedCh := make(chan string, 2)
	app.writeClipboard = func(_ *mui.Context, text string, done func(error)) {
		copiedCh <- text
		if done != nil {
			done(nil)
		}
	}

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	app.ComfyGuideOpen.Set(true)
	tester.Advance(200 * time.Millisecond)

	if tester.HasText("在线文档") {
		t.Fatal("expected 在线文档 button to be removed from ComfyUI guide dialog")
	}
	if _, ok := tester.AccessByRole(mui.RoleButton, "安装 ComfyUI 控制 Skill"); !ok {
		t.Fatal("expected 安装 ComfyUI 控制 Skill button in ComfyUI guide dialog")
	}

	mustClick(t, tester, "安装 ComfyUI 控制 Skill")
	gotPrompt := waitCopiedPrompt(t, tester, copiedCh)

	for _, want := range []string{
		skillTarget,
		comfyRoot,
		modelsDir,
		"http://127.0.0.1:8188",
		"comfyui-control",
		"SKILL.md",
	} {
		if !strings.Contains(gotPrompt, want) {
			t.Fatalf("copied prompt missing %q:\n%s", want, gotPrompt)
		}
	}
	if _, err := os.Stat(filepath.Join(skillTarget, "SKILL.md")); err != nil {
		t.Fatalf("expected materialized SKILL.md on disk: %v", err)
	}

	// Failure recovery: materialize error must clear busy lock so a subsequent click can retry.
	var failOnce atomic.Bool
	failOnce.Store(true)
	app.materializeComfySkill = func() (string, error) {
		if failOnce.CompareAndSwap(true, false) {
			return "", errors.New("disk full")
		}
		return skillTarget, nil
	}
	mustClick(t, tester, "安装 ComfyUI 控制 Skill")
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		if !app.comfySkillCopying.Load() && !failOnce.Load() {
			break
		}
	}
	if app.comfySkillCopying.Load() {
		t.Fatal("expected comfySkillCopying lock to be released after failure")
	}

	mustClick(t, tester, "安装 ComfyUI 控制 Skill")
	retryPrompt := waitCopiedPrompt(t, tester, copiedCh)
	if !strings.Contains(retryPrompt, skillTarget) {
		t.Fatalf("retry prompt missing skill path %q", skillTarget)
	}
	tester.Frame()
	assertNoUntracked(t, tester)
}
