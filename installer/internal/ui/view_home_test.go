package ui

import (
	"errors"
	"testing"
	"time"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

func newHomeTester(t *testing.T) (*App, *mui.Tester, string) {
	t.Helper()
	withAppVersion(t, "1.1.0")
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	dir := makeSyntheticPS(t, tmp, "Adobe Photoshop 2026", "")
	app := newTestApp()
	app.ActiveTab.Set("home")
	app.discoverPS = func() []psdetect.PSInstance { return []psdetect.PSInstance{mustAddPS(t, dir)} }
	app.RefreshPS()
	tester := mui.NewTester(app.View, 900, 600)
	t.Cleanup(tester.Close)
	return app, tester, tmp
}

func waitHomeIdle(t *testing.T, app *App, tester *mui.Tester) {
	t.Helper()
	for deadline := time.Now().Add(2 * time.Second); app.HomeBusy.Peek(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("start page install did not finish")
		}
		tester.Frame()
	}
	tester.Advance(200 * time.Millisecond)
}

func installButton(t *testing.T, tester *mui.Tester, label string) bool {
	t.Helper()
	btn, ok := tester.AccessByRole(mui.RoleButton, label)
	if !ok {
		t.Fatalf("expected start page button %q", label)
	}
	return !btn.Disabled
}

// Neither way of generating images may be a condition for installing the plugin.
func TestHomeInstallsPluginWithoutComfyOrAPI(t *testing.T) {
	app, tester, tmp := newHomeTester(t)
	fail := true
	installed := false
	app.discoverPS = func() []psdetect.PSInstance {
		inst := mustAddPS(t, makeSyntheticPS(t, tmp, "Adobe Photoshop 2026", ""))
		if installed {
			inst.BridgeInstalledVersion = psbridge.PinnedManifest().Version
		}
		return []psdetect.PSInstance{inst}
	}
	app.RefreshPS()
	app.executePSPlan = func(psdeploy.OpPlan, psdeploy.PayloadSource, bool) ([]psdeploy.OpResult, error) {
		if fail {
			return nil, errors.New("磁盘已满")
		}
		installed = true
		return nil, nil
	}

	mustClick(t, tester, "云端 API")
	if app.HomeUseAPI.Peek() || !installButton(t, tester, "安装") {
		t.Fatal("expected plugin-only install to stay available with both ways off")
	}

	mustClick(t, tester, "安装")
	waitHomeIdle(t, app, tester)
	if !tester.HasText("磁盘已满") || app.homeShowsSummary() {
		t.Fatal("expected a failed install to stay on the setup view with its reason")
	}

	fail = false
	mustClick(t, tester, "重试")
	waitHomeIdle(t, app, tester)
	if !tester.HasText("安装完成") || !installButton(t, tester, "打开 Photoshop") {
		t.Fatal("expected summary after a successful retry")
	}

	// ComfyUI can be connected later from the summary, and backed out of.
	mustClick(t, tester, "配置")
	if !app.HomeUseComfy.Peek() || !tester.HasText("未检测到 ComfyUI") || installButton(t, tester, "安装") {
		t.Fatal("expected ComfyUI setup to ask for a location before installing")
	}
	mustClick(t, tester, "本机 ComfyUI")
	mustClick(t, tester, "完成")
	if !tester.HasText("安装完成") {
		t.Fatal("expected to return to the summary after skipping ComfyUI")
	}
	assertNoUntracked(t, tester)
}

func TestHomePlanProtectsGitNodeAndKeepsModelsOptional(t *testing.T) {
	app, tester, _ := newHomeTester(t)
	app.HomeUseComfy.Set(true)
	app.ComfyInstance.Set(&comfydetect.ComfyInstance{RootDir: t.TempDir()})
	tester.Frame()
	if plan := app.homePlan(); !plan.NeedsNode || plan.Workflow != nil || plan.DownloadBytes != 0 {
		t.Fatalf("expected node install without any model download by default, got %+v", plan)
	}

	wf := app.ManifestData.Workflows[0]
	app.HomeWorkflowID.Set(wf.ID)
	tester.Frame()
	if plan := app.homePlan(); plan.Workflow == nil || plan.DownloadBytes <= 0 {
		t.Fatalf("expected the chosen workflow's download size in the plan, got %+v", plan)
	}

	app.ComfyInstance.Set(&comfydetect.ComfyInstance{RootDir: t.TempDir(), HenjiccInstalled: true, HenjiccHasGit: true})
	tester.Frame()
	if app.homePlan().NeedsNode {
		t.Fatal("start page must never overwrite a .git node checkout")
	}
	assertNoUntracked(t, tester)
}
