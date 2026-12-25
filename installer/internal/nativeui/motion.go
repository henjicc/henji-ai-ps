package nativeui

import (
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

const (
	// FloatingMargin reserves outer transparent GPU shadow gutter (DIPs) so
	// rounded cards and circular floating balls cast unclipped soft shadows.
	FloatingMargin float32 = 16
	BallDiameter   float32 = 52
	PanelRadius    float32 = 10
	BallRadius     float32 = BallDiameter / 2

	MotionShort  = 45 * time.Millisecond
	MotionMedium = 120 * time.Millisecond
)

// FluentEase matches WinUI ControlFastOutSlowInKeySpline (0, 0, 0, 1).
var FluentEase = ui.CubicBezier(0, 0, 0, 1)

// MorphSpring drives 120Hz velocity-preserving, zero-overshoot GPU morphing
// between the 52 DIP circular floating ball and the full companion panel.
var MorphSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  140 * time.Millisecond,
		Bounce:    0,
		Precision: 0.008,
	},
}

// PanelSpring drives crisp popover/dropdown/overlay entrances and retractions.
var PanelSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  95 * time.Millisecond,
		Bounce:    0,
		Precision: 0.015,
	},
}

// PressSpring drives immediate critically-damped tactile press feedback.
var PressSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration: 65 * time.Millisecond,
		Bounce:   0,
	},
}

// ColorTransition smoothly crossfades resting button/input background and borders.
func ColorTransition(reduce bool) s.Attr {
	if reduce {
		return s.Attr{}
	}
	return ui.Animate(&ui.Transition{
		Animation: ui.Animation{
			Duration:  MotionShort,
			Ease:      FluentEase,
			NonMotion: true,
		},
		Colors: true,
	})
}

// PopoverTransition unfolds floating pickers (e.g. `@` mention menu) without
// fractional Scale so icons and CJK glyphs stay pixel-crisp at every DPI.
func PopoverTransition(reduce bool) s.Attr {
	if reduce {
		return s.Attr{}
	}
	return s.Of(
		s.Enter(s.Collapse(true), s.Opacity(0)),
		s.Exit(s.Collapse(true), s.Opacity(0)),
		ui.Animate(&ui.Transition{
			Animation: PanelSpring,
			Opacity:   true,
		}),
	)
}

// FloatingShadowLayers builds a soft two-layer elevation shadow guaranteed to
// fit inside FloatingMargin (16 DIP) without edge clipping.
func FloatingShadowLayers(p PSPalette) []s.BoxShadow {
	return []s.BoxShadow{
		{X: 0, Y: 1, Blur: 3, Spread: 0, Color: p.Shadow.Alpha(0.26)},
		{X: 0, Y: 4, Blur: 11, Spread: -2, Color: p.Shadow.Alpha(0.72)},
	}
}

// MorphFrame describes the exact GPU card geometry for a morph progress value t in [0, 1]
// (0 = circular 52x52 floating ball anchored at top-right or top-left; 1 = full panel).
type MorphFrame struct {
	X            float32
	Y            float32
	W            float32
	H            float32
	Radius       float32
	PanelOpacity float32
	BallOpacity  float32
	Bg           s.Color
}

func clamp01(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func lerp32(a, b, t float32) float32 {
	return a + (b-a)*t
}

// EvalMorphFrame computes the interpolated card rect, corner radius, crossfade
// opacities, and background color inside a transparent stage of size (stageW, stageH).
func EvalMorphFrame(stageW, stageH float32, anchorLeft bool, t float32, p PSPalette) MorphFrame {
	u := clamp01(t)
	panelW := max(BallDiameter, stageW-2*FloatingMargin)
	panelH := max(BallDiameter, stageH-2*FloatingMargin)

	ballX := FloatingMargin + panelW - BallDiameter
	if anchorLeft {
		ballX = FloatingMargin
	}
	ballY := FloatingMargin

	w := lerp32(BallDiameter, panelW, u)
	h := lerp32(BallDiameter, panelH, u)
	x := lerp32(ballX, FloatingMargin, u)
	y := lerp32(ballY, FloatingMargin, u)
	radius := lerp32(BallRadius, PanelRadius, u)

	// Crossfade panel contents in during upper half, brand ball in lower half
	// so neither ever looks crushed inside a tiny circle.
	panelOp := clamp01((u - 0.35) / 0.55)
	ballOp := clamp01((0.45 - u) / 0.45)

	bg := p.BallBg.Mix(p.Bg, clamp01(u*1.35))
	return MorphFrame{
		X:            x,
		Y:            y,
		W:            w,
		H:            h,
		Radius:       radius,
		PanelOpacity: panelOp,
		BallOpacity:  ballOp,
		Bg:           bg,
	}
}
