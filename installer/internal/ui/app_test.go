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
	if !tester.HasText("工作流与模型") || !tester.HasText("Krea 2 美学文生图") {
		t.Fatal("expected Module C header and curated workflows")
	}

	if len(WindowIconPNG()) == 0 {
		t.Fatal("expected rasterized window icon PNG")
	}
}
