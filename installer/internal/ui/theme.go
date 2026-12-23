package ui

import (
	"bytes"
	"image/png"
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
)

const (
	// Shared by the top tab bar and the native Windows titlebar buttons (- □ ×).
	TopBarHeight = 48
	FooterHeight = 50
)

// Neutral near-black palette shared with the product website. Blue marks interactive
// controls only, green means ready, amber means attention; the cyan brand color stays on the logo.
var (
	ColHeaderFooter  = s.Hex("#0C0C0D")
	ColCanvas        = s.Hex("#090909")
	ColCard          = s.Hex("#141415")
	ColCardHover     = s.Hex("#1C1C1E")
	ColCardSelected  = s.Hex("#112033")
	ColCardSelBorder = s.Hex("#1473E6")
	ColInput         = s.Hex("#0F0F10")
	ColBorder        = s.Hex("#242426")
	ColBorderStrong  = s.Hex("#38383B")
	ColDivider       = s.Hex("#1F1F21")
	ColWindowOutline = s.Hex("#303033")

	ColText       = s.Hex("#F4F4F5")
	ColTextMuted  = s.Hex("#A2A2AB")
	ColTextSubtle = s.Hex("#85858E")

	ColBrand         = s.Hex("#09A8F7")
	ColAccent        = s.Hex("#1473E6")
	ColAccentHover   = s.Hex("#0D66D0")
	ColAccentPressed = s.Hex("#0B58B4")
	ColOnAccent      = s.Hex("#FFFFFF")
	ColLink          = s.Hex("#5AA9FF")

	ColSuccess       = s.Hex("#6FCF97")
	ColWarning       = s.Hex("#F2BB55")
	ColWarningText   = s.Hex("#F2BB55")
	ColDanger        = s.Hex("#DC5A5E")
	ColDangerHover   = s.Hex("#E4686C")
	ColDangerPressed = s.Hex("#C3494D")
	ColDangerText    = s.Hex("#F08C90")

	ColSubtleFill = s.RGBA(255, 255, 255, 0.06)
	ColDangerBg   = s.RGBA(220, 90, 94, 0.14)
)

// BuildDarkTheme builds the calm low-glare dark MyGo theme.
func BuildDarkTheme() *mui.Theme {
	t := mui.DarkTheme()
	t.Dark = true
	t.Background = ColCanvas
	t.Surface = ColCard
	t.SurfaceHover = ColCardHover
	t.SurfacePressed = ColInput
	t.Border = ColBorder
	t.BorderStrong = ColBorderStrong
	t.Text = ColText
	t.TextMuted = ColTextMuted
	t.Accent = ColAccent
	t.AccentHover = ColAccentHover
	t.AccentPressed = ColAccentPressed
	t.AccentText = ColOnAccent
	t.Danger = ColDanger
	t.Warning = ColWarning
	t.Success = ColSuccess
	t.Radius = 8
	t.FontSize = 12
	t.Spacing = 4
	t.TooltipDelay = 300 * time.Millisecond
	return t
}

// Standardized layout, typography, and control styles (4px grid, 3-tier type scale).
var (
	StTitle   = s.Of(s.FontSize(14), s.FontWeight(s.Semibold), s.TextColor(ColText))
	StSection = s.Of(s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(ColText))
	StBody    = s.Of(s.FontSize(12), s.TextColor(ColText))
	StMuted   = s.Of(s.FontSize(12), s.TextColor(ColTextMuted))
	StMeta    = s.Of(s.FontSize(11), s.TextColor(ColTextSubtle))
	StPath    = s.Of(s.FontSize(11), s.TextColor(ColTextSubtle), s.NoWrap(true))

	StModuleHeaderBase = s.Of(
		s.Width(s.Fill),
		s.Height(TopBarHeight),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(12),
		s.Background(ColHeaderFooter),
		s.BorderWidth(0, 0, 1, 0),
		s.BorderColor(ColDivider),
	)
	StModuleFooter = s.Of(
		s.Width(s.Fill),
		s.Height(FooterHeight),
		s.Padding(0, 22),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(12),
		s.Background(ColHeaderFooter),
		s.BorderWidth(1, 0, 0, 0),
		s.BorderColor(ColDivider),
	)
	StBodyPad = s.Of(
		s.Width(s.Fill),
		s.Padding(18, 22),
		s.Gap(12),
	)

	StCard = s.Of(
		s.Width(s.Fill),
		s.Padding(12, 14),
		s.Gap(8),
		s.Radius(10),
		s.Background(ColCard),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
		mui.Animate(trSurface),
	)
	StCardSelected = s.Of(
		StCard,
		s.Background(ColCardSelected),
		s.BorderColor(ColCardSelBorder),
	)
	StSubCard = s.Of(
		s.Width(s.Fill),
		s.Padding(9, 12),
		s.Gap(6),
		s.Radius(10),
		s.Background(ColInput),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
	)
	StDropZone = s.Of(
		s.Width(s.Fill),
		s.Padding(11, 14),
		s.Radius(10),
		s.Background(s.Transparent),
		s.BorderWidth(1),
		s.BorderStyle(s.Dashed),
		s.BorderColor(ColBorderStrong),
		mui.Animate(trSurface),
	)
	StDropZoneHot = s.Of(
		StDropZone,
		s.Background(ColCardSelected),
		s.BorderColor(ColAccent),
	)
	StNoticeSubtle = s.Of(
		s.Width(s.Fill),
		s.Padding(9, 12),
		s.Gap(8),
		s.Radius(10),
		s.Background(ColCard),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
	)

	StBtnPrimary = s.Of(
		s.Height(30),
		s.Padding(0, 16),
		s.Radius(9),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColAccent),
		s.TextColor(ColOnAccent),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColAccentHover)),
		s.Pressed(s.Background(ColAccentPressed)),
		s.Disabled(
			s.Background(s.Hex("#2A2A2C")),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnSecondary = s.Of(
		s.Height(28),
		s.Padding(0, 11),
		s.Radius(6),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColCard),
		s.TextColor(ColText),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardHover)),
		s.Disabled(
			s.Background(ColCard),
			s.BorderColor(ColBorder),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnGhost = s.Of(
		s.Height(26),
		s.Padding(0, 9),
		s.Radius(5),
		s.FontSize(11),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSubtleFill), s.TextColor(ColText)),
		s.Disabled(
			s.Background(s.Transparent),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnPillSecondary = s.Of(
		s.Height(30),
		s.Padding(0, 14),
		s.Radius(9),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColCard),
		s.TextColor(ColText),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardHover)),
		s.Disabled(
			s.Background(ColCard),
			s.BorderColor(ColBorder),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnCardPrimary = s.Of(
		s.Height(26),
		s.Padding(0, 11),
		s.Radius(5),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColAccent),
		s.TextColor(ColOnAccent),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColAccentHover)),
		s.Pressed(s.Background(ColAccentPressed)),
		s.Disabled(
			s.Background(s.Hex("#2A2A2C")),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnCardSecondary = s.Of(
		s.Height(26),
		s.Padding(0, 10),
		s.Radius(5),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColCard),
		s.TextColor(ColText),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardHover)),
		s.Disabled(
			s.Background(ColCard),
			s.BorderColor(ColBorder),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnCardDangerSecondary = s.Of(
		s.Height(26),
		s.Padding(0, 10),
		s.Radius(5),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColCard),
		s.TextColor(ColTextMuted),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColDangerBg), s.BorderColor(s.RGBA(220, 90, 94, 0.4)), s.TextColor(ColDangerText)),
		s.Disabled(
			s.Background(ColCard),
			s.BorderColor(ColBorder),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnDangerGhost = s.Of(
		s.Height(26),
		s.Padding(0, 9),
		s.Radius(4),
		s.FontSize(12),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColDangerBg), s.TextColor(ColDangerText)),
		s.Disabled(
			s.Background(s.Transparent),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnInlineSecondary = s.Of(
		s.Height(22),
		s.Padding(0, 8),
		s.Radius(5),
		s.FontSize(11),
		s.FontWeight(s.Medium),
		s.NoWrap(true),
		s.Background(ColCard),
		s.TextColor(ColText),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardHover)),
		s.Disabled(
			s.Background(ColCard),
			s.BorderColor(ColBorder),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnInlineDanger = s.Of(
		s.Height(22),
		s.Padding(0, 8),
		s.Radius(5),
		s.FontSize(11),
		s.FontWeight(s.Medium),
		s.NoWrap(true),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColDangerBg), s.TextColor(ColDangerText)),
		s.Disabled(
			s.Background(s.Transparent),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnDangerSolid = s.Of(
		s.Height(30),
		s.Padding(0, 16),
		s.Radius(9),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColDanger),
		s.TextColor(s.Hex("#FFFFFF")),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColDangerHover)),
		s.Pressed(s.Background(ColDangerPressed)),
		s.Disabled(
			s.Background(s.Hex("#362629")),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)

	StBtnIcon = s.Of(
		s.Width(28),
		s.Height(28),
		s.Radius(7),
		s.NoShrink(true),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSubtleFill), s.TextColor(ColText)),
		s.Disabled(s.Background(s.Transparent), s.TextColor(ColTextSubtle), s.Opacity(0.4), s.Cursor(s.CursorDefault)),
		mui.Animate(trControl),
	)
	StBtnIconDanger = s.Of(StBtnIcon, s.Hover(s.Background(ColDangerBg), s.TextColor(ColDangerText)))

	StTopTab = s.Of(
		s.Height(30),
		s.Padding(0, 12),
		s.Radius(8),
		s.Align(s.Center),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.FontSize(13),
		s.NoWrap(true),
		s.Cursor(s.CursorPointer),
		s.Hover(s.TextColor(ColText)),
		mui.Animate(trControl),
	)
	StTopTabActive = s.Of(
		StTopTab,
		s.Background(s.RGBA(255, 255, 255, 0.1)),
		s.TextColor(ColText),
	)
	StTopUtil = s.Of(
		s.Height(30),
		s.Padding(0, 8),
		s.Gap(6),
		s.Radius(8),
		s.Align(s.Center),
		s.FontSize(12),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSubtleFill), s.TextColor(ColText)),
		mui.Animate(trControl),
	)
	StAboutLinkBtn = s.Of(
		s.Height(24),
		s.Padding(0, 9),
		s.Radius(5),
		s.FontSize(11),
		s.Background(ColCard),
		s.TextColor(ColLink),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardHover), s.BorderColor(ColBorderStrong)),
		mui.Animate(trControl),
	)

	StTagMuted = s.Of(s.Padding(1, 6), s.Radius(4), s.FontSize(11), s.Background(ColSubtleFill), s.TextColor(ColTextMuted))
)

var (
	svgBrandMark   *mui.SVG
	svgBrandTile   *mui.SVG
	svgPSTile      *mui.SVG
	svgPS          *mui.SVG
	svgComfy       *mui.SVG
	svgComfyTile   *mui.SVG
	svgModels      *mui.SVG
	svgDownload    *mui.SVG
	svgInfo        *mui.SVG
	svgCopy        *mui.SVG
	svgCheckMark   *mui.SVG
	svgArrowRight  *mui.SVG
	svgPlus        *mui.SVG
	svgCheckCircle *mui.SVG
	svgClose       *mui.SVG
	svgPause       *mui.SVG
	svgPlay        *mui.SVG
	svgRefresh     *mui.SVG
	svgFolder      *mui.SVG
	svgTrash       *mui.SVG
	svgClearDone   *mui.SVG
)

// Official ComfyUI ribbon mark path (viewBox 0 0 24 24, translated & scaled cleanly).
const comfyMarkPath = `M5.485 23.76c-.568 0-1.026-.207-1.325-.598-.307-.402-.387-.964-.22-1.54l.672-2.315a.605.605 0 00-.1-.536.622.622 0 00-.494-.243H2.085c-.568 0-1.026-.207-1.325-.598-.307-.403-.387-.964-.22-1.54l2.31-7.917.255-.87c.343-1.18 1.592-2.14 2.786-2.14h2.313c.276 0 .519-.18.595-.442l.764-2.633C9.906 1.208 11.155.249 12.35.249l4.945-.008h3.62c.568 0 1.027.206 1.325.597.307.402.387.964.22 1.54l-1.035 3.566c-.343 1.178-1.593 2.137-2.787 2.137l-4.956.01H11.37a.618.618 0 00-.594.441l-1.928 6.604a.605.605 0 00.1.537c.118.153.3.243.495.243l3.275-.006h3.61c.568 0 1.026.206 1.325.598.307.402.387.964.22 1.54l-1.036 3.565c-.342 1.179-1.592 2.138-2.786 2.138l-4.957.01h-3.61z`

func init() {
	if raw, err := installerAssets.FS.ReadFile("brand-mark.svg"); err == nil {
		svgBrandMark = mui.MustParseSVG(raw)
	}
	if raw, err := installerAssets.FS.ReadFile("brand-tile.svg"); err == nil {
		svgBrandTile = mui.MustParseSVG(raw)
	}
	if raw, err := installerAssets.FS.ReadFile("ps-tile.svg"); err == nil {
		svgPSTile = mui.MustParseSVG(raw)
	}
	if raw, err := installerAssets.FS.ReadFile("ps-nav.svg"); err == nil {
		svgPS = mui.MustParseSVG(raw)
	}
	svgComfy = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd"><g transform="translate(2.929 2.344) scale(0.8046)"><path fill-rule="evenodd" fill="currentColor" d="` + comfyMarkPath + `"/></g></svg>`))
	svgComfyTile = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 44"><rect x="2" y="2" width="40" height="40" rx="10" fill="#111C28" stroke="#244666" stroke-width="1.4"/><g transform="translate(11.6 10.6) scale(0.95)"><path fill-rule="evenodd" fill="#09A8F7" d="` + comfyMarkPath + `"/></g></svg>`))
	svgModels = strokeIcon(`<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>`)
	svgDownload = strokeIcon(`<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>`)
	svgInfo = strokeIcon(`<circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>`)
	svgCopy = strokeIcon(`<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`)
	svgArrowRight = strokeIcon(`<path d="M5 12h14M13 6l6 6-6 6"/>`)
	svgClose = strokeIcon(`<path d="M6 6l12 12M18 6L6 18"/>`)
	svgPause = strokeIcon(`<path d="M8.5 5v14M15.5 5v14"/>`)
	svgPlay = strokeIcon(`<path d="M7 4.5v15l12-7.5z"/>`)
	svgRefresh = strokeIcon(`<path d="M20 11a8 8 0 0 0-14.3-4L3 9.5"/><path d="M3 4v5.5h5.5"/><path d="M4 13a8 8 0 0 0 14.3 4l2.7-2.5"/><path d="M21 20v-5.5h-5.5"/>`)
	svgFolder = strokeIcon(`<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>`)
	svgTrash = strokeIcon(`<path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v5M14 11v5"/>`)
	svgClearDone = strokeIcon(`<path d="M3 6h11M3 12h7M3 18h7M14 16l2.5 2.5L21.5 13"/>`)
	svgPlus = strokeIcon(`<path d="M12 5v14M5 12h14"/>`)
	svgCheckMark = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`))
	svgCheckCircle = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#173425" stroke="#43B96B" stroke-width="1.3"/><path d="M5 8.2 L7.1 10.3 L11.2 5.9" fill="none" stroke="#43B96B" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`))
}

// renderIconButton draws an icon-only action; label names it for the tooltip and screen readers.
func renderIconButton(icon *mui.SVG, label string, style s.Attr, onClick func()) mui.Element {
	return mui.ButtonBase().Label(label).Tooltip(label).Style(style).OnClick(onClick).Children(func() {
		mui.Icon(icon).Style(s.Width(15), s.Height(15))
	})
}

func strokeIcon(shapes string) *mui.SVG {
	return mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">` + shapes + `</svg>`))
}

// WindowIconPNG rasterizes the embedded brand-tile SVG into a crisp 128x128 PNG
// for the native window and taskbar icon without storing extra binary images.
func WindowIconPNG() []byte {
	if svgBrandTile == nil {
		return nil
	}
	img := svgBrandTile.Image(128, 128, nil)
	if img == nil {
		return nil
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil
	}
	return buf.Bytes()
}

// renderModuleHeader renders a page's title row below the window's top bar.
func renderModuleHeader(title string, actions func()) {
	mui.Row().Style(
		s.Width(s.Fill), s.Height(52), s.Padding(0, 22),
		s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
		s.BorderWidth(0, 0, 1, 0), s.BorderColor(ColDivider),
	).Children(func() {
		mui.Text(title).Style(s.FontSize(16), s.FontWeight(s.Semibold), s.TextColor(ColText))
		if actions != nil {
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(actions)
		}
	})
}

func renderDot(col s.Color) {
	mui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(col))
}

func renderStatusInline(col s.Color, label string) {
	mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
		renderDot(col)
		mui.Text(label).Style(s.FontSize(11), s.TextColor(ColTextMuted))
	})
}

func renderDivider() {
	mui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(ColDivider))
}
