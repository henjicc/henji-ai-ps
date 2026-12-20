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
	ColDanger        = s.Hex("#DC5A5E")
	ColDangerHover   = s.Hex("#E4686C")
	ColDangerPressed = s.Hex("#C3494D")
	ColDangerText    = s.Hex("#E58084")

	ColSubtleFill = s.RGBA(255, 255, 255, 0.04)
	ColDangerBg   = s.RGBA(220, 90, 94, 0.12)

	// Coachmark spotlight bubble palette (high-contrast slate-navy over dark PS canvas).
	ColCoachBg      = s.Hex("#1A2332")
	ColCoachBorder  = s.Hex("#1D8DF2")
	ColCoachText    = s.Hex("#EFF4FB")
	ColCoachDotIdle = s.Hex("#36455E")
	ColCoachDotDone = s.Hex("#2768A8")
)

var (
	coachBubbleShadows = []s.BoxShadow{
		{Y: 10, Blur: 28, Spread: 0, Color: s.RGBA(0, 0, 0, 0.52)},
		{Y: 0, Blur: 14, Spread: 0, Color: s.RGBA(9, 168, 247, 0.20)},
	}
	coachCardHighlightShadows = []s.BoxShadow{
		{Blur: 18, Spread: 1, Color: s.RGBA(9, 168, 247, 0.30)},
		{Blur: 0, Spread: 1.5, Color: s.RGBA(9, 168, 247, 0.45)},
		{Blur: 12, Spread: 0, Color: s.RGBA(9, 168, 247, 0.10), Inset: true},
	}
	coachBtnHighlightShadows = []s.BoxShadow{
		{Blur: 16, Spread: 4, Color: s.RGBA(9, 168, 247, 0.46)},
		{Blur: 0, Spread: 3.5, Color: ColBrand},
		{Blur: 0, Spread: 1.5, Color: ColHeaderFooter},
	}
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
		mui.Animate(trSurface),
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
		s.Disabled(
			s.Background(s.Hex("#2B2C36")),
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
		s.Radius(15),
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
		s.TextColor(s.Hex("#F5F7FA")),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColAccentHover)),
		s.Pressed(s.Background(ColAccentPressed)),
		s.Disabled(
			s.Background(s.Hex("#2B2C36")),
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
		s.Radius(15),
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
		mui.Animate(trControl),
	)
	StNavItemActive = s.Of(
		StNavItem,
		s.Background(ColCard),
	)

	StRailUtilCard = s.Of(
		s.Width(s.Fill),
		s.Height(28),
		s.Padding(0, 10),
		s.Radius(6),
		s.Background(ColCard),
		s.BorderWidth(1),
		s.BorderColor(ColBorder),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(6),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardHover)),
		mui.Animate(trControl),
	)
	StRailUtilCardHighlight = s.Of(
		StRailUtilCard,
		s.Background(ColCardSelected),
		s.BorderColor(ColCardSelBorder),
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

	// Coachmark spotlight & floating bubble button styles.
	StCoachCardHighlight = s.Of(
		s.BorderWidth(1.5),
		s.BorderColor(ColBrand),
		s.Shadow(coachCardHighlightShadows),
	)
	StCoachBtnWrap = s.Of(
		s.Radius(15),
	)
	StCoachBtnWrapActive = s.Of(
		s.Radius(15),
		s.Shadow(coachBtnHighlightShadows),
	)
	StCoachBtnPrimary = s.Of(
		s.Height(24),
		s.Padding(0, 11),
		s.Radius(12),
		s.FontSize(11),
		s.FontWeight(s.Medium),
		s.Background(ColAccent),
		s.TextColor(s.Hex("#F5F7FA")),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColAccentHover)),
		s.Pressed(s.Background(ColAccentPressed)),
		mui.Animate(trControl),
	)
	StCoachBtnSecondary = s.Of(
		s.Height(24),
		s.Padding(0, 9),
		s.Radius(12),
		s.FontSize(11),
		s.FontWeight(s.Medium),
		s.Background(s.RGBA(255, 255, 255, 0.06)),
		s.TextColor(ColCoachText),
		s.BorderWidth(1),
		s.BorderColor(s.RGBA(93, 169, 246, 0.35)),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(s.RGBA(255, 255, 255, 0.11))),
		mui.Animate(trControl),
	)
	StCoachBtnGhost = s.Of(
		s.Height(24),
		s.Padding(0, 8),
		s.Radius(5),
		s.FontSize(11),
		s.BorderWidth(0),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSubtleFill), s.TextColor(ColCoachText)),
		mui.Animate(trControl),
	)
)

var (
	svgBrandMark         *mui.SVG
	svgBrandTile         *mui.SVG
	svgPSTile            *mui.SVG
	svgPS                *mui.SVG
	svgComfy             *mui.SVG
	svgComfyTile         *mui.SVG
	svgModels            *mui.SVG
	svgDownload          *mui.SVG
	svgInfo              *mui.SVG
	svgCopy              *mui.SVG
	svgCheckMark         *mui.SVG
	svgCheckCircle       *mui.SVG
	svgOnboardDualEngine *mui.SVG
	svgOnboardPortable   *mui.SVG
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
	svgCheckMark = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`))
	svgCheckCircle = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#173425" stroke="#43B96B" stroke-width="1.3"/><path d="M5 8.2 L7.1 10.3 L11.2 5.9" fill="none" stroke="#43B96B" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`))
	svgOnboardDualEngine = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 44"><rect x="2" y="2" width="40" height="40" rx="10" fill="#121B26" stroke="#244361" stroke-width="1.4"/><path d="M10.5 19.5h8.2a2.8 2.8 0 0 0 .3-5.6 4.2 4.2 0 0 0-7.9-1.1 3.2 3.2 0 0 0-.6 6.7Z" fill="none" stroke="#5DA9F6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><g transform="translate(21.2 19.8) scale(0.56)"><path fill-rule="evenodd" fill="#09A8F7" d="` + comfyMarkPath + `"/></g><path d="M13.5 23v2.8a2.2 2.2 0 0 0 2.2 2.2h2.3" fill="none" stroke="#4D6682" stroke-width="1.5" stroke-linecap="round"/></svg>`))
	svgOnboardPortable = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 44"><rect x="2" y="2" width="40" height="40" rx="10" fill="#171B24" stroke="#2D3546" stroke-width="1.4"/><path d="M15 11.5h9.5l5.5 5.5v14.5a2 2 0 0 1-2 2H15a2 2 0 0 1-2-2v-18a2 2 0 0 1 2-2Z" fill="#10141C" stroke="#8E9BB0" stroke-width="1.6" stroke-linejoin="round"/><path d="M24.5 11.5v5.5H30" fill="none" stroke="#8E9BB0" stroke-width="1.6" stroke-linejoin="round"/><path d="M18.6 25.6a3.8 3.8 0 0 1 6.6-1.9M25.4 27.6a3.8 3.8 0 0 1-6.6 1.9" fill="none" stroke="#09A8F7" stroke-width="1.8" stroke-linecap="round"/></svg>`))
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
