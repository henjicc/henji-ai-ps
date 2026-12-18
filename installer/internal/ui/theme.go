package ui

import (
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
)

// Deeper dark Photoshop-Edition design tokens (4px base grid, high contrast, zero muddy gray).
var (
	ColTitlebar     = s.Hex("#111113")
	ColRail         = s.Hex("#131316")
	ColHeaderFooter = s.Hex("#151518")
	ColCanvas       = s.Hex("#18181C")
	ColCard         = s.Hex("#202026")
	ColCardHover    = s.Hex("#282830")
	ColCardSelected = s.RGBA(20, 115, 230, 0.16)
	ColInput        = s.Hex("#101013")
	ColBorder       = s.Hex("#2B2B33")
	ColBorderStrong = s.Hex("#3C3C47")
	ColDivider      = s.Hex("#24242B")

	ColText       = s.Hex("#F2F2F5")
	ColTextMuted  = s.Hex("#A5A5B2")
	ColTextSubtle = s.Hex("#6F6F7C")

	ColBrand         = s.Hex("#09A8F7")
	ColAccent        = s.Hex("#1473E6")
	ColAccentHover   = s.Hex("#1B7FF5")
	ColAccentPressed = s.Hex("#0D60C7")
	ColAccentBorder  = s.Hex("#2680EB")
	ColLink          = s.Hex("#62B0FF")

	ColSuccess       = s.Hex("#34C759")
	ColSuccessBg     = s.RGBA(52, 199, 89, 0.12)
	ColSuccessBorder = s.RGBA(52, 199, 89, 0.36)

	ColWarning       = s.Hex("#E8A229")
	ColWarningText   = s.Hex("#F5C469")
	ColWarningBg     = s.RGBA(232, 162, 41, 0.13)
	ColWarningBorder = s.RGBA(232, 162, 41, 0.38)

	ColDanger       = s.Hex("#E5484D")
	ColDangerText   = s.Hex("#FF8A8E")
	ColDangerBg     = s.RGBA(229, 72, 77, 0.13)
	ColDangerBorder = s.RGBA(229, 72, 77, 0.38)

	ColPillBg = s.RGBA(255, 255, 255, 0.06)
	ColPsTile = s.Hex("#001E36")
	ColPsText = s.Hex("#31A8FF")
)

// BuildDarkTheme builds the standardized deeper-dark Photoshop-Edition MyGo theme.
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
	t.AccentText = s.Hex("#FFFFFF")
	t.Danger = ColDanger
	t.Warning = ColWarning
	t.Success = ColSuccess
	t.Radius = 6
	t.FontSize = 12
	t.Spacing = 4
	return t
}

// Standardized layout & typography style bundles (strict 4px spacing & 3-tier type scale).
var (
	// Typography (strict 3 levels: 14px title, 12px body/control, 11px meta)
	StTitle   = s.Of(s.FontSize(14), s.FontWeight(s.Semibold), s.TextColor(ColText))
	StSection = s.Of(s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(ColText))
	StBody    = s.Of(s.FontSize(12), s.TextColor(ColText))
	StMuted   = s.Of(s.FontSize(12), s.TextColor(ColTextMuted))
	StMeta    = s.Of(s.FontSize(11), s.TextColor(ColTextSubtle))
	StPath    = s.Of(s.FontSize(11), s.TextColor(ColTextSubtle), s.NoWrap(true))

	// Structural bars
	StTitlebar = s.Of(
		s.Width(s.Fill),
		s.Height(36),
		s.Padding(0, 14),
		s.Align(s.Center),
		s.Gap(8),
		s.Background(ColTitlebar),
		s.BorderWidth(0, 0, 1, 0),
		s.BorderColor(ColDivider),
	)
	StRail = s.Of(
		s.Width(208),
		s.Height(s.Fill),
		s.Padding(12),
		s.Gap(12),
		s.Background(ColRail),
		s.BorderWidth(0, 1, 0, 0),
		s.BorderColor(ColDivider),
	)
	StModuleHeader = s.Of(
		s.Width(s.Fill),
		s.Height(56),
		s.Padding(0, 20),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(12),
		s.Background(ColHeaderFooter),
		s.BorderWidth(0, 0, 1, 0),
		s.BorderColor(ColDivider),
	)
	StModuleFooter = s.Of(
		s.Width(s.Fill),
		s.Height(56),
		s.Padding(0, 20),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(12),
		s.Background(ColHeaderFooter),
		s.BorderWidth(1, 0, 0, 0),
		s.BorderColor(ColDivider),
	)
	StBodyPad = s.Of(
		s.Width(s.Fill),
		s.Padding(16, 20),
		s.Gap(12),
	)

	// Standardized Card & Row surfaces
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
		s.BorderColor(ColAccentBorder),
	)
	StCardDisabled = s.Of(
		StCard,
		s.Background(ColHeaderFooter),
		s.Opacity(0.62),
	)
	StSubCard = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 12),
		s.Gap(6),
		s.Radius(6),
		s.Background(ColInput),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
	)
	StDropZone = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 14),
		s.Radius(6),
		s.Background(ColHeaderFooter),
		s.BorderWidth(1),
		s.BorderStyle(s.Dashed),
		s.BorderColor(ColBorderStrong),
	)
	StDropZoneHot = s.Of(
		StDropZone,
		s.Background(ColCardSelected),
		s.BorderColor(ColAccent),
	)

	// Standardized Status Banners
	StNoticeWarn = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 12),
		s.Gap(8),
		s.Radius(6),
		s.Background(ColWarningBg),
		s.BorderWidth(1),
		s.BorderColor(ColWarningBorder),
	)
	StNoticeDanger = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 12),
		s.Gap(8),
		s.Radius(6),
		s.Background(ColDangerBg),
		s.BorderWidth(1),
		s.BorderColor(ColDangerBorder),
	)
	StNoticeSuccess = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 12),
		s.Gap(8),
		s.Radius(6),
		s.Background(ColSuccessBg),
		s.BorderWidth(1),
		s.BorderColor(ColSuccessBorder),
	)

	// Standardized Buttons & Badges
	StBtnPrimary = s.Of(
		s.Height(32),
		s.Padding(0, 18),
		s.Radius(16),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColAccent),
		s.TextColor(s.Hex("#FFFFFF")),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColAccentHover)),
		s.Pressed(s.Background(ColAccentPressed)),
	)
	StBtnSecondary = s.Of(
		s.Height(28),
		s.Padding(0, 12),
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
	StBtnPillSecondary = s.Of(
		s.Height(32),
		s.Padding(0, 16),
		s.Radius(16),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColCard),
		s.TextColor(ColText),
		s.BorderWidth(1),
		s.BorderColor(ColBorderStrong),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardHover)),
	)
	StBtnAmber = s.Of(
		s.Height(28),
		s.Padding(0, 12),
		s.Radius(6),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColWarningBg),
		s.TextColor(ColWarningText),
		s.BorderWidth(1),
		s.BorderColor(ColWarningBorder),
		s.Cursor(s.CursorPointer),
	)
	StBtnDangerGhost = s.Of(
		s.Height(26),
		s.Padding(0, 10),
		s.Radius(4),
		s.FontSize(12),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColDangerBg), s.TextColor(ColDangerText)),
	)
	StBtnDangerSolid = s.Of(
		s.Height(32),
		s.Padding(0, 16),
		s.Radius(16),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.Background(ColDanger),
		s.TextColor(s.Hex("#FFFFFF")),
		s.Cursor(s.CursorPointer),
	)

	// Standardized Navigation Item
	StNavItem = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 12),
		s.Gap(4),
		s.Radius(6),
		s.Background(s.Transparent),
		s.BorderWidth(1),
		s.BorderColor(s.Transparent),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCard)),
	)
	StNavItemActive = s.Of(
		StNavItem,
		s.Background(ColCardSelected),
		s.BorderColor(ColAccentBorder),
	)

	// Standardized Tag Pills (strict 11px height 20px, max 2 per row)
	StPillNeutral = s.Of(s.Padding(2, 6), s.Radius(4), s.FontSize(11), s.Background(ColPillBg), s.TextColor(ColTextMuted))
	StPillInfo    = s.Of(s.Padding(2, 6), s.Radius(4), s.FontSize(11), s.Background(ColCardSelected), s.TextColor(ColLink))
	StPillSuccess = s.Of(s.Padding(2, 6), s.Radius(4), s.FontSize(11), s.Background(ColSuccessBg), s.TextColor(ColSuccess))
	StPillWarn    = s.Of(s.Padding(2, 6), s.Radius(4), s.FontSize(11), s.Background(ColWarningBg), s.TextColor(ColWarningText))
	StPillDanger  = s.Of(s.Padding(2, 6), s.Radius(4), s.FontSize(11), s.Background(ColDangerBg), s.TextColor(ColDangerText))
)

var (
	svgBrandMark *mui.SVG
	svgPS        *mui.SVG
	svgComfy     *mui.SVG
	svgModels    *mui.SVG
	svgDownload  *mui.SVG
)

func init() {
	if raw, err := installerAssets.FS.ReadFile("brand-mark.svg"); err == nil {
		svgBrandMark = mui.MustParseSVG(raw)
	}
	svgPS = strokeIcon(`<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 16V8h3.2a2.4 2.4 0 0 1 0 4.8H8"/><path d="M15.5 11.2c-.8 0-1.5.4-1.5 1s.6.9 1.6 1.2c1.1.3 1.7.8 1.7 1.6s-.8 1.4-1.9 1.4c-.9 0-1.6-.3-2.1-.8"/>`)
	svgComfy = strokeIcon(`<rect x="3" y="4" width="7" height="6" rx="1.5"/><rect x="14" y="14" width="7" height="6" rx="1.5"/><rect x="14" y="4" width="7" height="6" rx="1.5"/><path d="M10 7h4M10 7c2 0 2 10 4 10"/>`)
	svgModels = strokeIcon(`<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>`)
	svgDownload = strokeIcon(`<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>`)
}

func strokeIcon(shapes string) *mui.SVG {
	return mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">` + shapes + `</svg>`))
}
