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
	// Unified top bar height shared by sidebar brand header, right module header,
	// and native Windows titlebar buttons (- □ ×) so the horizontal seam aligns cleanly.
	TopBarHeight = 48
	FooterHeight = 50
)

// Calm, low-glare deep dark palette tailored for Photoshop Edition.
var (
	ColRail          = s.Hex("#141418")
	ColHeaderFooter  = s.Hex("#16161B")
	ColCanvas        = s.Hex("#19191F")
	ColCard          = s.Hex("#202028")
	ColCardHover     = s.Hex("#262630")
	ColCardSelected  = s.Hex("#212530")
	ColCardSelBorder = s.Hex("#2F5585")
	ColInput         = s.Hex("#131318")
	ColBorder        = s.Hex("#272730")
	ColBorderStrong  = s.Hex("#343440")
	ColDivider       = s.Hex("#22222A")

	ColText       = s.Hex("#DCDCE3")
	ColTextMuted  = s.Hex("#8E8E9B")
	ColTextSubtle = s.Hex("#646472")

	ColBrand         = s.Hex("#09A8F7")
	ColAccent        = s.Hex("#1473E6")
	ColAccentHover   = s.Hex("#1D7EF2")
	ColAccentPressed = s.Hex("#0F62C9")
	ColLink          = s.Hex("#5DA9F6")

	ColSuccess     = s.Hex("#43B96B")
	ColWarning     = s.Hex("#D69A38")
	ColWarningText = s.Hex("#DFB161")
	ColDanger      = s.Hex("#DC5A5E")
	ColDangerText  = s.Hex("#E58084")

	ColSubtleFill = s.RGBA(255, 255, 255, 0.04)
	ColDangerBg   = s.RGBA(220, 90, 94, 0.12)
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
	t.AccentText = s.Hex("#F5F7FA")
	t.Danger = ColDanger
	t.Warning = ColWarning
	t.Success = ColSuccess
	t.Radius = 6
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

	StRail = s.Of(
		s.Width(196),
		s.Height(s.Fill),
		s.Background(ColRail),
		s.BorderWidth(0, 1, 0, 0),
		s.BorderColor(ColDivider),
	)
	StRailBrandHeader = s.Of(
		s.Width(s.Fill),
		s.Height(TopBarHeight),
		s.Padding(0, 14),
		s.Align(s.Center),
		s.Gap(10),
		s.BorderWidth(0, 0, 1, 0),
		s.BorderColor(ColDivider),
	)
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
		s.Radius(6),
		s.Background(ColCard),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
	)
	StCardSelected = s.Of(
		StCard,
		s.Background(ColCardSelected),
		s.BorderColor(ColCardSelBorder),
	)
	StCardDisabled = s.Of(
		StCard,
		s.Background(ColHeaderFooter),
		s.Opacity(0.55),
	)
	StSubCard = s.Of(
		s.Width(s.Fill),
		s.Padding(9, 12),
		s.Gap(6),
		s.Radius(6),
		s.Background(ColInput),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
	)
	StDropZone = s.Of(
		s.Width(s.Fill),
		s.Padding(11, 14),
		s.Radius(6),
		s.Background(s.Transparent),
		s.BorderWidth(1),
		s.BorderStyle(s.Dashed),
		s.BorderColor(ColBorderStrong),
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
		s.Radius(6),
		s.Background(ColCard),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
	)

	StBtnPrimary = s.Of(
		s.Height(30),
		s.Padding(0, 16),
		s.Radius(15),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColAccent),
		s.TextColor(s.Hex("#F5F7FA")),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColAccentHover)),
		s.Pressed(s.Background(ColAccentPressed)),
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
	)
	StBtnPillSecondary = s.Of(
		s.Height(30),
		s.Padding(0, 14),
		s.Radius(15),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColCard),
		s.TextColor(ColText),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardHover)),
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
	)
	StBtnDangerSolid = s.Of(
		s.Height(30),
		s.Padding(0, 16),
		s.Radius(15),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColDanger),
		s.TextColor(s.Hex("#FFFFFF")),
		s.Cursor(s.CursorPointer),
	)

	StNavItem = s.Of(
		s.Width(s.Fill),
		s.Height(34),
		s.Padding(0, 10),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(8),
		s.Radius(6),
		s.Background(s.Transparent),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSubtleFill)),
	)
	StNavItemActive = s.Of(
		StNavItem,
		s.Background(ColCard),
	)

	StTagMuted = s.Of(s.Padding(1, 6), s.Radius(4), s.FontSize(11), s.Background(ColSubtleFill), s.TextColor(ColTextMuted))
)

var (
	svgBrandMark         *mui.SVG
	svgBrandTile         *mui.SVG
	svgPSTile            *mui.SVG
	svgPS                *mui.SVG
	svgComfy             *mui.SVG
	svgModels            *mui.SVG
	svgDownload          *mui.SVG
	svgOnboardDualEngine *mui.SVG
	svgOnboardPortable   *mui.SVG
)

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
	svgComfy = strokeIcon(`<rect x="3" y="4" width="7" height="6" rx="1.5"/><rect x="14" y="14" width="7" height="6" rx="1.5"/><rect x="14" y="4" width="7" height="6" rx="1.5"/><path d="M10 7h4M10 7c2 0 2 10 4 10"/>`)
	svgModels = strokeIcon(`<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>`)
	svgDownload = strokeIcon(`<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>`)
	svgOnboardDualEngine = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 44"><rect x="3" y="3" width="38" height="38" rx="9" fill="#131B26" stroke="#263B52" stroke-width="1.2"/><path d="M13 20.5h7.8a2.7 2.7 0 0 0 .3-5.4 4.1 4.1 0 0 0-7.7-1.1 3.1 3.1 0 0 0-.4 6.5Z" fill="none" stroke="#5DA9F6" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><rect x="21.5" y="23.5" width="11" height="8" rx="2" fill="#0E2A3F" stroke="#09A8F7" stroke-width="1.5"/><circle cx="25" cy="27.5" r="1.2" fill="#09A8F7"/><circle cx="29" cy="27.5" r="1.2" fill="#43B96B"/><path d="M16 23.5v2.5a2 2 0 0 0 2 2h1.5" fill="none" stroke="#4D5C70" stroke-width="1.4" stroke-linecap="round"/></svg>`))
	svgOnboardPortable = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 44"><rect x="3" y="3" width="38" height="38" rx="9" fill="#181C24" stroke="#2D3342" stroke-width="1.2"/><path d="M15.5 12.5h9l5 5v14a2 2 0 0 1-2 2h-12a2 2 0 0 1-2-2v-17a2 2 0 0 1 2-2Z" fill="#11151D" stroke="#8E9BB0" stroke-width="1.5" stroke-linejoin="round"/><path d="M24.5 12.5v5h5" fill="none" stroke="#8E9BB0" stroke-width="1.5" stroke-linejoin="round"/><path d="M19 25.5a3.6 3.6 0 0 1 6.2-1.8M25 27.5a3.6 3.6 0 0 1-6.2 1.8" fill="none" stroke="#09A8F7" stroke-width="1.6" stroke-linecap="round"/></svg>`))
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

// renderModuleHeader renders the unified 48px draggable top header on the right
// workspace, automatically leaving clear space for the native OS window controls.
func renderModuleHeader(c *mui.Context, title string, actions func()) {
	bar := c.TitleBar()
	mui.Row().DragWindow().Style(s.Dynamic(func() s.Attr {
		b := bar.Get()
		h := max(b.Height, TopBarHeight)
		padRight := b.Right + 16
		return s.Of(
			StModuleHeaderBase,
			s.Height(h),
			s.Padding(0, padRight, 0, 22),
		)
	})).Children(func() {
		mui.Text(title).Style(StTitle)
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
