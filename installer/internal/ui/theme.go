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
	TopBarHeight = 52
	FooterHeight = 52
	LeftRailW    = 226
)

// Calm flat-first near-black palette: single-layer soft tonal fills replace heavy borders
// and nested cards. Blue marks primary/active actions, green means ready, amber means attention.
var (
	ColHeaderFooter  = s.Hex("#0B0B0D")
	ColCanvas        = s.Hex("#0B0B0D")
	ColGroup         = s.RGBA(255, 255, 255, 0.032)
	ColGroupHover    = s.RGBA(255, 255, 255, 0.056)
	ColCard          = s.Hex("#131316")
	ColCardHover     = s.Hex("#1B1B20")
	ColCardSelected  = s.RGBA(20, 115, 230, 0.12)
	ColCardSelBorder = s.RGBA(20, 115, 230, 0.55)
	ColInput         = s.RGBA(255, 255, 255, 0.048)
	ColInputBorder   = s.RGBA(255, 255, 255, 0.085)
	ColInputFocus    = s.RGBA(20, 115, 230, 0.78)
	ColBorder        = s.RGBA(255, 255, 255, 0.07)
	ColBorderStrong  = s.RGBA(255, 255, 255, 0.13)
	ColDivider       = s.RGBA(255, 255, 255, 0.055)
	ColRowDivider    = s.RGBA(255, 255, 255, 0.048)
	ColWindowOutline = s.Hex("#2A2A2E")

	ColText       = s.Hex("#F4F4F5")
	ColTextMuted  = s.Hex("#9A9AA4")
	ColTextSubtle = s.Hex("#767680")

	ColBrand         = s.Hex("#09A8F7")
	ColComfyYellow   = s.Hex("#F2FF59")
	ColComfyTint     = s.RGBA(242, 255, 89, 0.12)
	ColAccent        = s.Hex("#1473E6")
	ColAccentHover   = s.Hex("#1E80F5")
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

	ColSubtleFill    = s.RGBA(255, 255, 255, 0.055)
	ColSoftBtnBg     = s.RGBA(255, 255, 255, 0.068)
	ColSoftBtnHover  = s.RGBA(255, 255, 255, 0.112)
	ColPillTrack     = s.RGBA(255, 255, 255, 0.04)
	ColPillActive    = s.RGBA(255, 255, 255, 0.108)
	ColRailItemHover    = s.RGBA(255, 255, 255, 0.05)
	ColRailItemPressed  = s.RGBA(255, 255, 255, 0.075)
	ColRailItemAct      = s.RGBA(255, 255, 255, 0.095)
	ColRailItemActHover = s.RGBA(255, 255, 255, 0.115)
	ColSoftBtnPressed   = s.RGBA(255, 255, 255, 0.135)
	ColDangerBg         = s.RGBA(220, 90, 94, 0.15)
)

// BuildDarkTheme builds the calm low-glare flat dark MyGo theme.
func BuildDarkTheme() *mui.Theme {
	t := mui.DarkTheme()
	t.Dark = true
	t.Background = ColCanvas
	t.Surface = ColCard
	t.SurfaceHover = ColCardHover
	t.SurfacePressed = s.Hex("#202026")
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

// Standardized layout, typography, and flat-first control styles.
var (
	StPageTitle = s.Of(s.FontSize(18), s.FontWeight(s.Semibold), s.TextColor(ColText))
	StTitle     = s.Of(s.FontSize(14), s.FontWeight(s.Semibold), s.TextColor(ColText))
	StSection   = s.Of(s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(ColText))
	StBody      = s.Of(s.FontSize(12), s.TextColor(ColText))
	StMuted     = s.Of(s.FontSize(12), s.TextColor(ColTextMuted))
	StMeta      = s.Of(s.FontSize(11), s.TextColor(ColTextSubtle))
	StPath      = s.Of(s.FontSize(11), s.TextColor(ColTextSubtle), s.NoWrap(true))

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
		s.Padding(0, 28),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(12),
		s.Background(ColHeaderFooter),
		s.BorderWidth(1, 0, 0, 0),
		s.BorderColor(ColDivider),
	)
	StBodyPad = s.Of(
		s.Width(s.Fill),
		s.Padding(24, 28),
		s.Gap(14),
	)

	// Single-layer borderless tonal group surface (never nest one inside another).
	StGroupSurface = s.Of(
		s.Width(s.Fill),
		s.Radius(12),
		s.Overflow(s.Clip),
		s.Background(ColGroup),
	)
	StCard = s.Of(
		s.Width(s.Fill),
		s.Padding(14, 16),
		s.Gap(8),
		s.Radius(12),
		s.Background(ColGroup),
		mui.Animate(trSurface),
	)
	StCardSelected = s.Of(
		StCard,
		s.Background(ColCardSelected),
		s.BorderWidth(1),
		s.BorderColor(ColCardSelBorder),
	)
	StSubCard = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 14),
		s.Gap(6),
		s.Radius(10),
		s.Background(ColInput),
	)
	StDropZone = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 14),
		s.Radius(10),
		s.Background(s.Transparent),
		s.BorderWidth(1),
		s.BorderStyle(s.Dashed),
		s.BorderColor(s.RGBA(255, 255, 255, 0.08)),
		mui.Animate(trSurface),
	)
	StDropZoneHot = s.Of(
		StDropZone,
		s.Background(ColCardSelected),
		s.BorderColor(ColAccent),
	)
	StNoticeSubtle = s.Of(
		s.Width(s.Fill),
		s.Padding(10, 14),
		s.Gap(8),
		s.Radius(10),
		s.Background(ColGroup),
	)

	// Flat single-layer input directly on the #0B0B0D canvas.
	StFlatInput = s.Of(
		s.Height(36),
		s.Padding(0, 12),
		s.Radius(10),
		s.FontSize(12),
		s.Background(ColInput),
		s.TextColor(ColText),
		s.BorderWidth(1),
		s.BorderColor(ColInputBorder),
		s.Focused(s.BorderColor(ColInputFocus)),
		mui.Animate(trControl),
	)

	StBtnPrimary = s.Of(
		s.Height(32),
		s.Padding(0, 16),
		s.Radius(8),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.BorderWidth(0),
		s.Background(ColAccent),
		s.TextColor(ColOnAccent),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColAccentHover)),
		s.Pressed(s.Background(ColAccentPressed)),
		s.Disabled(
			s.Background(s.RGBA(255, 255, 255, 0.06)),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.55),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnSecondary = s.Of(
		s.Height(30),
		s.Padding(0, 12),
		s.Radius(8),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.BorderWidth(0),
		s.Background(ColSoftBtnBg),
		s.TextColor(ColText),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSoftBtnHover)),
		s.Pressed(s.Background(ColSoftBtnPressed)),
		s.Disabled(
			s.Background(ColGroup),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnGhost = s.Of(
		s.Height(26),
		s.Padding(0, 9),
		s.Radius(7),
		s.FontSize(11),
		s.BorderWidth(0),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSubtleFill), s.TextColor(ColText)),
		s.Pressed(s.Background(ColSoftBtnBg), s.TextColor(ColText)),
		s.Disabled(
			s.Background(s.Transparent),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnPillSecondary = s.Of(
		s.Height(32),
		s.Padding(0, 14),
		s.Radius(8),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.BorderWidth(0),
		s.Background(ColSoftBtnBg),
		s.TextColor(ColText),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSoftBtnHover)),
		s.Pressed(s.Background(ColSoftBtnPressed)),
		s.Disabled(
			s.Background(ColGroup),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnCardPrimary = s.Of(
		s.Height(28),
		s.Padding(0, 12),
		s.Radius(7),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.BorderWidth(0),
		s.Background(ColAccent),
		s.TextColor(ColOnAccent),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColAccentHover)),
		s.Pressed(s.Background(ColAccentPressed)),
		s.Disabled(
			s.Background(s.RGBA(255, 255, 255, 0.06)),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.5),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnCardAccentSoft = s.Of(
		s.Height(28),
		s.Padding(0, 12),
		s.Radius(7),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.BorderWidth(0),
		s.Background(s.RGBA(20, 115, 230, 0.16)),
		s.TextColor(ColLink),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(s.RGBA(20, 115, 230, 0.25)), s.TextColor(s.Hex("#82BEFF"))),
		s.Pressed(s.Background(s.RGBA(20, 115, 230, 0.3))),
		s.Disabled(
			s.Background(ColGroup),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnCardSecondary = s.Of(
		s.Height(28),
		s.Padding(0, 11),
		s.Radius(7),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.BorderWidth(0),
		s.Background(ColSoftBtnBg),
		s.TextColor(ColText),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSoftBtnHover)),
		s.Pressed(s.Background(ColSoftBtnPressed)),
		s.Disabled(
			s.Background(ColGroup),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnCardDangerSecondary = s.Of(
		s.Height(28),
		s.Padding(0, 11),
		s.Radius(7),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.BorderWidth(0),
		s.Background(ColSoftBtnBg),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColDangerBg), s.TextColor(ColDangerText)),
		s.Pressed(s.Background(s.RGBA(220, 90, 94, 0.22)), s.TextColor(ColDangerText)),
		s.Disabled(
			s.Background(ColGroup),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnDangerGhost = s.Of(
		s.Height(26),
		s.Padding(0, 9),
		s.Radius(6),
		s.FontSize(12),
		s.BorderWidth(0),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColDangerBg), s.TextColor(ColDangerText)),
		s.Pressed(s.Background(s.RGBA(220, 90, 94, 0.22)), s.TextColor(ColDangerText)),
		s.Disabled(
			s.Background(s.Transparent),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.4),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnInlineSecondary = s.Of(
		s.Height(24),
		s.Padding(0, 9),
		s.Radius(6),
		s.FontSize(11),
		s.FontWeight(s.Medium),
		s.NoWrap(true),
		s.BorderWidth(0),
		s.Background(ColSoftBtnBg),
		s.TextColor(ColText),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSoftBtnHover)),
		s.Disabled(
			s.Background(ColGroup),
			s.TextColor(ColTextSubtle),
			s.Opacity(0.45),
			s.Cursor(s.CursorDefault),
		),
		mui.Animate(trControl),
	)
	StBtnInlineDanger = s.Of(
		s.Height(24),
		s.Padding(0, 9),
		s.Radius(6),
		s.FontSize(11),
		s.FontWeight(s.Medium),
		s.NoWrap(true),
		s.BorderWidth(0),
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
		s.Height(32),
		s.Padding(0, 16),
		s.Radius(8),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.BorderWidth(0),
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
		s.Width(30),
		s.Height(30),
		s.Radius(8),
		s.NoShrink(true),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSubtleFill), s.TextColor(ColText)),
		s.Pressed(s.Background(ColSoftBtnBg), s.TextColor(ColText)),
		s.Disabled(s.Background(s.Transparent), s.TextColor(ColTextSubtle), s.Opacity(0.4), s.Cursor(s.CursorDefault)),
		mui.Animate(trControl),
	)
	StBtnIconDanger = s.Of(StBtnIcon, s.Hover(s.Background(ColDangerBg), s.TextColor(ColDangerText)), s.Pressed(s.Background(s.RGBA(220, 90, 94, 0.22)), s.TextColor(ColDangerText)))

	StTopTabPill = s.Of(
		s.Align(s.Center),
		s.Padding(3),
		s.Gap(2),
		s.Radius(10),
		s.Background(ColPillTrack),
	)
	StTopTab = s.Of(
		s.Height(30),
		s.Padding(0, 14),
		s.Radius(7),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Background(s.Transparent),
		s.TextColor(ColTextMuted),
		s.FontSize(12),
		s.FontWeight(s.Medium),
		s.NoWrap(true),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColRailItemHover), s.TextColor(ColText)),
		s.Pressed(s.Background(ColRailItemPressed), s.TextColor(ColText)),
		mui.Animate(trControl),
	)
	StTopTabActive = s.Of(
		StTopTab,
		s.Background(ColPillActive),
		s.TextColor(ColText),
		s.Hover(s.Background(ColPillActive), s.TextColor(ColText)),
		s.Pressed(s.Background(ColPillActive), s.TextColor(ColText)),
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
		s.Pressed(s.Background(ColSoftBtnBg), s.TextColor(ColText)),
		mui.Animate(trControl),
	)
	StAboutLinkBtn = s.Of(
		s.Height(26),
		s.Padding(0, 10),
		s.Radius(6),
		s.FontSize(11),
		s.BorderWidth(0),
		s.Background(ColSoftBtnBg),
		s.TextColor(ColLink),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColSoftBtnHover)),
		s.Pressed(s.Background(ColSoftBtnPressed)),
		mui.Animate(trControl),
	)

	StTagMuted = s.Of(s.Padding(2, 7), s.Radius(5), s.FontSize(11), s.Background(ColSubtleFill), s.TextColor(ColTextMuted))
	StSegTrack = s.Of(s.Align(s.Center), s.Padding(3), s.Gap(2), s.Radius(9), s.Background(ColPillTrack))
	StSegItem  = s.Of(
		s.Height(26), s.Padding(0, 12), s.Radius(6), s.Align(s.Center), s.Justify(s.Center),
		s.Background(s.Transparent), s.TextColor(ColTextMuted), s.FontSize(12), s.NoWrap(true),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColRailItemHover), s.TextColor(ColText)),
		s.Pressed(s.Background(ColRailItemPressed), s.TextColor(ColText)),
		mui.Animate(trControl),
	)
	StSegItemActive = s.Of(
		StSegItem,
		s.Background(ColPillActive),
		s.TextColor(ColText),
		s.FontWeight(s.Medium),
		s.Hover(s.Background(ColPillActive), s.TextColor(ColText)),
		s.Pressed(s.Background(ColPillActive), s.TextColor(ColText)),
	)

	StRailItemBase = s.Of(
		s.Width(s.Fill),
		s.Radius(8),
		s.Cursor(s.CursorPointer),
		s.Background(s.Transparent),
		s.Hover(s.Background(ColRailItemHover)),
		s.Pressed(s.Background(ColRailItemPressed)),
		mui.Animate(trControl),
	)
	StRailItemActive = s.Of(
		s.Width(s.Fill),
		s.Radius(8),
		s.Cursor(s.CursorPointer),
		s.Background(ColRailItemAct),
		s.Hover(s.Background(ColRailItemActHover)),
		s.Pressed(s.Background(ColRailItemActHover)),
		mui.Animate(trControl),
	)
)

var (
	svgBrandMark    *mui.SVG
	svgBrandTile    *mui.SVG
	svgHJPSFile     *mui.SVG
	svgPSTile       *mui.SVG
	svgPS           *mui.SVG
	svgComfy        *mui.SVG
	svgComfyTile    *mui.SVG
	svgModels       *mui.SVG
	svgDownload     *mui.SVG
	svgInfo         *mui.SVG
	svgCopy         *mui.SVG
	svgCheckMark    *mui.SVG
	svgArrowRight   *mui.SVG
	svgChevronLeft  *mui.SVG
	svgChevronRight *mui.SVG
	svgChevronDown  *mui.SVG
	svgPlus         *mui.SVG
	svgCheckCircle  *mui.SVG
	svgClose        *mui.SVG
	svgPause        *mui.SVG
	svgPlay         *mui.SVG
	svgRefresh      *mui.SVG
	svgFolder       *mui.SVG
	svgTrash        *mui.SVG
	svgClearDone    *mui.SVG
	svgEye          *mui.SVG
	svgEyeOff       *mui.SVG
	svgExternalLink *mui.SVG
	svgLink         *mui.SVG
	svgPuzzle       *mui.SVG
	svgBook         *mui.SVG
	svgUpload       *mui.SVG
	svgMoreHorizontal *mui.SVG
	svgQQGroupQR    *mui.SVG

	providerSVGs map[string]*mui.SVG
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
	if raw, err := installerAssets.FS.ReadFile("hjps-file.svg"); err == nil {
		svgHJPSFile = mui.MustParseSVG(raw)
	}
	if raw, err := installerAssets.FS.ReadFile("ps-tile.svg"); err == nil {
		svgPSTile = mui.MustParseSVG(raw)
	}
	if raw, err := installerAssets.FS.ReadFile("ps-nav.svg"); err == nil {
		svgPS = mui.MustParseSVG(raw)
	}
	if raw, err := installerAssets.FS.ReadFile("qr-qq-henji-ai-ps.svg"); err == nil {
		svgQQGroupQR = mui.MustParseSVG(raw)
	}
	svgComfy = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd"><g transform="translate(2.929 2.344) scale(0.8046)"><path fill-rule="evenodd" fill="currentColor" d="` + comfyMarkPath + `"/></g></svg>`))
	svgComfyTile = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 44"><rect x="2" y="2" width="40" height="40" rx="10" fill="#1C1E12" stroke="#42471F" stroke-width="1.4"/><g transform="translate(11.6 10.6) scale(0.95)"><path fill-rule="evenodd" fill="#F2FF59" d="` + comfyMarkPath + `"/></g></svg>`))
	svgModels = strokeIcon(`<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>`)
	svgDownload = strokeIcon(`<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>`)
	svgInfo = strokeIcon(`<circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>`)
	svgCopy = strokeIcon(`<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`)
	svgArrowRight = strokeIcon(`<path d="M5 12h14M13 6l6 6-6 6"/>`)
	svgChevronLeft = strokeIcon(`<polyline points="15 18 9 12 15 6"/>`)
	svgChevronRight = strokeIcon(`<polyline points="9 18 15 12 9 6"/>`)
	svgChevronDown = strokeIcon(`<polyline points="6 9 12 15 18 9"/>`)
	svgClose = strokeIcon(`<path d="M6 6l12 12M18 6L6 18"/>`)
	svgPause = strokeIcon(`<path d="M8.5 5v14M15.5 5v14"/>`)
	svgPlay = strokeIcon(`<path d="M7 4.5v15l12-7.5z"/>`)
	svgRefresh = strokeIcon(`<path d="M20 11a8 8 0 0 0-14.3-4L3 9.5"/><path d="M3 4v5.5h5.5"/><path d="M4 13a8 8 0 0 0 14.3 4l2.7-2.5"/><path d="M21 20v-5.5h-5.5"/>`)
	svgFolder = strokeIcon(`<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>`)
	svgTrash = strokeIcon(`<path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v5M14 11v5"/>`)
	svgClearDone = strokeIcon(`<path d="M3 6h11M3 12h7M3 18h7M14 16l2.5 2.5L21.5 13"/>`)
	svgPlus = strokeIcon(`<path d="M12 5v14M5 12h14"/>`)
	svgEye = strokeIcon(`<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>`)
	svgEyeOff = strokeIcon(`<path d="M17.94 17.94A10.6 10.6 0 0 1 12 19.5c-6.5 0-10-7.5-10-7.5a19.7 19.7 0 0 1 4.6-5.6"/><path d="M9.9 5.2A10.5 10.5 0 0 1 12 4.5c6.5 0 10 7.5 10 7.5a19.8 19.8 0 0 1-2.5 3.6"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="3" y1="3" x2="21" y2="21"/>`)
	svgExternalLink = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 3H13v3.5"/><path d="M7.5 8.5L13 3"/><path d="M12 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2.5"/></svg>`))
	svgLink = strokeIcon(`<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>`)
	// Scheme 1 Grid+ extension icon: 3 rounded squares + optically aligned top-right plus (identical outer bounds & gutters).
	svgPuzzle = strokeIcon(`<rect x="3.7" y="3.7" width="6.6" height="6.6" rx="1.7"/><rect x="3.7" y="13.7" width="6.6" height="6.6" rx="1.7"/><rect x="13.7" y="13.7" width="6.6" height="6.6" rx="1.7"/><line x1="17" y1="3.7" x2="17" y2="10.3"/><line x1="13.7" y1="7" x2="20.3" y2="7"/>`)
	svgBook = strokeIcon(`<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>`)
	svgUpload = strokeIcon(`<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>`)
	svgMoreHorizontal = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="19" cy="12" r="1.75"/></svg>`))
	svgCheckMark = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`))
	svgCheckCircle = mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#173425" stroke="#43B96B" stroke-width="1.3"/><path d="M5 8.2 L7.1 10.3 L11.2 5.9" fill="none" stroke="#43B96B" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`))

	providerSVGs = map[string]*mui.SVG{
		"apimart": mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="translate(1.223 1.26) scale(0.8981)"><path fill="#F4F4F5" d="M2.00 21.40L2.00 2.60L5.70 2.60L12.00 9.76L18.30 2.60L22.00 2.60L22.00 21.40L20.58 21.40L20.58 4.02L19.04 4.02L12.00 12.00L4.96 4.02L3.42 4.02L3.42 21.40ZM4.18 21.40L4.18 4.88L4.46 4.88L12.00 13.44L19.54 4.88L19.82 4.88L19.82 21.40L18.50 21.40L18.50 7.60L12.00 14.98L5.50 7.60L5.50 21.40ZM6.26 21.40L6.26 9.36L6.44 9.36L12.00 15.68L17.56 9.36L17.74 9.36L17.74 21.40L16.42 21.40L16.42 12.20L12.00 17.22L7.58 12.20L7.58 21.40Z"/></g></svg>`)),
		"kie":     mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="translate(-0.2 -0.512) scale(1.0186)"><g fill="none" stroke="#1EA4FF" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.85" cy="6.25" r="1.45"/><circle cx="3.85" cy="17.85" r="1.45"/><circle cx="20.15" cy="17.85" r="1.45"/><path d="M2.62 17.08L9.62 5.48"/><path d="M10.85 4.80H13.05C13.55 4.80 13.98 5.06 14.24 5.48L21.38 17.08"/><path d="M5.18 18.42H7.95"/><path d="M7.92 12.70H13.68L10.85 7.72L6.36 15.65H8.92L9.52 15.00H14.55L16.45 18.30C16.65 18.62 16.98 18.80 17.35 18.80H18.88"/><path d="M13.62 8.20L15.18 10.95"/><path d="M16.40 13.10L17.68 15.35"/></g></g></svg>`)),
		"volcengine": mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="translate(1.258 1.12) scale(0.8987)"><path d="M19.44 10.153l-2.936 11.586a.215.215 0 00.214.261h5.87a.215.215 0 00.214-.261l-2.95-11.586a.214.214 0 00-.412 0zM3.28 12.778l-2.275 8.96A.214.214 0 001.22 22h4.532a.212.212 0 00.214-.165.214.214 0 000-.097l-2.276-8.96a.214.214 0 00-.41 0z" fill="#00E5E5"/><path d="M7.29 5.359L3.148 21.738a.215.215 0 00.203.261h8.29a.214.214 0 00.215-.261L7.7 5.358a.214.214 0 00-.41 0z" fill="#006EFF"/><path d="M14.44.15a.214.214 0 00-.41 0L8.366 21.739a.214.214 0 00.214.261H19.9a.216.216 0 00.171-.078.214.214 0 00.044-.183L14.439.15z" fill="#006EFF"/><path d="M10.278 7.741L6.685 21.736a.214.214 0 00.214.264h7.17a.215.215 0 00.214-.264L10.688 7.741a.214.214 0 00-.41 0z" fill="#00E5E5"/></g></svg>`)),
		"bailian": mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="translate(2.374 1.902) scale(0.825)"><path d="M6.336 8.919v6.162l5.335-3.083L6.337 8.92z" fill="#1C54E3"/><path d="M21.394 5.288s-.006-.006-.01-.006L17.01 2.754 6.336 8.92l5.335 3.082 9.701-5.6.016-.01a.635.635 0 00.006-1.1v-.003z" fill="#AA9AFF"/><path d="M21.71 12.465a.62.62 0 00-.316.085s-.006 0-.009.003l-4.375 2.528 5.05 2.915h.006a2.06 2.06 0 00.28-1.04v-3.855a.637.637 0 00-.636-.636z" fill="#00EAD1"/><path d="M22.06 17.996l-5.05-2.915L6.34 21.242l4.27 2.465s.016.006.022.012a2.102 2.102 0 002.093 0c.006-.003.016-.006.022-.012l8.538-4.93c.003 0 .006-.003.01-.006.321-.183.589-.45.775-.772h-.006l-.004-.003z" fill="#00CEC9"/><path d="M11.672 11.998l-5.336 3.083-1.444.832-3.605 2.083H1.28c.173.303.416.555.709.738l.078.044.016.01.02.012 4.232 2.442 10.671-6.161-5.335-3.082z" fill="#00EAD1"/><path d="M12.74.29c-.1-.06-.208-.107-.315-.148-.02-.006-.038-.016-.057-.022a2.121 2.121 0 00-.7-.12c-.233 0-.457.038-.668.11l-.031.01a2.196 2.196 0 00-.372.17L2.068 5.222s-.003 0-.006.003c-.324.183-.592.451-.781.773h.006l5.049 2.918L17.01 2.758 12.74.29z" fill="#7347FF"/><path d="M1.287 6.001H1.28A2.06 2.06 0 001 7.041v9.915c0 .378.1.735.28 1.043h.007l5.049-2.918V8.919l-5.05-2.918z" fill="#0423DA"/></g></svg>`)),
		"fal":     mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="translate(2.602 2.592) scale(0.7838)"><path clip-rule="evenodd" d="M15.477 0c.415 0 .749.338.788.752a7.775 7.775 0 006.985 6.984c.413.04.752.373.752.788v6.952c0 .415-.338.748-.752.788a7.775 7.775 0 00-6.985 6.984c-.04.414-.373.752-.788.752H8.525c-.416 0-.749-.338-.789-.752a7.775 7.775 0 00-6.984-6.984c-.414-.04-.752-.373-.752-.788V8.524c0-.415.338-.748.752-.788A7.775 7.775 0 007.736.752C7.776.338 8.11 0 8.526 0h6.95zM4.819 11.98a7.226 7.226 0 007.223 7.23 7.226 7.226 0 007.223-7.23c0-3.994-3.234-7.23-7.223-7.23a7.227 7.227 0 00-7.223 7.23z" fill="#EC0648" fill-rule="evenodd"/></g></svg>`)),
		"grsai":   mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="translate(0.067 0.068) scale(0.9869)"><path fill="#F4F4F5" d="M7.88 3.15L21.08 3.15L17.56 9.06L15.10 6.80L9.96 6.80L6.92 12.00L4.88 8.50ZM4.04 9.88L8.24 17.21L15.62 17.21L17.70 20.85L6.30 20.85L2.00 13.45ZM10.44 11.03L18.44 11.03L22.00 17.21L19.90 20.85L16.36 14.69L12.56 14.69Z"/></g></svg>`)),
		"modelscope": mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="translate(0.87 0.902) scale(0.9275)"><path d="M0 7.967h2.667v2.667H0zM8 10.633h2.667V13.3H8z" fill="#36CED0"/><path d="M0 10.633h2.667V13.3H0zM2.667 13.3h2.666v2.667H8v2.666H2.667V13.3zM2.667 5.3H8v2.667H5.333v2.666H2.667V5.3zM10.667 13.3h2.667v2.667h-2.667z" fill="#624AFF"/><path d="M24 7.967h-2.667v2.667H24zM16 10.633h-2.667V13.3H16z" fill="#36CED0"/><path d="M24 10.633h-2.667V13.3H24zM21.333 13.3h-2.666v2.667H16v2.666h5.333V13.3zM21.333 5.3H16v2.667h2.667v2.666h2.666V5.3z" fill="#624AFF"/></g></svg>`)),
		"runninghub": mui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="1.5" y="1.5" width="21" height="21" rx="5.5" fill="#25262B" stroke="#3A3C44" stroke-width="1.2"/><path fill="#F4F4F5" fill-rule="evenodd" d="M7.5 6.2H13C15.1 6.2 16.5 7.6 16.5 9.6C16.5 11.2 15.6 12.4 14.1 12.8L17 17.8H14.6L12 13.2H9.7V17.8H7.5V6.2ZM9.7 8.1V11.2H12.8C13.8 11.2 14.3 10.6 14.3 9.6C14.3 8.7 13.8 8.1 12.8 8.1H9.7Z"/></svg>`)),
	}
}

func providerIconSVG(id string) *mui.SVG {
	if providerSVGs == nil {
		return nil
	}
	return providerSVGs[id]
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

// renderPageHeading renders a calm, borderless title row directly on the canvas (no double top bars).
func renderPageHeading(title string, actions func()) {
	mui.Row().Style(
		s.Width(s.Fill),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(12),
		s.Padding(0, 0, 4, 0),
	).Children(func() {
		mui.Text(title).Style(StPageTitle)
		if actions != nil {
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(actions)
		}
	})
}

// renderRailSectionLabel renders a quiet section header inside a 226px left navigation rail.
func renderRailSectionLabel(label string, trailing func()) {
	mui.Row().Style(
		s.Width(s.Fill),
		s.Padding(8, 10, 4, 10),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
	).Children(func() {
		mui.Text(label).Style(s.FontSize(11), s.FontWeight(s.Semibold), s.TextColor(ColTextSubtle))
		if trailing != nil {
			trailing()
		}
	})
}

// renderSwitch renders a calm 34x20 animated toggle pill matching the approved flat-first design.
func renderSwitch(checked bool, disabled bool, label string, onToggle func()) {
	trackBg := s.RGBA(255, 255, 255, 0.14)
	justify := s.Start
	if checked {
		trackBg = ColAccent
		justify = s.End
	}
	btn := mui.ButtonBase().Label(label).Disabled(disabled).Style(
		s.Width(34),
		s.Height(20),
		s.Padding(2),
		s.Radius(10),
		s.Align(s.Center),
		s.Justify(justify),
		s.Background(trackBg),
		s.Hover(s.Background(trackBg)),
		s.Pressed(s.Background(trackBg)),
		s.Cursor(s.CursorPointer),
		s.NoShrink(true),
		s.Disabled(s.Opacity(0.45), s.Cursor(s.CursorDefault)),
		mui.Animate(trControl),
	)
	btn.OnClick(func() {
		if !disabled && onToggle != nil {
			onToggle()
		}
	})
	btn.Children(func() {
		mui.Box().Style(
			s.Width(16),
			s.Height(16),
			s.Radius(8),
			s.Background(s.Hex("#FFFFFF")),
		)
	})
}

// renderFlatSecretInput renders a single-layer 38px flat API Key field directly on the canvas
// with an integrated right-aligned eye reveal/mask toggle button (zero card-in-card wrapping).
func renderFlatSecretInput(sig *mui.Signal[string], reveal *mui.Signal[bool], placeholder string, onChange func()) {
	mui.Row().Style(
		s.Width(s.Fill),
		s.Height(38),
		s.Padding(0, 6, 0, 12),
		s.Align(s.Center),
		s.Gap(6),
		s.Radius(10),
		s.Background(ColInput),
		s.BorderWidth(1),
		s.BorderColor(ColInputBorder),
		s.FocusWithin(s.BorderColor(ColInputFocus)),
		mui.Animate(trControl),
	).Children(func() {
		inp := mui.TextInput(sig).
			Placeholder(placeholder).
			Password(func() bool { return !reveal.Get() }).
			Style(
				s.Grow(1),
				s.Width(0),
				s.Height(34),
				s.Padding(0),
				s.FontSize(12),
				s.Background(s.Transparent),
				s.BorderWidth(0),
				s.TextColor(ColText),
			)
		if onChange != nil {
			inp.OnChange(onChange)
		}
		mui.ButtonBase().
			Label(func() string {
				if reveal.Get() {
					return "隐藏密钥"
				}
				return "显示密钥"
			}).
			Tooltip(func() string {
				if reveal.Get() {
					return "隐藏密钥"
				}
				return "显示密钥"
			}).
			Style(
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
				s.Pressed(s.Background(ColSoftBtnBg), s.TextColor(ColText)),
				mui.Animate(trControl),
			).
			OnClick(func() {
				reveal.Set(!reveal.Peek())
			}).
			Children(func() {
				mui.Dynamic(func() {
					ic := svgEye
					if reveal.Get() {
						ic = svgEyeOff
					}
					mui.Icon(ic).Style(s.Width(15), s.Height(15))
				})
			})
	})
}

func renderDot(col s.Color) {
	mui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(col), s.NoShrink(true))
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

func renderGroupDivider() {
	mui.Box().Style(s.Width(s.Fill), s.Padding(0, 16)).Children(func() {
		mui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(ColRowDivider))
	})
}

func renderSmallSpinner(size float32, col s.Color) mui.Element {
	if size <= 0 {
		size = 14
	}
	el := mui.Box().Style(s.Width(size), s.Height(size), s.NoShrink(true))
	el.Draw(func(pt *mui.Painter, r mui.Rect) {
		cx := r.X + r.W/2
		cy := r.Y + r.H/2
		strokeW := max(float32(1.4), min(float32(2.0), size*0.14))
		rad := min(r.W, r.H)/2 - strokeW*0.5 - 0.5
		if rad < 2.2 {
			rad = 2.2
		}
		var track mui.Path
		track.Circle(cx, cy, rad)
		pt.StrokePath(&track, strokeW, col.Alpha(0.24))

		deg := float32(0)
		if !pt.ReduceMotion() {
			const periodMs = 850.0
			ms := float64(pt.Now().UnixMilli() % int64(periodMs))
			deg = float32(ms / periodMs * 360.0)
			pt.AnimationFrame()
		}
		var arc mui.Path
		arc.Circle(cx, cy, rad).Cap(mui.RoundCap).Trim(0, 0.30)
		pt.Transform(mui.Rotation(deg).Around(cx, cy), func() {
			pt.StrokePath(&arc, strokeW, col)
		})
	})
	return el
}
