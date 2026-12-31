package nativeui

import (
	"fmt"
	"math"
	"strconv"
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// ButtonVariant selects the Photoshop button visual treatment.
type ButtonVariant int

const (
	BtnSecondary ButtonVariant = iota
	BtnPrimary
	BtnDanger
	BtnQuiet
)

// ButtonOptions configures PsButton.
type ButtonOptions struct {
	Key            string
	Label          string
	Icon           IconName
	Variant        ButtonVariant
	Small          bool
	FullWidth      bool
	Disabled       bool
	Loading        bool
	Title          string
	OnClick        func()
	OnContextClick func() // right-click support (e.g. cancel running tasks)
}

// PsButton renders a Photoshop-density native button with smooth hover/press feedback
// and optional right-click support without stealing Photoshop focus.
func PsButton(a *AppState, opts ButtonOptions) ui.Element {
	c := ui.Current()
	reduce := c.Preferences().ReduceMotion
	p := a.Palette()

	h := float32(28)
	padX := float32(10)
	fontSize := float32(12)
	if opts.Small {
		h = 24
		padX = 8
		fontSize = 11
	}

	attrs := []s.Attr{
		s.Height(h),
		s.Padding(0, padX),
		s.Radius(4),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Gap(5),
		ColorTransition(reduce),
	}
	if opts.FullWidth {
		attrs = append(attrs, s.Width(s.Fill))
	}
	if opts.Disabled {
		attrs = append(attrs, s.Opacity(0.45), s.Cursor(s.CursorDefault))
	} else {
		attrs = append(attrs, s.Cursor(s.CursorPointer))
	}

	fg := p.Text
	switch opts.Variant {
	case BtnPrimary:
		fg = p.OnAccent
		attrs = append(attrs,
			s.Background(p.Accent),
			s.BorderWidth(0),
		)
		if !opts.Disabled {
			attrs = append(attrs,
				s.Hover(s.Background(s.Palette.AccentHover)),
				s.Pressed(s.Background(s.Palette.AccentPressed)),
			)
		}
	case BtnDanger:
		fg = p.DangerText
		attrs = append(attrs,
			s.Background(p.DangerSoft),
			s.BorderWidth(1),
			s.BorderColor(p.Danger.Alpha(0.45)),
		)
		if !opts.Disabled {
			attrs = append(attrs,
				s.Hover(s.Background(p.Danger.Alpha(0.24))),
				s.Pressed(s.Background(p.Danger.Alpha(0.32))),
			)
		}
	case BtnQuiet:
		fg = p.TextMuted
		attrs = append(attrs,
			s.Background(s.Transparent),
			s.BorderWidth(0),
		)
		if !opts.Disabled {
			attrs = append(attrs,
				s.Hover(s.Background(p.GhostHover), s.TextColor(s.Palette.Text)),
				s.Pressed(s.Background(p.GhostPressed)),
			)
		}
	default: // BtnSecondary
		attrs = append(attrs,
			s.Background(p.Surface),
			s.BorderWidth(1),
			s.BorderColor(p.InputBorder),
		)
		if !opts.Disabled {
			attrs = append(attrs,
				s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)),
				s.Pressed(s.Background(s.Palette.SurfacePressed)),
			)
		}
	}

	btn := ui.ButtonBase().Style(attrs...)
	if opts.Key != "" {
		btn.Key(opts.Key)
	}
	if opts.Title != "" {
		btn.Tooltip(opts.Title)
	}
	btn.Children(func() {
		if opts.Loading {
			PsSpinner(12, fg)
		} else if opts.Icon != "" {
			if svg := a.Icons.Get(opts.Icon); svg != nil {
				ui.Icon(svg).Style(s.Width(13), s.Height(13), s.TextColor(fg))
			}
		}
		if opts.Label != "" {
			ui.Text(opts.Label).Style(
				s.FontSize(fontSize),
				s.SingleLine(true),
				s.TextColor(fg),
			)
		}
	})
	if !opts.Disabled && opts.OnClick != nil {
		btn.OnClick(opts.OnClick)
	}
	if opts.OnContextClick != nil {
		onCtx := opts.OnContextClick
		btn.OnPointer(func(ev ui.PointerEvent) {
			if ev.Kind == ui.PointerPress && ev.Button == 1 {
				onCtx()
			}
		})
	}
	return btn
}

// PsIconButton renders a compact square icon button (24x24 default).
func PsIconButton(a *AppState, icon IconName, title string, size float32, active bool, onClick func()) ui.Element {
	if size <= 0 {
		size = 24
	}
	iconSize := size * 0.56
	if iconSize < 12 {
		iconSize = 12
	}
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.Palette()
	fg := p.TextMuted
	bg := s.Transparent
	hoverBg := p.GhostHover
	pressedBg := p.GhostPressed
	if active {
		fg = p.OnAccent
		bg = p.Accent
		hoverBg = p.AccentHover
		pressedBg = p.AccentActive
	}
	btn := ui.ButtonBase().Style(
		s.Width(size),
		s.Height(size),
		s.Radius(4),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Background(bg),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(hoverBg)),
		s.Pressed(s.Background(pressedBg)),
		ColorTransition(reduce),
	)
	if title != "" {
		btn.Tooltip(title)
		btn.Label(title)
	}
	btn.Children(func() {
		if svg := a.Icons.Get(icon); svg != nil {
			ui.Icon(svg).Style(s.Width(iconSize), s.Height(iconSize), s.TextColor(fg))
		}
	})
	if onClick != nil {
		btn.OnClick(onClick)
	}
	return btn
}

// PsSpinner renders a crisp GPU-painted thin circular track + rotating rounded arc,
// matching Photoshop's restrained loading ring at all sizes (9px–18px).
func PsSpinner(size float32, col s.Color) ui.Element {
	if size <= 0 {
		size = 14
	}
	el := ui.Box().Style(s.Width(size), s.Height(size), s.Shrink(0))
	el.Draw(func(pt *ui.Painter, r ui.Rect) {
		cx := r.X + r.W/2
		cy := r.Y + r.H/2
		strokeW := max(float32(1.4), min(float32(2.1), size*0.145))
		rad := min(r.W, r.H)/2 - strokeW*0.5 - 0.5
		if rad < 2.2 {
			rad = 2.2
		}

		var track ui.Path
		track.Circle(cx, cy, rad)
		pt.StrokePath(&track, strokeW, col.Alpha(0.24))

		deg := float32(0)
		if !pt.ReduceMotion() {
			const periodMs = 850.0
			ms := float64(pt.Now().UnixMilli() % int64(periodMs))
			deg = float32(ms / periodMs * 360.0)
			pt.AnimationFrame()
		}
		var arc ui.Path
		arc.Circle(cx, cy, rad).Cap(ui.RoundCap).Trim(0, 0.30)
		pt.Transform(ui.Rotation(deg).Around(cx, cy), func() {
			pt.StrokePath(&arc, strokeW, col)
		})
	})
	return el
}

// PsDivider renders a crisp 1px horizontal divider matching PS theme tokens.
func PsDivider(a *AppState) {
	p := a.Palette()
	ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(p.Divider), s.Shrink(0))
}

// PsCheckbox renders a compact Photoshop checkbox with smooth color & press feedback.
func PsCheckbox(a *AppState, checked bool, label string, disabled bool, onChange func(bool)) {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.Palette()
	attrs := []s.Attr{
		s.Align(s.Center),
		s.Gap(6),
	}
	if disabled {
		attrs = append(attrs, s.Opacity(0.45))
	} else {
		attrs = append(attrs, s.Cursor(s.CursorPointer))
	}
	row := ui.Row().Style(attrs...)
	if !disabled && onChange != nil {
		row.OnClick(func() { onChange(!checked) })
	}
	row.Children(func() {
		boxBg := p.InputBg
		boxBorder := p.InputBorderHover
		if checked {
			boxBg = p.Accent
			boxBorder = p.Accent
		}
		box := ui.Box().Style(
			s.Width(14),
			s.Height(14),
			s.Radius(3),
			s.Background(boxBg),
			s.BorderWidth(1),
			s.BorderColor(boxBorder),
			s.Align(s.Center),
			s.Justify(s.Center),
			s.Shrink(0),
			ColorTransition(reduce),
		)
		box.Children(func() {
			if checked {
				if svg := a.Icons.Get(IconCheck); svg != nil {
					ui.Icon(svg).Style(s.Width(10), s.Height(10), s.TextColor(p.OnAccent))
				}
			}
		})
		if label != "" {
			ui.Text(label).Style(s.FontSize(12), s.TextColor(p.Text))
		}
	})
}

// PsSwitch renders a restrained 30x16 critically-damped sliding toggle switch
// (smooth thumb glide and track color crossfade, zero squish or bounce).
func PsSwitch(a *AppState, checked bool, disabled bool, onChange func(bool)) {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.Palette()

	onSig := ui.NewSignal(checked)
	pos := ui.AnimateTo(func() float32 {
		if onSig.Get() {
			return 1
		}
		return 0
	}, ReduceAnim(reduce, SwitchSpring))
	hovered := ui.NewSignal(false)

	sw := ui.SwitchBase(onSig).Style(
		s.Width(30),
		s.Height(16),
		s.Radius(8),
		s.Shrink(0),
	)
	if disabled {
		sw.Style(s.Opacity(0.45), s.Cursor(s.CursorDefault))
	} else {
		sw.Style(s.Cursor(s.CursorPointer))
		sw.OnHover(func(in bool) { hovered.Set(in) })
		if onChange != nil {
			sw.OnChange(func() {
				onChange(onSig.Peek())
			})
		}
	}

	offTrack := p.InputBorder
	sw.Style(s.Background(func() s.Color {
		bg := offTrack.Mix(p.Accent, clamp01(pos.Get()))
		if hovered.Get() && !disabled {
			bg = bg.Mix(p.Text, 0.08)
		}
		return bg
	}))

	ui.Effect(func() {
		_ = pos.Get()
		sw.Repaint()
	})

	knobCol := p.OnAccent
	knobShadow := p.Shadow.Alpha(0.28)
	sw.Draw(func(pt *ui.Painter, r ui.Rect) {
		const inset = float32(2)
		d := r.H - 2*inset
		if d <= 0 {
			return
		}
		travel := max(0, r.W-2*inset-d)
		x := r.X + inset + clamp01(pos.Peek())*travel
		knob := ui.Rect{X: x, Y: r.Y + inset, W: d, H: d}
		pt.Shadow(knob, d*0.5, 0, 1, 2, 0, knobShadow)
		pt.Fill(knob, knobCol, d*0.5)
	})
}

// RadioOption describes one discrete PS-style independent button option.
type RadioOption struct {
	Value   string
	Label   string
	Tooltip string
}

// PsRadioButtons renders independent Photoshop buttons (per frontend-ui.md: NO left-edge
// vertical bars; active button uses blue Accent fill + white text) with spring press feedback.
func PsRadioButtons(a *AppState, options []RadioOption, value string, disabled bool, onChange func(string)) {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.Palette()
	ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(4)).Children(func() {
		for _, item := range options {
			opt := item
			active := opt.Value == value
			bg := p.Surface
			fg := p.TextMuted
			border := p.InputBorder
			if active {
				bg = p.Accent
				fg = p.OnAccent
				border = p.Accent
			}
			btn := ui.ButtonBase().Style(
				s.Height(24),
				s.Padding(0, 8),
				s.Radius(4),
				s.Background(bg),
				s.BorderWidth(1),
				s.BorderColor(border),
				s.Align(s.Center),
				s.Justify(s.Center),
				s.Cursor(s.CursorPointer),
				ColorTransition(reduce),
			)
			if disabled {
				btn.Style(s.Opacity(0.45), s.Cursor(s.CursorDefault))
			} else if !active {
				btn.Style(
					s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)),
					s.Pressed(s.Background(s.Palette.SurfacePressed)),
				)
			}
			if opt.Tooltip != "" {
				btn.Tooltip(opt.Tooltip)
			}
			btn.Children(func() {
				ui.Text(opt.Label).Style(s.FontSize(11), s.SingleLine(true), s.TextColor(fg))
			})
			if !disabled && onChange != nil {
				btn.OnClick(func() {
					if opt.Value != value {
						onChange(opt.Value)
					}
				})
			}
		}
	})
}

// TextFieldOptions configures PsTextField with automatic WS_EX_NOACTIVATE focus handoff
// and optional inline password reveal eye toggle or leading icon.
type TextFieldOptions struct {
	Key           string
	Value         *ui.Signal[string]
	Placeholder   string
	PlaceholderFn func() string
	LeadingIcon   IconName
	Password      bool
	ReadOnly      bool
	Compact       bool
	Width         float32 // 0 => Fill
	OnSubmit      func(string)
	OnChange      func(string)
	OnBlur        func(string)
}

// PsTextField renders a single-line Photoshop input with proper Windows IME & focus handling.
func PsTextField(a *AppState, opts TextFieldOptions) *ui.TextInputElement {
	reveal := ui.NewSignal(false)
	focused := ui.NewSignal(false)

	h := float32(28)
	if opts.Compact {
		h = 24
	}
	wrapAttrs := []s.Attr{
		s.Height(h),
		s.Radius(4),
		s.Padding(0, 8),
		s.Align(s.Center),
		s.Gap(4),
		s.Background(func() s.Color { return a.Palette().InputBg }),
		s.BorderWidth(1),
		s.BorderColor(func() s.Color {
			if focused.Get() {
				return a.Palette().Accent
			}
			return a.Palette().InputBorder
		}),
	}
	if opts.Width > 0 {
		wrapAttrs = append(wrapAttrs, s.Width(opts.Width))
	} else {
		wrapAttrs = append(wrapAttrs, s.Width(s.Fill))
	}

	var inp *ui.TextInputElement
	ui.Row().Style(wrapAttrs...).Children(func() {
		if opts.LeadingIcon != "" {
			if svg := a.Icons.Get(opts.LeadingIcon); svg != nil {
				ui.Icon(svg).Style(
					s.Width(12),
					s.Height(12),
					s.TextColor(func() s.Color { return a.Palette().TextSubtle }),
					s.Shrink(0),
				)
			}
		}
		inp = ui.TextInput(opts.Value).
			ReadOnly(opts.ReadOnly)
		if opts.PlaceholderFn != nil {
			inp.Placeholder(opts.PlaceholderFn)
		} else if opts.Placeholder != "" {
			inp.Placeholder(opts.Placeholder)
		}
		if opts.Key != "" {
			inp.Key(opts.Key)
		}
		if opts.Password {
			inp.Password(func() bool { return !reveal.Get() })
		}
		inp.Style(
			s.Grow(1),
			s.MinWidth(0),
			s.Height(h-2),
			s.FontSize(12),
			s.TextColor(func() s.Color { return a.Palette().Text }),
			s.PlaceholderColor(func() s.Color { return a.Palette().Placeholder }),
			s.Background(s.Transparent),
			s.BorderWidth(0),
			s.BorderColor(s.Transparent),
			s.Padding(0),
		)
		inp.OnFocus(func(on bool) {
			focused.Set(on)
			a.OnTextInputFocusChange(on)
			if !on && opts.OnBlur != nil {
				opts.OnBlur(opts.Value.Peek())
			}
		})
		inp.OnPointer(func(ev ui.PointerEvent) {
			if ev.Kind == ui.PointerPress {
				a.ActivateTextInput()
			}
		})
		inp.OnTextKey(func(k ui.TextKey) bool {
			if k.Key == ui.KeyEscape && k.Mods == 0 {
				a.RestorePhotoshopFocus()
				return true
			}
			return false
		})
		if opts.OnSubmit != nil {
			onSub := opts.OnSubmit
			inp.OnSubmit(func() {
				if inp.Composing() {
					return
				}
				onSub(opts.Value.Peek())
			})
		}
		if opts.OnChange != nil {
			onCh := opts.OnChange
			inp.OnChange(func() {
				onCh(opts.Value.Peek())
			})
		}
		if opts.Password {
			ui.Dynamic(func() {
				eyeIcon := IconEye
				if reveal.Get() {
					eyeIcon = IconEyeOff
				}
				PsIconButton(a, eyeIcon, "", 20, false, func() {
					reveal.Set(!reveal.Peek())
				})
			})
		}
	})
	return inp
}

// PsSliderField renders a compact Photoshop slider with inline editable numeric value.
func PsSliderField(a *AppState, label string, value, minV, maxV, step float64, suffix string, disabled bool, onChange func(float64)) {
	p := a.Palette()
	if maxV <= minV {
		maxV = minV + 1
	}
	if step <= 0 {
		step = 1
	}
	valSig := ui.NewSignal(value)
	editing := ui.NewSignal(false)
	editText := ui.NewSignal(formatSliderNum(value, step))

	clampStep := func(v float64) float64 {
		if v < minV {
			v = minV
		}
		if v > maxV {
			v = maxV
		}
		snapped := minV + math.Round((v-minV)/step)*step
		// Trim IEEE-754 rounding noise (e.g. 0.15000000000000013 -> 0.15).
		snapped = math.Round(snapped*1e6) / 1e6
		if snapped < minV {
			snapped = minV
		}
		if snapped > maxV {
			snapped = maxV
		}
		if snapped == 0 {
			snapped = 0
		}
		return snapped
	}

	var dragging bool
	var dragDirty bool
	lastCommitted := clampStep(value)

	commitChange := func(v float64) {
		v = clampStep(v)
		if v != valSig.Peek() {
			valSig.Set(v)
		}
		if onChange != nil && math.Abs(v-lastCommitted) > 1e-9 {
			lastCommitted = v
			onChange(v)
		}
	}

	ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
		if label != "" {
			ui.Text(label).Style(s.FontSize(12), s.TextColor(p.TextMuted), s.Shrink(0))
		}
		sl := ui.SliderBase(valSig, minV, maxV).Style(
			s.Grow(1),
			s.MinWidth(60),
			s.Height(22),
			s.Cursor(s.CursorPointer),
		)
		if !disabled {
			// Defer parent state commits until pointer release so parent ui.Dynamic
			// rebuilds never tear down the active slider mid-drag.
			sl.OnPointer(func(ev ui.PointerEvent) {
				if ev.Button != 0 {
					return
				}
				switch ev.Kind {
				case ui.PointerPress:
					dragging = true
					dragDirty = false
				case ui.PointerRelease, ui.PointerCancel:
					if dragging {
						dragging = false
						if dragDirty || math.Abs(valSig.Peek()-lastCommitted) > 1e-9 {
							dragDirty = false
							commitChange(valSig.Peek())
						}
					}
				}
			})
			sl.OnChange(func() {
				v := clampStep(valSig.Peek())
				if v != valSig.Peek() {
					valSig.Set(v)
				}
				if dragging {
					dragDirty = true
					return
				}
				commitChange(v)
			})
		}
		sl.Draw(func(pt *ui.Painter, r ui.Rect) {
			pp := a.PalettePeek()
			pad := float32(6)
			w := max(r.W-2*pad, 1)
			ratio := float32((valSig.Peek() - minV) / (maxV - minV))
			if ratio < 0 {
				ratio = 0
			} else if ratio > 1 {
				ratio = 1
			}
			ty := r.Y + (r.H-3)/2
			pt.Fill(ui.Rect{X: r.X + pad, Y: ty, W: w, H: 3}, pp.InputBorder, 1.5)
			if ratio > 0 {
				pt.Fill(ui.Rect{X: r.X + pad, Y: ty, W: w * ratio, H: 3}, pp.Accent, 1.5)
			}
			cx := r.X + pad + w*ratio
			d := float32(11)
			pt.Fill(ui.Rect{X: cx - d/2, Y: r.Y + (r.H-d)/2, W: d, H: d}, pp.Text, d/2)
		})
		ui.Effect(func() {
			_ = valSig.Get()
			_ = a.Theme.Get()
			sl.Repaint()
		})

		ui.Show(editing.Get, func() {
			commit := func() {
				editing.Set(false)
				raw := strings.TrimSpace(strings.TrimSuffix(editText.Peek(), suffix))
				if parsed, err := strconv.ParseFloat(raw, 64); err == nil {
					commitChange(parsed)
				}
			}
			PsTextField(a, TextFieldOptions{
				Value:   editText,
				Compact: true,
				Width:   56,
				OnSubmit: func(string) {
					commit()
					a.RestorePhotoshopFocus()
				},
				OnBlur: func(string) {
					if editing.Peek() {
						commit()
					}
				},
			})
		}, func() {
			btn := ui.ButtonBase().Style(
				s.MinWidth(44),
				s.Height(22),
				s.Padding(0, 6),
				s.Radius(3),
				s.Background(func() s.Color { return a.Palette().InputBg }),
				s.BorderWidth(1),
				s.BorderColor(func() s.Color { return a.Palette().InputBorder }),
				s.Align(s.Center),
				s.Justify(s.End),
				s.Cursor(s.CursorPointer),
			)
			btn.Children(func() {
				ui.Text(func() string {
					return formatSliderNum(valSig.Get(), step) + suffix
				}).Style(s.FontSize(11), s.SingleLine(true), s.TextColor(func() s.Color { return a.Palette().Text }))
			})
			if !disabled {
				btn.OnClick(func() {
					editText.Set(formatSliderNum(valSig.Peek(), step))
					editing.Set(true)
					a.ActivateTextInput()
				})
			}
		})
	})
}

func formatSliderNum(v, step float64) string {
	if step >= 1 && math.Abs(v-math.Round(v)) < 1e-6 {
		return strconv.FormatInt(int64(math.Round(v)), 10)
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}

// SelectOption describes one choice in PsSelect (supports grouped provider sections).
type SelectOption struct {
	Value      string
	Label      string
	Group      string
	ProviderID string
	Tooltip    string
	Badge      string
}

// SelectOptions configures PsSelect.
type SelectOptions struct {
	Key                 string
	Value               string
	ValueFn             func() string
	Placeholder         string
	PlaceholderFn       func() string
	Options             []SelectOption
	OptionsFn           func() []SelectOption
	Searchable          bool
	SearchPlaceholder   string
	SearchPlaceholderFn func() string
	ShowGroupPills      bool
	Disabled            bool
	DisabledFn          func() bool
	OnOpen              func()
	OnChange            func(value string)
}

// PsSelect renders a Photoshop dropdown selector with a floating overlay popover
// (never pushing surrounding layout), optional search bar, provider filter pills,
// official brand icons, click-outside / Escape dismissal, and clean trigger toggle.
// When ValueFn / OptionsFn are supplied on a stably mounted PsSelect, live option
// updates reflect immediately without closing the popover or losing search/scroll.
func PsSelect(a *AppState, opts SelectOptions) {
	c := ui.Current()
	reduce := c.Preferences().ReduceMotion

	curOptions := func() []SelectOption {
		if opts.OptionsFn != nil {
			return opts.OptionsFn()
		}
		return opts.Options
	}
	curValue := func() string {
		if opts.ValueFn != nil {
			return opts.ValueFn()
		}
		return opts.Value
	}
	curPlaceholder := func() string {
		if opts.PlaceholderFn != nil {
			return opts.PlaceholderFn()
		}
		return opts.Placeholder
	}
	curSearchPlaceholder := func() string {
		if opts.SearchPlaceholderFn != nil {
			return opts.SearchPlaceholderFn()
		}
		if opts.SearchPlaceholder != "" {
			return opts.SearchPlaceholder
		}
		return a.T("placeholder_search_model")
	}
	isDisabled := func() bool {
		if opts.DisabledFn != nil {
			return opts.DisabledFn()
		}
		return opts.Disabled
	}

	open := ui.NewSignal(false)
	query := ui.NewSignal("")
	activeGroup := ui.NewSignal("")
	var listScrollState *SmoothScroll
	if opts.Key != "" {
		listScrollState = SmoothScrollFor("select-list-" + opts.Key)
	} else {
		listScrollState = &SmoothScroll{State: ui.NewScrollState()}
	}

	ui.Watch(open.Get, func(isOpen, prev bool) {
		if isOpen && !prev {
			if opts.OnOpen != nil {
				opts.OnOpen()
			}
			return
		}
		if !isOpen {
			if query.Peek() != "" {
				query.Set("")
			}
			if activeGroup.Peek() != "" {
				activeGroup.Set("")
			}
			if listScrollState != nil && listScrollState.State != nil {
				listScrollState.State.ScrollTo(0, 0)
			}
		}
	})

	staticDisabled := opts.Disabled && opts.DisabledFn == nil

	trig := ui.ButtonBase().Style(
		s.Width(s.Fill),
		s.Height(28),
		s.Padding(0, 8),
		s.Radius(4),
		s.Background(func() s.Color { return a.Palette().InputBg }),
		s.BorderWidth(1),
		s.BorderColor(func() s.Color {
			if open.Get() {
				return a.Palette().Accent
			}
			return a.Palette().InputBorder
		}),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(6),
		s.Opacity(func() float32 {
			if isDisabled() {
				return 0.45
			}
			return 1
		}),
		s.Cursor(func() s.CursorShape {
			if isDisabled() {
				return s.CursorDefault
			}
			return s.CursorPointer
		}),
		s.Hover(s.BorderColor(s.Palette.BorderStrong)),
		ColorTransition(reduce),
	)
	if opts.Key != "" {
		trig.Key(opts.Key)
	}
	if opts.OptionsFn == nil && opts.ValueFn == nil {
		for _, o := range opts.Options {
			if o.Value == opts.Value && o.Tooltip != "" {
				trig.Tooltip(o.Tooltip)
				break
			}
		}
	}
	if !staticDisabled {
		trig.OnClick(func() {
			if isDisabled() {
				return
			}
			open.Set(!open.Peek())
		})
	}
	chevDeg := ui.AnimateTo(func() float32 {
		if open.Get() {
			return 180
		}
		return 0
	}, ReduceAnim(reduce, SwitchSpring))
	trig.Children(func() {
		ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(6)).Children(func() {
			ui.Dynamic(func() {
				pal := a.Palette()
				val := curValue()
				options := curOptions()
				selectedLabel := curPlaceholder()
				selectedProvider := ""
				selectedBadge := ""
				for _, o := range options {
					if o.Value == val {
						selectedLabel = o.Label
						selectedProvider = o.ProviderID
						selectedBadge = o.Badge
						break
					}
				}
				if selectedLabel == "" {
					selectedLabel = val
				}
				if selectedProvider != "" {
					if svg := a.Icons.ProviderIcon(selectedProvider, pal.Dark); svg != nil {
						ui.Image(svg).Style(s.Width(14), s.Height(14), s.Shrink(0))
					}
				}
				ui.Text(selectedLabel).Style(
					s.Grow(1),
					s.MinWidth(0),
					s.FontSize(12),
					s.SingleLine(true),
					s.TextColor(pal.Text),
				)
				if selectedBadge != "" {
					ui.Text(selectedBadge).Style(
						s.FontSize(10),
						s.SingleLine(true),
						s.TextColor(pal.Warning),
						s.Shrink(0),
					)
				}
			})
		})
		if svg := a.Icons.Get(IconChevronDown); svg != nil {
			ui.Icon(svg).Style(
				s.Width(12),
				s.Height(12),
				s.TextColor(func() s.Color { return a.Palette().TextSubtle }),
				s.Shrink(0),
				ui.LivePose(func() s.Transform {
					return s.Transform{Rotate: chevDeg.Get()}
				}),
			)
		}
	})

	if staticDisabled {
		return
	}

	ui.Popover(trig, open, func(panel ui.Element) {
		pp := a.PalettePeek()
		panel.Style(
			s.Padding(0),
			s.MaxHeight(280),
			s.Radius(6),
			s.Background(pp.MenuBg),
			s.BorderWidth(1),
			s.BorderColor(pp.InputBorderHover),
			s.Shadow(FloatingShadowLayers(pp)),
			s.Overflow(s.Clip),
			PopoverTransition(reduce),
		)

		ui.Column().Style(s.Width(s.Fill), s.MaxHeight(278)).Children(func() {
			if opts.ShowGroupPills {
				ui.Dynamic(func() {
					options := curOptions()
					var groups []string
					seenGroup := map[string]bool{}
					for _, o := range options {
						if o.Group != "" && !seenGroup[o.Group] {
							seenGroup[o.Group] = true
							groups = append(groups, o.Group)
						}
					}
					if len(groups) <= 1 {
						if activeGroup.Peek() != "" {
							a.PostUI(func() { activeGroup.Set("") })
						}
						return
					}
					curG := activeGroup.Get()
					if curG != "" && !seenGroup[curG] {
						a.PostUI(func() { activeGroup.Set("") })
						curG = ""
					}
					pal := a.Palette()
					ui.Row().Style(
						s.Width(s.Fill),
						s.Wrap(true),
						s.Gap(4),
						s.Padding(6),
						s.BorderWidth(0, 0, 1, 0),
						s.BorderColor(pal.Divider),
						s.Shrink(0),
					).Children(func() {
						renderPill := func(gVal, label string) {
							isAct := curG == gVal
							bg := pal.Surface
							fg := pal.TextMuted
							border := pal.Border
							if isAct {
								bg = pal.Accent
								fg = pal.OnAccent
								border = pal.Accent
							}
							pill := ui.ButtonBase().Style(
								s.Height(21),
								s.Padding(0, 7),
								s.Radius(3),
								s.Background(bg),
								s.BorderWidth(1),
								s.BorderColor(border),
								s.Cursor(s.CursorPointer),
							)
							pill.Children(func() {
								ui.Text(label).Style(s.FontSize(11), s.SingleLine(true), s.TextColor(fg))
							})
							pill.OnClick(func() { activeGroup.Set(gVal) })
						}
						renderPill("", a.T("option_all"))
						for _, g := range groups {
							renderPill(g, g)
						}
					})
				})
			}

			if opts.Searchable {
				ui.Row().Style(
					s.Width(s.Fill),
					s.Padding(5, 6),
					s.BorderWidth(0, 0, 1, 0),
					s.BorderColor(func() s.Color { return a.Palette().Divider }),
					s.Align(s.Center),
					s.Gap(5),
					s.Shrink(0),
				).Children(func() {
					if svg := a.Icons.Get(IconSearch); svg != nil {
						ui.Icon(svg).Style(s.Width(12), s.Height(12), s.TextColor(func() s.Color { return a.Palette().TextSubtle }), s.Shrink(0))
					}
					PsTextField(a, TextFieldOptions{
						Value:         query,
						PlaceholderFn: curSearchPlaceholder,
						Compact:       true,
					})
				})
			}

			listScroll := ui.ScrollView().Style(
				s.Width(s.Fill),
				s.MaxHeight(220),
				s.Padding(4),
				s.Gap(1),
			)
			listScrollState.Attach(listScroll, reduce)
			listScroll.Children(func() {
				ui.Dynamic(func() {
					pal := a.Palette()
					options := curOptions()
					val := curValue()
					q := strings.ToLower(strings.TrimSpace(query.Get()))
					grpFilter := activeGroup.Get()
					lastGroup := ""
					shown := 0
					for _, item := range options {
						opt := item
						if grpFilter != "" && opt.Group != grpFilter {
							continue
						}
						if q != "" &&
							!strings.Contains(strings.ToLower(opt.Label), q) &&
							!strings.Contains(strings.ToLower(opt.Group), q) &&
							!strings.Contains(strings.ToLower(opt.Value), q) {
							continue
						}
						if opt.Group != "" && opt.Group != lastGroup {
							lastGroup = opt.Group
							ui.Row().Style(
								s.Width(s.Fill),
								s.Padding(5, 6, 3, 6),
								s.Align(s.Center),
								s.Gap(5),
							).Children(func() {
								if opt.ProviderID != "" {
									if svg := a.Icons.ProviderIcon(opt.ProviderID, pal.Dark); svg != nil {
										ui.Image(svg).Style(s.Width(12), s.Height(12), s.Shrink(0))
									}
								}
								ui.Text(opt.Group).Style(
									s.FontSize(11),
									s.FontWeight(s.Medium),
									s.TextColor(pal.TextSubtle),
								)
							})
						}
						shown++
						selected := opt.Value == val
						rowBg := s.Transparent
						if selected {
							rowBg = pal.AccentSoft
						}
						row := ui.Row().Key(opt.Value).Style(
							s.Width(s.Fill),
							s.MinHeight(26),
							s.Shrink(0),
							s.Padding(3, 8),
							s.Radius(4),
							s.Align(s.Center),
							s.Justify(s.SpaceBetween),
							s.Gap(6),
							s.Background(rowBg),
							s.Cursor(s.CursorPointer),
							s.Hover(s.Background(s.Palette.SurfaceHover)),
							ColorTransition(reduce),
						)
						if opt.Tooltip != "" {
							row.Tooltip(opt.Tooltip)
						}
						row.Children(func() {
							ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(6)).Children(func() {
								if opt.Group == "" && opt.ProviderID != "" {
									if svg := a.Icons.ProviderIcon(opt.ProviderID, pal.Dark); svg != nil {
										ui.Image(svg).Style(s.Width(13), s.Height(13), s.Shrink(0))
									}
								}
								ui.Text(opt.Label).Style(
									s.Grow(1),
									s.MinWidth(0),
									s.FontSize(12),
									s.SingleLine(true),
									s.TextColor(pal.Text),
								)
							})
							if opt.Badge != "" {
								ui.Text(opt.Badge).Style(s.FontSize(10), s.TextColor(pal.TextSubtle), s.Shrink(0))
							}
							if selected {
								if svg := a.Icons.Get(IconCheck); svg != nil {
									ui.Icon(svg).Style(s.Width(12), s.Height(12), s.TextColor(pal.Accent), s.Shrink(0))
								}
							}
						})
						row.OnClick(func() {
							open.Set(false)
							a.RestorePhotoshopFocus()
							if opts.OnChange != nil && opt.Value != curValue() {
								opts.OnChange(opt.Value)
							}
						})
					}
					if shown == 0 {
						ui.Text(a.T("empty_search_results")).Style(
							s.Padding(10, 8),
							s.FontSize(11),
							s.TextColor(pal.TextSubtle),
						)
					}
				})
			})
		})
	}, ui.Placement{
		Side:       ui.SideBottom,
		Align:      s.Start,
		Offset:     4,
		EdgeMargin: FloatingMargin + 4,
		MatchWidth: true,
	})
}

// PsImageThumb renders a cached async GPU bitmap/SVG thumbnail cleanly inside (w x h)
// with dark checker/surface fallback while decoding.
func PsImageThumb(a *AppState, rawURI string, maxEdge int, w, h float32, fit ui.Fit) {
	box := ui.Box().Style(
		s.Width(w),
		s.Height(h),
		s.Radius(4),
		s.Overflow(s.Clip),
		s.Background(func() s.Color { return a.Palette().Surface }),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Shrink(0),
	)
	box.Children(func() {
		ui.Dynamic(func() {
			_ = a.ImageTick.Get()
			p := a.Palette()
			entry, loading := a.Images.Lookup(rawURI, maxEdge)
			switch {
			case entry != nil && entry.Bitmap != nil:
				ui.Image(entry.Bitmap).Fit(fit).Style(s.Width(w), s.Height(h))
			case entry != nil && entry.SVG != nil:
				ui.Image(entry.SVG).Fit(ui.Contain).Style(s.Width(w-6), s.Height(h-6))
			case loading:
				PsSpinner(14, p.TextSubtle)
			default:
				if svg := a.Icons.Get(IconImage); svg != nil {
					ui.Icon(svg).Style(s.Width(16), s.Height(16), s.TextColor(p.TextSubtle))
				}
			}
		})
	})
}

// PsToastHost renders transient bottom floating notice pills strictly inside the panel card.
func PsToastHost(a *AppState) {
	ui.Dynamic(func() {
		toasts := a.Toasts.Get()
		if len(toasts) == 0 {
			return
		}
		p := a.Palette()
		ui.Column().Style(
			s.Position(s.Absolute),
			s.Left(10),
			s.Right(10),
			s.Bottom(12),
			s.Align(s.Center),
			s.Gap(5),
			s.ZIndex(90),
		).PassThrough(true).Children(func() {
			for _, item := range toasts {
				tItem := item
				icon := IconInfo
				tone := p.TextMuted
				border := p.InputBorderHover
				switch tItem.Tone {
				case "success":
					icon = IconCheck
					tone = p.Success
					border = p.Success.Alpha(0.55)
				case "error":
					icon = IconAlertTriangle
					tone = p.DangerText
					border = p.Danger.Alpha(0.60)
				}
				c := ui.Current()
				reduce := c != nil && c.Preferences().ReduceMotion
				pill := ui.Row().Key(tItem.ID).Style(
					s.MaxWidth(320),
					s.Padding(6, 10),
					s.Radius(6),
					s.Gap(6),
					s.Align(s.Center),
					s.Background(p.MenuBg),
					s.BorderWidth(1),
					s.BorderColor(border),
					s.Shadow(FloatingShadowLayers(p)),
					ToastTransition(reduce),
				)
				pill.Children(func() {
					if svg := a.Icons.Get(icon); svg != nil {
						ui.Icon(svg).Style(s.Width(13), s.Height(13), s.TextColor(tone), s.Shrink(0))
					}
					ui.Text(tItem.Message).Style(
						s.Grow(1),
						s.MinWidth(0),
						s.FontSize(11),
						s.TextColor(p.Text),
					)
					PsIconButton(a, IconX, "", 18, false, func() {
						a.DismissToast(tItem.ID)
					})
				})
			}
		})
	})
}

// PsModalBackdrop renders an in-card dimmed modal overlay respecting rounded panel corners
// with smooth FadeTransition backdrop + DialogTransition spring pop-in/out.
func PsModalBackdrop(a *AppState, onDismiss func(), content func()) {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.Palette()
	backdrop := ui.Box().Style(
		s.Position(s.Absolute),
		s.Insets(0),
		s.Radius(PanelRadius),
		s.Background(s.RGBA(0, 0, 0, 0.48)),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Padding(16),
		s.ZIndex(80),
		FadeTransition(reduce),
	)
	if onDismiss != nil {
		backdrop.OnClick(onDismiss)
	}
	backdrop.Children(func() {
		card := ui.Column().Style(
			s.Width(s.Fill),
			s.MaxWidth(310),
			s.Padding(14),
			s.Gap(10),
			s.Radius(8),
			s.Background(p.MenuBg),
			s.BorderWidth(1),
			s.BorderColor(p.InputBorderHover),
			s.Shadow(FloatingShadowLayers(p)),
			DialogTransition(reduce),
		)
		card.OnClick(func() {}) // stop propagation to backdrop
		card.Children(content)
	})
}

// FormatCompactCount returns a short label for badge counters.
func FormatCompactCount(n int) string {
	if n > 99 {
		return "99+"
	}
	return fmt.Sprintf("%d", n)
}
