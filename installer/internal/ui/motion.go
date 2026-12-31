package ui

import (
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"
)

// Package-level transition singletons avoid per-frame allocations while respecting
// OS ReduceMotion automatically (zero timers, zero idle frames when at rest).
var (
	trControl = &mui.Transition{
		Animation: mui.Animation{Duration: 120 * time.Millisecond, Ease: mui.EaseOut},
		Colors:    true,
	}
	trRotate = &mui.Transition{
		Animation: mui.Animation{Duration: 140 * time.Millisecond, Ease: mui.EaseOut},
		Pose:      true,
	}
	trMenuItem = &mui.Transition{
		Animation: mui.Animation{Duration: 90 * time.Millisecond, Ease: mui.EaseOut},
		Colors:    true,
	}
	trSurface = &mui.Transition{
		Animation: mui.Animation{Duration: 140 * time.Millisecond, Ease: mui.EaseOut},
		Colors:    true,
		Shadow:    true,
	}
	trDialogBackdrop = &mui.Transition{
		Animation:    mui.Animation{Duration: 160 * time.Millisecond, Ease: mui.EaseOut},
		ExitDuration: 120 * time.Millisecond,
		ExitEase:     mui.EaseIn,
		Opacity:      true,
	}
	trDialogPanel = &mui.Transition{
		Animation:    mui.Animation{Duration: 160 * time.Millisecond, Ease: mui.EaseOut},
		ExitDuration: 120 * time.Millisecond,
		ExitEase:     mui.EaseIn,
		Opacity:      true,
		Pose:         true,
	}
	trPopoverMenu = &mui.Transition{
		Animation:    mui.Animation{Duration: 130 * time.Millisecond, Ease: mui.EaseOut},
		ExitDuration: 90 * time.Millisecond,
		ExitEase:     mui.EaseIn,
		Opacity:      true,
		Pose:         true,
		Flip:         true,
	}
	trTooltip = &mui.Transition{
		Animation:    mui.Animation{Duration: 120 * time.Millisecond, Ease: mui.EaseOut},
		ExitDuration: 80 * time.Millisecond,
		ExitEase:     mui.EaseIn,
		Opacity:      true,
		Pose:         true,
		Flip:         true,
	}
	trToast = &mui.Transition{
		Animation:    mui.Animation{Duration: 200 * time.Millisecond, Ease: mui.EaseOut},
		ExitDuration: 150 * time.Millisecond,
		ExitEase:     mui.EaseIn,
		Opacity:      true,
		Pose:         true,
		Position:     true,
	}
	trTabFade = &mui.Transition{
		Animation: mui.Animation{Duration: 130 * time.Millisecond, Ease: mui.EaseOut},
		Opacity:   true,
	}
	trBanner = &mui.Transition{
		Animation:    mui.Animation{Duration: 160 * time.Millisecond, Ease: mui.EaseOut},
		ExitDuration: 120 * time.Millisecond,
		ExitEase:     mui.EaseIn,
		Opacity:      true,
	}
	trProgressFill = &mui.Transition{
		Animation: mui.Animation{Duration: 120 * time.Millisecond, Ease: mui.EaseOut},
		Width:     true,
	}
	trFloatingCard = &mui.Transition{
		Animation:    mui.Animation{Duration: 170 * time.Millisecond, Ease: mui.EaseOut},
		ExitDuration: 120 * time.Millisecond,
		ExitEase:     mui.EaseIn,
		Opacity:      true,
		Pose:         true,
	}
)

var (
	dialogShadows = []s.BoxShadow{
		{Y: 16, Blur: 40, Color: s.RGBA(0, 0, 0, 0.56)},
		{Y: 2, Blur: 10, Color: s.RGBA(0, 0, 0, 0.28)},
	}
	popoverShadows = []s.BoxShadow{
		{Y: 8, Blur: 24, Color: s.RGBA(0, 0, 0, 0.48)},
	}
	toastShadows = []s.BoxShadow{
		{Y: 6, Blur: 20, Color: s.RGBA(0, 0, 0, 0.48)},
	}
	floatingCardShadows = []s.BoxShadow{
		{Y: 10, Blur: 28, Color: s.RGBA(0, 0, 0, 0.54)},
	}

	stDialogBackdrop = s.Of(
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Padding(24),
		s.Background(s.RGBA(0, 0, 0, 0.52)),
		mui.Animate(trDialogBackdrop),
		s.Enter(s.Opacity(0)),
		s.Exit(s.Opacity(0)),
	)
	stDialogPanel = s.Of(
		s.MinWidth(280),
		s.MaxWidth(s.Percent(92)),
		s.Padding(18),
		s.Gap(12),
		s.Radius(14),
		s.Background(ColCard),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Shadow(dialogShadows),
		mui.Animate(trDialogPanel),
		s.Enter(s.Opacity(0), s.Scale(0.96), s.Y(6)),
		s.Exit(s.Opacity(0), s.Scale(0.97), s.Y(4)),
	)
	stTooltipAnim = s.Of(
		s.MaxWidth(320),
		s.Padding(5, 9),
		s.Radius(6),
		s.Background(s.Hex("#1C1C1E")),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.TextColor(ColText),
		s.FontSize(11),
		s.Shadow(s.BoxShadow{Y: 6, Blur: 16, Color: s.RGBA(0, 0, 0, 0.45)}),
		mui.Animate(trTooltip),
		s.Enter(s.Opacity(0), s.Y(3), s.Scale(0.97)),
		s.Exit(s.Opacity(0), s.Y(2), s.Scale(0.98)),
	)
	stPopoverMenuAnim = s.Of(
		s.Background(ColCard),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Radius(8),
		s.Padding(4),
		s.Shadow(popoverShadows),
		mui.Animate(trPopoverMenu),
		s.Enter(s.Opacity(0), s.Y(-4), s.Scale(0.97)),
		s.Exit(s.Opacity(0), s.Y(-2), s.Scale(0.98)),
	)
	stPopoverMenuItem = s.Of(
		s.Radius(5),
		s.Padding(6, 10),
		s.FontSize(12),
		mui.Animate(trMenuItem),
	)
	stTabContent = s.Of(
		s.Width(s.Fill),
		s.Grow(1),
		s.Height(0),
		mui.Animate(trTabFade),
		s.Enter(s.Opacity(0)),
	)
	stBannerAnim = s.Of(
		mui.Animate(trBanner),
		s.Enter(s.Opacity(0), s.Collapse(true)),
		s.Exit(s.Opacity(0), s.Collapse(true)),
	)
	stFloatingCardAnim = s.Of(
		mui.Animate(trFloatingCard),
		s.Enter(s.Opacity(0), s.Y(10), s.Scale(0.97)),
		s.Exit(s.Opacity(0), s.Y(6), s.Scale(0.98)),
	)
)

// AnimatedDialog renders a modal dialog over a softly fading backdrop with
// subtle scale/slide panel motion. BaseStyle is applied after fn so caller
// panel.Style overrides (such as explicit width or padding) always win.
func AnimatedDialog(open *mui.Signal[bool], fn func(panel mui.Element)) {
	mui.DialogBase(open, func(backdrop, panel mui.Element) {
		backdrop.Style(stDialogBackdrop)
		fn(panel)
		panel.BaseStyle(stDialogPanel)
	})
}

// applyGlobalMotion configures window-wide animated tooltip appearance.
func applyGlobalMotion(c *mui.Context) {
	if c == nil {
		return
	}
	c.SetTooltipStyle(stTooltipAnim)
}

// styleContextMenu applies the unified dark animated look to context menus.
func styleContextMenu(m *mui.Menu) {
	m.Style(stPopoverMenuAnim)
	m.ItemStyle(stPopoverMenuItem)
	m.SeparatorStyle(s.Background(ColDivider), s.Margin(4, 6))
}

// renderToastViewport mounts a unified top-centered animated notification stack directly
// below the top bar. Both quick feedback toasts and persistent/long-stay important notices
// slide down cleanly from the top and slide back up on dismiss without shifting page layout.
func renderToastViewport() {
	mui.ToastViewportBase(func(v mui.Element) {
		v.Style(
			s.AlignSelf(s.Center),
			s.Margin(TopBarHeight+10, 0, 0, 0),
			s.Gap(8),
			s.Align(s.Center),
		).PassThrough(true)
	}, func(t mui.ToastParts) {
		bg := s.Hex("#1A1B21")
		border := s.RGBA(255, 255, 255, 0.12)
		dotCol := ColLink
		switch t.Type {
		case "error":
			bg = s.Hex("#26181B")
			border = s.RGBA(220, 90, 94, 0.45)
			dotCol = ColDanger
		case "warning":
			border = s.RGBA(242, 187, 85, 0.34)
			dotCol = ColWarning
		case "success":
			border = s.RGBA(111, 207, 151, 0.28)
			dotCol = ColSuccess
		}
		showClose := t.Timeout < 0 || t.Timeout >= 6*time.Second || t.Action != ""
		padRight := float32(14)
		if showClose {
			padRight = 10
		}
		t.Root.Style(
			s.Direction(s.Horizontal),
			s.Align(s.Center),
			s.Gap(9),
			s.Padding(9, padRight, 9, 14),
			s.Radius(11),
			s.MaxWidth(620),
			s.Background(bg),
			s.BorderWidth(1),
			s.BorderColor(border),
			s.Shadow(floatingCardShadows),
			mui.Animate(trToast),
			s.Enter(s.Opacity(0), s.Y(-16), s.Scale(0.96)),
			s.Exit(s.Opacity(0), s.Y(-12), s.Scale(0.97)),
		)
		renderDot(dotCol)
		mui.Column().Style(s.Gap(2)).Children(func() {
			mui.Text(t.Title).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText))
			if t.Description != "" {
				mui.Text(t.Description).Style(s.FontSize(11), s.TextColor(ColTextMuted))
			}
		})
		if t.Action != "" {
			btnStyle := StBtnCardSecondary
			if t.Type == "warning" {
				btnStyle = StBtnCardPrimary
			}
			t.ActionButton().Style(btnStyle, s.Height(26), s.Padding(0, 11), s.NoShrink(true)).Children(func() {
				mui.Text(t.Action).Style(s.FontSize(12), s.FontWeight(s.Medium), s.NoWrap(true))
			})
		}
		if showClose {
			t.CloseButton().Label("关闭提示").Tooltip("关闭提示").
				Style(StBtnIcon, s.Width(24), s.Height(24), s.Radius(6)).
				Children(func() {
					mui.Icon(svgClose).Style(s.Width(13), s.Height(13))
				})
		}
	})
}
