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

	// Brand explicitly distinguishes Photoshop Edition + Module A renders cleanly
	if !tester.HasText("Photoshop 版") {
		t.Fatal("expected Photoshop Edition brand label in rail")
	}
	if !tester.HasText("Photoshop 插件安装") {
		t.Fatal("expected Module A header")
	}

	// Switch to Module B: ComfyUI
	app.ActiveTab.Set("comfy")
	tester.Frame()
	if !tester.HasText("ComfyUI 接入与配套节点") {
		t.Fatal("expected Module B header")
	}

	// Switch to Module C: Workflows & Models
	app.ActiveTab.Set("models")
	tester.Frame()
	if !tester.HasText("精选工作流与本地模型管家") || !tester.HasText("Krea 2 美学文生图") {
		t.Fatal("expected Module C header and curated workflows")
	}
}
