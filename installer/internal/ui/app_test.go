package ui

import (
	"testing"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
)

func TestAllThreeModulesRenderWithoutPanic(t *testing.T) {
	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	if !tester.HasText("Photoshop 版") {
		t.Fatal("expected Photoshop Edition brand label in rail")
	}
	if !tester.HasText("Photoshop 插件") {
		t.Fatal("expected Module A header")
	}

	app.ActiveTab.Set("comfy")
	tester.Frame()
	if !tester.HasText("ComfyUI 接入") {
		t.Fatal("expected Module B header")
	}

	app.ActiveTab.Set("models")
	tester.Frame()
	if !tester.HasText("工作流与模型") || !tester.HasText("Krea 2 Turbo") || !tester.HasText("在 ComfyUI 中打开") {
		t.Fatal("expected Module C header, curated official model names, and open-in-ComfyUI action")
	}

	app.ComfyGuideOpen.Set(true)
	tester.Frame()
	if !tester.HasText("自定义 ComfyUI 工作流接入指南") {
		t.Fatal("expected ComfyUI authoring guide dialog to render")
	}
	app.ComfyGuideOpen.Set(false)

	app.OnboardingOpen.Set(true)
	tester.Frame()
	if !tester.HasText("痕迹 AI · Photoshop 版") || !tester.HasText("单文件免安装") || !tester.HasText("安装插件") || !tester.HasText("云端或本地") || !tester.HasText("开始安装") {
		t.Fatal("expected first-launch single-file onboarding dialog (Scheme A) to render")
	}
	app.OnboardingOpen.Set(false)

	if len(WindowIconPNG()) == 0 {
		t.Fatal("expected rasterized window icon PNG")
	}
}
