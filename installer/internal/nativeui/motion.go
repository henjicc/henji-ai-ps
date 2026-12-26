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

	MotionShort  = 55 * time.Millisecond
	MotionMedium = 135 * time.Millisecond
)

// FluentEase matches WinUI ControlFastOutSlowInKeySpline (0, 0, 0, 1).
var FluentEase = ui.CubicBezier(0, 0, 0, 1)

// MorphSpring drives 120Hz velocity-preserving, zero-overshoot GPU morphing
// between the 52 DIP circular floating ball and the full companion panel.
var MorphSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  165 * time.Millisecond,
		Bounce:    0,
		Precision: 0.008,
	},
}

// PopoverSpring drives crisp, critically-damped (zero-bounce) dropdown and `@` mention unfold.
var PopoverSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  150 * time.Millisecond,
		Bounce:    0,
		Precision: 0.01,
	},
}

// PanelSpring drives crisp overlay, accordion, and compact collapse transitions.
var PanelSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  130 * time.Millisecond,
		Bounce:    0,
		Precision: 0.012,
	},
}

// PageEnterSpring drives restrained, fast horizontal tab glide + crossfade transitions.
var PageEnterSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  150 * time.Millisecond,
		Bounce:    0,
		Precision: 0.02,
	},
}

// NavSlideSpring drives directional push-left / pop-right navigation transitions
// (Main <-> Settings, Providers List <-> Provider Detail).
var NavSlideSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  165 * time.Millisecond,
		Bounce:    0,
		Precision: 0.02,
	},
}

// SwitchSpring drives critically-damped toggle switch thumb glide and chevron rotation.
var SwitchSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  125 * time.Millisecond,
		Bounce:    0,
		Precision: 0.008,
	},
}

// DialogSpring drives restrained modal card entrance and dismissal (zero bounce).
var DialogSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  135 * time.Millisecond,
		Bounce:    0,
		Precision: 0.012,
	},
}

// ToastSpring drives toast capsule slide-in, exit, and stack reflow transitions (zero bounce).
var ToastSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  135 * time.Millisecond,
		Bounce:    0,
		Precision: 0.012,
	},
}

// PressSpring drives immediate, critically-damped tactile press compression and rebound.
var PressSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration: 75 * time.Millisecond,
		Bounce:   0,
	},
}

// SmoothWheelSpring drives silky 120Hz inertial mouse-wheel scrolling.
var SmoothWheelSpring = ui.Animation{
	Spring: ui.SpringOptions{
		Duration:  145 * time.Millisecond,
		Bounce:    0,
		Precision: 0.25,
	},
}

// ReduceAnim degrades any animation preset to instant when ReduceMotion is enabled.
func ReduceAnim(reduce bool, anim ui.Animation) ui.Animation {
	if reduce {
		return ui.Animation{Duration: time.Nanosecond}
	}
	return anim
}

// ColorTransition smoothly crossfades resting button/input background, text, and borders.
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

// PopoverTransition animates floating dropdowns and `@` mention menus with a crisp,
// zero-scale, critically-damped glide + opacity fade (keeping CJK glyphs & 1px borders
// razor-sharp), automatically flipping direction when opening upward near window bottom.
func PopoverTransition(reduce bool) s.Attr {
	if reduce {
		return s.Attr{}
	}
	return s.Of(
		s.Enter(s.Y(-6), s.Opacity(0)),
		s.Exit(s.Y(-4), s.Opacity(0)),
		ui.Animate(&ui.Transition{
			Animation:    PopoverSpring,
			Pose:         true,
			Opacity:      true,
			Flip:         true,
			ExitDuration: 100 * time.Millisecond,
			ExitEase:     FluentEase,
		}),
	)
}

const (
	TabSlideEnterDist float32 = 18
	TabSlideExitDist  float32 = 12
	NavSlideEnterDist float32 = 28
	NavSlideExitDist  float32 = 18
)

// SlideHorizontalTransition provides directional horizontal slide + crossfade:
//   - dir >= 0 (forward / leftward): enters from +enterDist -> 0, exits 0 -> -exitDist
//   - dir <  0 (backward / rightward): enters from -enterDist -> 0, exits 0 -> +exitDist
func SlideHorizontalTransition(dir, enterDist, exitDist float32, anim ui.Animation, exitDur time.Duration, reduce bool) s.Attr {
	if reduce {
		return s.Attr{}
	}
	sign := float32(1)
	if dir < 0 {
		sign = -1
	}
	return s.Of(
		s.Enter(s.X(enterDist*sign), s.Opacity(0)),
		s.Exit(s.X(-exitDist*sign), s.Opacity(0)),
		ui.Animate(&ui.Transition{
			Animation:    anim,
			Pose:         true,
			Opacity:      true,
			ExitDuration: exitDur,
			ExitEase:     FluentEase,
		}),
	)
}

// SlideHorizontalChildExit binds live exit direction onto a clipped transition viewport so
// an exiting page always glides in the active navigation direction (even when reversing).
func SlideHorizontalChildExit(dirSig *ui.Signal[float32], exitDist float32, reduce bool) s.Attr {
	if reduce || dirSig == nil {
		return s.Attr{}
	}
	return s.Dynamic(func() s.Attr {
		sign := float32(1)
		if dirSig.Get() < 0 {
			sign = -1
		}
		return s.Of(s.X(-exitDist*sign), s.Opacity(0))
	})
}

// TabSlideTransition drives restrained horizontal tab-to-tab transitions.
func TabSlideTransition(dir float32, reduce bool) s.Attr {
	return SlideHorizontalTransition(dir, TabSlideEnterDist, TabSlideExitDist, PageEnterSpring, 105*time.Millisecond, reduce)
}

// TabSlideChildExit updates leaving tab exit direction live on the viewport.
func TabSlideChildExit(dirSig *ui.Signal[float32], reduce bool) s.Attr {
	return SlideHorizontalChildExit(dirSig, TabSlideExitDist, reduce)
}

// NavSlideTransition drives directional push (leftward, dir=+1) and pop (rightward, dir=-1)
// transitions for Settings and Provider/ComfyUI detail subpages.
func NavSlideTransition(dir float32, reduce bool) s.Attr {
	return SlideHorizontalTransition(dir, NavSlideEnterDist, NavSlideExitDist, NavSlideSpring, 115*time.Millisecond, reduce)
}

// NavSlideChildExit updates leaving surface/subpage exit direction live on the viewport.
func NavSlideChildExit(dirSig *ui.Signal[float32], reduce bool) s.Attr {
	return SlideHorizontalChildExit(dirSig, NavSlideExitDist, reduce)
}

// PageEnterTransition provides a subtle, restrained horizontal fade fallback.
func PageEnterTransition(reduce bool) s.Attr {
	return TabSlideTransition(1, reduce)
}

// DialogTransition drives restrained modal card entrance/exit without scale distortion.
func DialogTransition(reduce bool) s.Attr {
	if reduce {
		return s.Attr{}
	}
	return s.Of(
		s.Enter(s.Y(6), s.Opacity(0)),
		s.Exit(s.Y(4), s.Opacity(0)),
		ui.Animate(&ui.Transition{
			Animation:    DialogSpring,
			Pose:         true,
			Opacity:      true,
			ExitDuration: 95 * time.Millisecond,
			ExitEase:     FluentEase,
		}),
	)
}

// FadeTransition provides a smooth opacity crossfade for modal scrims and Lightbox.
func FadeTransition(reduce bool) s.Attr {
	if reduce {
		return s.Attr{}
	}
	return s.Of(
		s.Enter(s.Opacity(0)),
		s.Exit(s.Opacity(0)),
		ui.Animate(&ui.Transition{
			Animation:    PanelSpring,
			Opacity:      true,
			ExitDuration: 100 * time.Millisecond,
			ExitEase:     FluentEase,
		}),
	)
}

// ToastTransition animates bottom toast capsules sliding in/out and reflowing cleanly.
func ToastTransition(reduce bool) s.Attr {
	if reduce {
		return s.Attr{}
	}
	return s.Of(
		s.Enter(s.Y(8), s.Opacity(0)),
		s.Exit(s.Y(6), s.Opacity(0)),
		ui.Animate(&ui.Transition{
			Animation:    ToastSpring,
			Position:     true,
			Pose:         true,
			Opacity:      true,
			ExitDuration: 95 * time.Millisecond,
			ExitEase:     FluentEase,
		}),
	)
}

// CollapseTransition smoothly expands/collapses in-column drawers, accordions, and cards.
func CollapseTransition(reduce bool) s.Attr {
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

// ApplyPressSpring attaches a subtle critically-damped GPU press scale spring
// (1.0 -> 0.97 on press, velocity-preserving rebound on release) without layout shift.
func ApplyPressSpring(el ui.Element, disabled, reduce bool) {
	if disabled || reduce {
		return
	}
	scale := ui.NewAnimated(float32(1), PressSpring)
	el.OnPress(func(down bool) {
		if down {
			scale.Set(0.97)
		} else {
			scale.Set(1)
		}
	})
	el.Style(ui.LivePose(ui.AnimatedPose{Scale: scale}))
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

func clampF32(v, lo, hi float32) float32 {
	if hi < lo {
		return lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func lerp32(a, b, t float32) float32 {
	return a + (b-a)*t
}

// EvalMorphFrame computes the interpolated card rect, corner radius, crossfade
// opacities, and background color inside a transparent stage of size (stageW, stageH).
func EvalMorphFrame(stageW, stageH float32, anchorLeft bool, t float32, p PSPalette) MorphFrame {
	return EvalMorphFrameMode(stageW, stageH, anchorLeft, false, t, p)
}

// EvalMorphFrameMode extends EvalMorphFrame with docked flush-panel chrome:
// when docked is true and expanded (t -> 1), the outer shadow gutter and corner radius
// collapse smoothly to 0 so the panel sits flush against Photoshop's Layers/Toolbar seam.
func EvalMorphFrameMode(stageW, stageH float32, anchorLeft, docked bool, t float32, p PSPalette) MorphFrame {
	u := clamp01(t)
	margin := FloatingMargin
	targetRadius := PanelRadius
	if docked {
		margin = 0
		targetRadius = 0
	}
	panelW := max(BallDiameter, stageW-2*margin)
	panelH := max(BallDiameter, stageH-2*margin)

	ballX := FloatingMargin + max(BallDiameter, stageW-2*FloatingMargin) - BallDiameter
	if anchorLeft {
		ballX = FloatingMargin
	}
	ballY := FloatingMargin

	w := lerp32(BallDiameter, panelW, u)
	h := lerp32(BallDiameter, panelH, u)
	x := lerp32(ballX, margin, u)
	y := lerp32(ballY, margin, u)
	radius := lerp32(BallRadius, targetRadius, u)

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
