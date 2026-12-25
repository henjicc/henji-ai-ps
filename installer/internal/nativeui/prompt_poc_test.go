package nativeui

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestPromptEditorPoCInteractiveMentionAndIMEGuard(t *testing.T) {
	val := ui.NewSignal("把 ")
	submitted := ""
	cands := []MentionCandidate{
		{ID: "ref-1", Kind: MentionRef, Label: "图1", Meta: "当前画布"},
		{ID: "ref-2", Kind: MentionRef, Label: "图2", Meta: "参考图"},
	}
	var ctrl *PromptEditorController
	tt := ui.NewTester(func() {
		ctrl = RenderPromptEditorPoC(PromptEditorOptions{
			Value:      val,
			Candidates: func() []MentionCandidate { return cands },
			Palette:    func() PSPalette { return PaletteFor(ThemeDark) },
			OnSubmit: func(prompt string) {
				submitted = prompt
			},
		})
	}, 360, 320)

	if ctrl == nil || ctrl.Area == nil {
		t.Fatal("expected prompt editor controller and area")
	}
	ctrl.Area.Focus()
	tt.Frame()

	// 1. Type "@" -> opens mention menu; ArrowDown selects "@图2"; Enter inserts "@图2 ".
	tt.Type("@")
	tt.Frame()
	if !ctrl.MentionOpen.Peek() {
		t.Fatal("expected @ mention menu to open after typing @")
	}
	tt.Key(0, ui.KeyDown)
	tt.Frame()
	tt.Key(0, ui.KeyEnter)
	tt.Frame()
	if ctrl.MentionOpen.Peek() {
		t.Fatal("expected @ mention menu to close after selecting item")
	}
	if got := val.Peek(); got != "把 @图2 " {
		t.Fatalf("after mention insert got %q, want %q", got, "把 @图2 ")
	}
	if submitted != "" {
		t.Fatalf("Enter in mention menu must not submit, got %q", submitted)
	}

	// 2. Simulate Windows Chinese IME composition: Enter/Esc during composition must NOT submit.
	client := tt.TextInputState().Client
	if client == nil {
		t.Fatal("expected active TextInputClient for IME test")
	}
	client.SetMarkedText(nil, "fengge", ui.TextInputRange{Start: 6, End: 6})
	tt.Frame()
	if !ctrl.Area.Composing() {
		t.Fatal("expected TextArea.Composing() == true during IME preedit")
	}
	tt.Key(ui.Cmd, ui.KeyEnter)
	tt.Frame()
	if submitted != "" {
		t.Fatalf("Ctrl+Enter while IME composing must not submit, got %q", submitted)
	}
	client.ReplaceText(nil, "风格")
	tt.Frame()
	if ctrl.Area.Composing() {
		t.Fatal("expected Composing() == false after IME commit")
	}
	if got := val.Peek(); got != "把 @图2 风格" {
		t.Fatalf("after IME commit got %q, want %q", got, "把 @图2 风格")
	}

	// 3. Ctrl+Enter outside IME composition submits cleanly.
	tt.Key(ui.Cmd, ui.KeyEnter)
	tt.Frame()
	if submitted != "把 @图2 风格" {
		t.Fatalf("after Ctrl+Enter got submitted=%q, want %q", submitted, "把 @图2 风格")
	}
}

func TestDetectActiveMentionCJKAndBoundary(t *testing.T) {
	q := DetectActiveMention("把 @图1", 5)
	if !q.Active || q.StartRune != 2 || q.EndRune != 5 || q.Query != "图1" {
		t.Fatalf("unexpected query: %+v", q)
	}

	if q2 := DetectActiveMention("把 @图1 改成蓝色", 10); q2.Active {
		t.Fatalf("expected inactive after space, got %+v", q2)
	}

	q3 := DetectActiveMention("@", 1)
	if !q3.Active || q3.StartRune != 0 || q3.EndRune != 1 || q3.Query != "" {
		t.Fatalf("expected active bare @, got %+v", q3)
	}
}

func TestFindMentionSpansPrefersLongestLabel(t *testing.T) {
	labels := []string{"图1", "图10", "背景"}
	text := "把@图10的风格迁移到@图1和@背景上"
	spans := FindMentionSpans(text, labels)
	if len(spans) != 3 {
		t.Fatalf("got %d spans, want 3: %+v", len(spans), spans)
	}
	if spans[0].Label != "图10" || spans[0].Start != 1 || spans[0].End != 5 {
		t.Fatalf("span[0] = %+v", spans[0])
	}
	if spans[1].Label != "图1" || spans[1].Start != 11 || spans[1].End != 14 {
		t.Fatalf("span[1] = %+v", spans[1])
	}
	if spans[2].Label != "背景" || spans[2].Start != 15 || spans[2].End != 18 {
		t.Fatalf("span[2] = %+v", spans[2])
	}
}

func TestAtomicMentionDeleteRange(t *testing.T) {
	labels := []string{"图1", "图2"}
	start, end, ok := AtomicMentionDeleteRange("把@图1", 4, labels)
	if !ok || start != 1 || end != 4 {
		t.Fatalf("got (%d, %d, %v), want (1, 4, true)", start, end, ok)
	}
	if _, _, ok := AtomicMentionDeleteRange("把@图1 ", 5, labels); ok {
		t.Fatalf("expected false when trailing space sits after chip")
	}
}

func TestEvalMorphFrameEndpoints(t *testing.T) {
	p := PaletteFor(ThemeDark)
	ball := EvalMorphFrame(392, 712, false, 0, p)
	if ball.W != BallDiameter || ball.H != BallDiameter || ball.Radius != BallRadius {
		t.Fatalf("ball frame = %+v", ball)
	}
	if ball.BallOpacity != 1 || ball.PanelOpacity != 0 {
		t.Fatalf("ball opacities = ball:%v panel:%v", ball.BallOpacity, ball.PanelOpacity)
	}

	panel := EvalMorphFrame(392, 712, false, 1, p)
	if panel.W != 360 || panel.H != 680 || panel.Radius != PanelRadius {
		t.Fatalf("panel frame = %+v", panel)
	}
	if panel.PanelOpacity != 1 || panel.BallOpacity != 0 {
		t.Fatalf("panel opacities = panel:%v ball:%v", panel.PanelOpacity, panel.BallOpacity)
	}
}
