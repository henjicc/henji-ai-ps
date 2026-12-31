package nativeui

import (
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/promptpresets"
)

func TestApplyPresetInsertRunesCJKAndEmoji(t *testing.T) {
	// 1. Never focused -> appends at the end.
	got, caret := ApplyPresetInsert("海边日落🌅", PromptSelection{HasSelection: false}, "，胶片质感")
	want := "海边日落🌅，胶片质感"
	if got != want || caret != utf8.RuneCountInString(want) {
		t.Fatalf("append: got (%q, %d), want (%q, %d)", got, caret, want, utf8.RuneCountInString(want))
	}

	// 2. Insert at caret between CJK and emoji (runes: [海,边,🌅,日,落]).
	got, caret = ApplyPresetInsert("海边🌅日落", PromptSelection{HasSelection: true, StartRune: 3, EndRune: 3}, "✨金色")
	want = "海边🌅✨金色日落"
	if got != want || caret != 6 {
		t.Fatalf("caret insert: got (%q, %d), want (%q, 6)", got, caret, want)
	}

	// 3. Replace selection spanning emoji and CJK (runes [1:4] = "边🌅日").
	got, caret = ApplyPresetInsert("海边🌅日落", PromptSelection{HasSelection: true, StartRune: 1, EndRune: 4}, "底🎨")
	want = "海底🎨落"
	if got != want || caret != 3 {
		t.Fatalf("selection replace: got (%q, %d), want (%q, 3)", got, caret, want)
	}

	// 4. Reversed selection range and out-of-bounds clamping.
	got, caret = ApplyPresetInsert("你好世界", PromptSelection{HasSelection: true, StartRune: 99, EndRune: 2}, "AI")
	want = "你好AI"
	if got != want || caret != 4 {
		t.Fatalf("reversed/clamped replace: got (%q, %d), want (%q, 4)", got, caret, want)
	}
}

func TestFindMissingImageMentions(t *testing.T) {
	missing := FindMissingImageMentions("把@图10的风格和@图2的光线应用到@图1上，再参考@图2", []string{"图1"})
	if len(missing) != 2 || missing[0] != "@图10" || missing[1] != "@图2" {
		t.Fatalf("missing = %v, want [@图10 @图2]", missing)
	}

	if none := FindMissingImageMentions("参考@图1和@图2", []string{"图1", "图2"}); len(none) != 0 {
		t.Fatalf("expected no missing mentions, got %v", none)
	}

	// Layer decomposition has no references -> every @图N is reported.
	allMissing := FindMissingImageMentions("分离@图1的前景主体", nil)
	if len(allMissing) != 1 || allMissing[0] != "@图1" {
		t.Fatalf("allMissing = %v, want [@图1]", allMissing)
	}
}

func TestNormalizePromptPresetClickAction(t *testing.T) {
	if got := NormalizePromptPresetClickAction(""); got != "replace" {
		t.Fatalf("empty -> %q, want replace", got)
	}
	if got := NormalizePromptPresetClickAction("insert"); got != "insert" {
		t.Fatalf("insert -> %q, want insert", got)
	}
	if got := NormalizePromptPresetClickAction("replace"); got != "replace" {
		t.Fatalf("replace -> %q, want replace", got)
	}
	if got := NormalizePromptPresetClickAction("unknown-value"); got != "replace" {
		t.Fatalf("invalid -> %q, want replace", got)
	}
}

func TestPromptEditorSharedRevertMissingRefToastAndOptimizeGuard(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	a.PresetStore = promptpresets.NewStore(filepath.Join(t.TempDir(), promptpresets.FileName))
	a.Snapshot.Set(&HostSnapshot{
		Settings: HostSettingsSnapshot{
			Language:                "zh",
			PromptPresetClickAction: "replace",
		},
	})

	if _, _, _, err := a.PresetStore.Create("人像精修", "保留@图2面部细节", false); err != nil {
		t.Fatalf("seed preset: %v", err)
	}

	val := ui.NewSignal("原始提示词内容")
	optimizing := ui.NewSignal(false)

	tt := ui.NewTester(func() {
		// Layer-decomposition style: no external RevertPrompt/HasRevert supplied.
		RenderPromptEditor(a, PromptEditorConfig{
			Value:      val,
			Optimizing: optimizing.Get,
		})
	}, 360, 420)
	tt.Frame()

	// 1. Open presets popover via tooltipped/labelled 22px button.
	if err := tt.Click("预设"); err != nil {
		t.Fatalf("click preset button: %v", err)
	}
	tt.Frame()

	// 2. While optimizing, clicking the preset row must NOT apply.
	optimizing.Set(true)
	tt.Frame()
	if err := tt.Click("人像精修"); err != nil {
		t.Fatalf("click preset row while optimizing: %v", err)
	}
	tt.Frame()
	if got := val.Peek(); got != "原始提示词内容" {
		t.Fatalf("must not apply while optimizing; got %q", got)
	}

	// 3. Stop optimizing -> click row applies replacement, warns about missing @图2, and enables shared undo.
	optimizing.Set(false)
	tt.Frame()
	if err := tt.Click("人像精修"); err != nil {
		t.Fatalf("click preset row: %v", err)
	}
	tt.Frame()
	if got := val.Peek(); got != "保留@图2面部细节" {
		t.Fatalf("after replace got %q, want %q", got, "保留@图2面部细节")
	}
	toasts := a.Toasts.Peek()
	foundWarn := false
	for _, ts := range toasts {
		if strings.Contains(ts.Message, "@图2") {
			foundWarn = true
			break
		}
	}
	if !foundWarn {
		t.Fatalf("expected missing reference toast mentioning @图2, got %+v", toasts)
	}

	// 4. Shared undo button restores original prompt even without external RevertPrompt signal.
	if err := tt.Click("btn_revert_prompt"); err != nil {
		if err2 := tt.Click("恢复原提示词"); err2 != nil {
			t.Fatalf("click shared undo button: %v / %v", err, err2)
		}
	}
	tt.Frame()
	if got := val.Peek(); got != "原始提示词内容" {
		t.Fatalf("after undo got %q, want %q", got, "原始提示词内容")
	}
}

func TestSettingsDefaultsTabPresetClickActionRPC(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	var calledMethod string
	var calledAction any
	a.rpcOverride = func(method string, args any, out any) error {
		if method == "settings.setPromptPresetClickAction" {
			calledMethod = method
			if m, ok := args.(map[string]any); ok {
				calledAction = m["action"]
			}
		}
		return nil
	}

	a.Snapshot.Set(&HostSnapshot{
		Settings: HostSettingsSnapshot{
			Language:                "zh",
			PromptPresetClickAction: "bogus", // invalid value must fall back to "replace"
		},
	})
	a.LocalOnboardingDismissed.Set(true)
	a.ShowSettings.Set(true)
	a.SettingsTab.Set(SettingsTabDefaults)

	sc := NewSettingsController()
	tt := ui.NewTester(func() {
		RenderSettingsView(a, sc)
	}, 360, 680)
	tt.Frame()

	if err := tt.Click("插入"); err != nil {
		t.Fatalf("click 插入 radio button: %v", err)
	}
	tt.Frame()

	if calledMethod != "settings.setPromptPresetClickAction" || calledAction != "insert" {
		t.Fatalf("got RPC (%q, %v), want (settings.setPromptPresetClickAction, insert)", calledMethod, calledAction)
	}
}

func clickUndoButton(t *testing.T, tt *ui.Tester) {
	t.Helper()
	if err := tt.Click("btn_revert_prompt"); err != nil {
		if err2 := tt.Click("恢复原提示词"); err2 != nil {
			t.Fatalf("click undo button: %v / %v", err, err2)
		}
	}
}

func TestPromptEditorReplaceThenInsertAppendsAndSupportsUndo(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	a.PresetStore = promptpresets.NewStore(filepath.Join(t.TempDir(), promptpresets.FileName))
	a.Snapshot.Set(&HostSnapshot{
		Settings: HostSettingsSnapshot{
			Language:                "zh",
			PromptPresetClickAction: "replace",
		},
	})

	// Pin preset B so its "插入" action icon is unambiguously the first row's insert button.
	if _, _, _, err := a.PresetStore.Create("预设乙", "赛博朋克霓虹夜景", true); err != nil {
		t.Fatalf("seed preset B: %v", err)
	}
	if _, _, _, err := a.PresetStore.Create("预设甲", "电影感暖光，浅景深", false); err != nil {
		t.Fatalf("seed preset A: %v", err)
	}

	val := ui.NewSignal("原来的文字")
	revertPrompt := ui.NewSignal("")
	hasRevert := ui.NewSignal(false)

	tt := ui.NewTester(func() {
		RenderPromptEditor(a, PromptEditorConfig{
			Value:        val,
			RevertPrompt: revertPrompt,
			HasRevert:    hasRevert,
			OnUserEdit: func() {
				if hasRevert.Peek() {
					hasRevert.Set(false)
				}
			},
		})
	}, 360, 420)
	tt.Frame()

	// 1. Never clicked the input: open presets and replace with Preset A (longer than original 5 runes).
	if err := tt.Click("预设"); err != nil {
		t.Fatalf("open presets: %v", err)
	}
	tt.Frame()
	if err := tt.Click("预设甲"); err != nil {
		t.Fatalf("replace with preset A: %v", err)
	}
	tt.Frame()
	if got := val.Peek(); got != "电影感暖光，浅景深" {
		t.Fatalf("after replace got %q, want %q", got, "电影感暖光，浅景深")
	}

	// 2. Reopen presets and insert Preset B: must append at end, NOT at old 5-rune offset.
	if err := tt.Click("预设"); err != nil {
		t.Fatalf("reopen presets: %v", err)
	}
	tt.Frame()
	if err := tt.Click("插入"); err != nil {
		t.Fatalf("click insert on preset B: %v", err)
	}
	tt.Frame()
	wantCombined := "电影感暖光，浅景深赛博朋克霓虹夜景"
	if got := val.Peek(); got != wantCombined {
		t.Fatalf("after replace->insert got %q, want %q", got, wantCombined)
	}
	if !hasRevert.Peek() {
		t.Fatal("expected shared undo to be enabled after preset insert")
	}

	// 3. Undo restores the pre-insert text; another insert still appends cleanly at end.
	clickUndoButton(t, tt)
	tt.Frame()
	if got := val.Peek(); got != "电影感暖光，浅景深" {
		t.Fatalf("after undo insert got %q, want %q", got, "电影感暖光，浅景深")
	}
	if hasRevert.Peek() {
		t.Fatal("expected hasRevert == false after undo")
	}

	// 4. Short preset replace -> undo back to longer prompt -> insert still appends at end.
	if _, _, _, err := a.PresetStore.Create("短预设", "暖光", false); err != nil {
		t.Fatalf("seed short preset: %v", err)
	}
	if err := tt.Click("预设"); err != nil {
		t.Fatalf("open presets for short replace: %v", err)
	}
	tt.Frame()
	if err := tt.Click("短预设"); err != nil {
		t.Fatalf("click short preset: %v", err)
	}
	tt.Frame()
	if got := val.Peek(); got != "暖光" {
		t.Fatalf("after short replace got %q, want %q", got, "暖光")
	}
	clickUndoButton(t, tt)
	tt.Frame()
	if got := val.Peek(); got != "电影感暖光，浅景深" {
		t.Fatalf("after undo short replace got %q, want %q", got, "电影感暖光，浅景深")
	}
	if err := tt.Click("预设"); err != nil {
		t.Fatalf("open presets after undo short replace: %v", err)
	}
	tt.Frame()
	if err := tt.Click("插入"); err != nil {
		t.Fatalf("insert after undo short replace: %v", err)
	}
	tt.Frame()
	if got := val.Peek(); got != wantCombined {
		t.Fatalf("after undo->insert got %q, want %q", got, wantCombined)
	}
	if ow := tt.OwnedWrites(); len(ow) > 0 {
		t.Fatalf("unexpected owned-scope signal writes: %v", ow)
	}
}

func TestPromptEditorUserCaretInsertUndoManualEditAndOptimizeRevert(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	a.PresetStore = promptpresets.NewStore(filepath.Join(t.TempDir(), promptpresets.FileName))
	a.Snapshot.Set(&HostSnapshot{
		Settings: HostSettingsSnapshot{
			Language:                "zh",
			PromptPresetClickAction: "insert",
		},
	})

	if _, _, _, err := a.PresetStore.Create("暖光片段", "【暖光】", false); err != nil {
		t.Fatalf("seed preset: %v", err)
	}

	val := ui.NewSignal("原来的文字")
	revertPrompt := ui.NewSignal("")
	hasRevert := ui.NewSignal(false)

	tt := ui.NewTester(func() {
		RenderPromptEditor(a, PromptEditorConfig{
			Value:        val,
			Placeholder:  "输入提示词",
			RevertPrompt: revertPrompt,
			HasRevert:    hasRevert,
			OnUserEdit: func() {
				if hasRevert.Peek() {
					hasRevert.Set(false)
				}
			},
		})
	}, 360, 420)
	tt.Frame()

	// 1. User focuses input and moves caret left 3 runes ("原来|的文字"), then inserts preset.
	if err := tt.Focus("输入提示词"); err != nil {
		t.Fatalf("focus prompt textarea: %v", err)
	}
	tt.Frame()
	tt.Key(0, ui.KeyEnd)
	tt.Key(0, ui.KeyLeft)
	tt.Key(0, ui.KeyLeft)
	tt.Key(0, ui.KeyLeft)
	tt.Frame()

	if err := tt.Click("预设"); err != nil {
		t.Fatalf("open presets: %v", err)
	}
	tt.Frame()
	if err := tt.Click("暖光片段"); err != nil {
		t.Fatalf("insert preset at user caret: %v", err)
	}
	tt.Frame()
	if got := val.Peek(); got != "原来【暖光】的文字" {
		t.Fatalf("after user-caret insert got %q, want %q", got, "原来【暖光】的文字")
	}
	if !hasRevert.Peek() {
		t.Fatal("expected undo enabled after user-caret insert")
	}

	// 2. Undo restores original prompt.
	clickUndoButton(t, tt)
	tt.Frame()
	if got := val.Peek(); got != "原来的文字" {
		t.Fatalf("after undo got %q, want %q", got, "原来的文字")
	}

	// 3. Insert again, then manual edit invalidates undo and types right after inserted text.
	if err := tt.Focus("输入提示词"); err != nil {
		t.Fatalf("refocus prompt textarea: %v", err)
	}
	tt.Frame()
	tt.Key(0, ui.KeyEnd)
	tt.Key(0, ui.KeyLeft)
	tt.Key(0, ui.KeyLeft)
	tt.Key(0, ui.KeyLeft)
	tt.Frame()
	if err := tt.Click("预设"); err != nil {
		t.Fatalf("open presets again: %v", err)
	}
	tt.Frame()
	if err := tt.Click("暖光片段"); err != nil {
		t.Fatalf("insert preset second time: %v", err)
	}
	tt.Frame()
	if !hasRevert.Peek() {
		t.Fatal("expected undo enabled before manual edit")
	}
	if err := tt.Focus("输入提示词"); err != nil {
		t.Fatalf("focus textarea for manual edit: %v", err)
	}
	tt.Frame()
	tt.Type("!")
	tt.Frame()
	if got := val.Peek(); got != "原来【暖光】!的文字" {
		t.Fatalf("typing after caret insert got %q, want %q", got, "原来【暖光】!的文字")
	}
	if hasRevert.Peek() {
		t.Fatal("expected manual edit to clear undo")
	}

	// 4. External prompt optimization writeback: undo restores pre-optimize text,
	// and inserting after optimization appends at the end of the optimized prompt.
	val.Set("原来的文字")
	tt.Frame()
	optimized := "电影感暖光，浅景深，细节丰富的特写"
	revertPrompt.Set("原来的文字")
	hasRevert.Set(true)
	val.Set(optimized)
	tt.Frame()

	clickUndoButton(t, tt)
	tt.Frame()
	if got := val.Peek(); got != "原来的文字" {
		t.Fatalf("after optimize undo got %q, want %q", got, "原来的文字")
	}

	revertPrompt.Set("原来的文字")
	hasRevert.Set(true)
	val.Set(optimized)
	tt.Frame()
	if err := tt.Click("预设"); err != nil {
		t.Fatalf("open presets after optimize: %v", err)
	}
	tt.Frame()
	if err := tt.Click("暖光片段"); err != nil {
		t.Fatalf("insert preset after optimize: %v", err)
	}
	tt.Frame()
	wantAfterOptInsert := optimized + "【暖光】"
	if got := val.Peek(); got != wantAfterOptInsert {
		t.Fatalf("after optimize->insert got %q, want %q", got, wantAfterOptInsert)
	}
	if !hasRevert.Peek() {
		t.Fatal("expected undo enabled after post-optimize insert")
	}
	clickUndoButton(t, tt)
	tt.Frame()
	if got := val.Peek(); got != optimized {
		t.Fatalf("after undoing post-optimize insert got %q, want %q", got, optimized)
	}
	// Verify TextArea's own caret landed at the end of the longer optimized text (not clamped to 5).
	if err := tt.Focus("输入提示词"); err != nil {
		t.Fatalf("focus textarea after optimize undo: %v", err)
	}
	tt.Frame()
	tt.Type("!")
	tt.Frame()
	if got := val.Peek(); got != optimized+"!" {
		t.Fatalf("typing after optimize/undo got %q, want %q", got, optimized+"!")
	}
	if ow := tt.OwnedWrites(); len(ow) > 0 {
		t.Fatalf("unexpected owned-scope signal writes: %v", ow)
	}
}
