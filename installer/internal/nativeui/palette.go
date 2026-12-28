package nativeui

import (
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// ThemeName identifies Photoshop's 4 UI brightness presets.
type ThemeName string

const (
	ThemeDarkest ThemeName = "darkest"
	ThemeDark    ThemeName = "dark"
	ThemeMedium  ThemeName = "medium"
	ThemeLight   ThemeName = "light"
)

// NormalizeTheme maps raw host theme strings onto one of the 4 PS brightness presets.
func NormalizeTheme(raw string) ThemeName {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "darkest":
		return ThemeDarkest
	case "medium":
		return ThemeMedium
	case "light", "lightest":
		return ThemeLight
	default:
		return ThemeDark
	}
}

// PSPalette mirrors Photoshop's 4 Spectrum brightness themes (src/webview/styles/ps-theme.css).
type PSPalette struct {
	Name ThemeName
	Dark bool

	Bg               s.Color
	HeaderBg         s.Color
	SectionHeaderBg  s.Color
	Surface          s.Color
	SurfaceHover     s.Color
	SurfaceActive    s.Color
	GhostHover       s.Color
	GhostPressed     s.Color
	CardBg           s.Color
	CardBgHover      s.Color
	InputBg          s.Color
	InputBorder      s.Color
	InputBorderHover s.Color
	MenuBg           s.Color
	MenuHover        s.Color
	Border           s.Color
	Divider          s.Color

	Text        s.Color
	TextMuted   s.Color
	TextSubtle  s.Color
	Placeholder s.Color

	Accent       s.Color
	AccentHover  s.Color
	AccentActive s.Color
	AccentSoft   s.Color
	OnAccent     s.Color
	Link         s.Color

	Danger        s.Color
	DangerText    s.Color
	DangerSoft    s.Color
	Success       s.Color
	Warning       s.Color
	WarningBg     s.Color
	WarningBorder s.Color

	MentionBg     s.Color
	MentionBorder s.Color
	MentionText   s.Color

	Shadow      s.Color
	ScrollThumb s.Color
	ScrollHover s.Color
	BallBg      s.Color
	BrandCyan   s.Color
}

var (
	accentBlue       = s.Hex("#1473E6")
	accentBlueHover  = s.Hex("#0D66D0")
	accentBlueActive = s.Hex("#095ABA")
	accentBlueSoft   = s.RGBA(20, 115, 230, 0.22)
	brandCyan        = s.Hex("#09A8F7")
	ballDarkBg       = s.Hex("#111827")
)

// PaletteFor returns the calibrated Photoshop-native color tokens for theme.
func PaletteFor(theme ThemeName) PSPalette {
	switch theme {
	case ThemeDarkest:
		return PSPalette{
			Name:             ThemeDarkest,
			Dark:             true,
			Bg:               s.Hex("#323232"),
			HeaderBg:         s.Hex("#262626"),
			SectionHeaderBg:  s.Hex("#2B2B2B"),
			Surface:          s.Hex("#262626"),
			SurfaceHover:     s.Hex("#383838"),
			SurfaceActive:    s.Hex("#212121"),
			GhostHover:       s.RGBA(255, 255, 255, 0.08),
			GhostPressed:     s.RGBA(255, 255, 255, 0.14),
			CardBg:           s.RGBA(255, 255, 255, 0.04),
			CardBgHover:      s.RGBA(255, 255, 255, 0.08),
			InputBg:          s.Hex("#1C1C1C"),
			InputBorder:      s.RGBA(255, 255, 255, 0.12),
			InputBorderHover: s.RGBA(255, 255, 255, 0.26),
			MenuBg:           s.Hex("#222222"),
			MenuHover:        s.RGBA(255, 255, 255, 0.10),
			Border:           s.RGBA(255, 255, 255, 0.10),
			Divider:          s.RGBA(255, 255, 255, 0.08),
			Text:             s.Hex("#E6E6E6"),
			TextMuted:        s.Hex("#A8A8A8"),
			TextSubtle:       s.Hex("#828282"),
			Placeholder:      s.Hex("#6E6E6E"),
			Accent:           accentBlue,
			AccentHover:      accentBlueHover,
			AccentActive:     accentBlueActive,
			AccentSoft:       accentBlueSoft,
			OnAccent:         s.Hex("#FFFFFF"),
			Link:             s.Hex("#6AB0FF"),
			Danger:           s.Hex("#E34850"),
			DangerText:       s.Hex("#F3888D"),
			DangerSoft:       s.RGBA(227, 72, 80, 0.14),
			Success:          s.Hex("#45C867"),
			Warning:          s.Hex("#F59E0B"),
			WarningBg:        s.RGBA(235, 168, 52, 0.14),
			WarningBorder:    s.RGBA(235, 168, 52, 0.32),
			MentionBg:        s.RGBA(20, 115, 230, 0.24),
			MentionBorder:    s.RGBA(106, 176, 255, 0.45),
			MentionText:      s.Hex("#88C4FF"),
			Shadow:           s.RGBA(0, 0, 0, 0.60),
			ScrollThumb:      s.RGBA(255, 255, 255, 0.20),
			ScrollHover:      s.RGBA(255, 255, 255, 0.36),
			BallBg:           ballDarkBg,
			BrandCyan:        brandCyan,
		}
	case ThemeMedium:
		return PSPalette{
			Name:             ThemeMedium,
			Dark:             false,
			Bg:               s.Hex("#B8B8B8"),
			HeaderBg:         s.Hex("#A6A6A6"),
			SectionHeaderBg:  s.Hex("#ADADAD"),
			Surface:          s.Hex("#C8C8C8"),
			SurfaceHover:     s.Hex("#D4D4D4"),
			SurfaceActive:    s.Hex("#B0B0B0"),
			GhostHover:       s.RGBA(0, 0, 0, 0.07),
			GhostPressed:     s.RGBA(0, 0, 0, 0.12),
			CardBg:           s.RGBA(255, 255, 255, 0.35),
			CardBgHover:      s.RGBA(255, 255, 255, 0.55),
			InputBg:          s.Hex("#E8E8E8"),
			InputBorder:      s.RGBA(0, 0, 0, 0.22),
			InputBorderHover: s.RGBA(0, 0, 0, 0.38),
			MenuBg:           s.Hex("#EFEFEF"),
			MenuHover:        s.RGBA(0, 0, 0, 0.08),
			Border:           s.RGBA(0, 0, 0, 0.18),
			Divider:          s.RGBA(0, 0, 0, 0.12),
			Text:             s.Hex("#222222"),
			TextMuted:        s.Hex("#464646"),
			TextSubtle:       s.Hex("#5C5C5C"),
			Placeholder:      s.Hex("#6E6E6E"),
			Accent:           accentBlue,
			AccentHover:      accentBlueHover,
			AccentActive:     accentBlueActive,
			AccentSoft:       s.RGBA(20, 115, 230, 0.16),
			OnAccent:         s.Hex("#FFFFFF"),
			Link:             s.Hex("#0D5EC2"),
			Danger:           s.Hex("#E34850"),
			DangerText:       s.Hex("#9E1C22"),
			DangerSoft:       s.RGBA(227, 72, 80, 0.14),
			Success:          s.Hex("#1E8E3E"),
			Warning:          s.Hex("#B45309"),
			WarningBg:        s.RGBA(235, 168, 52, 0.18),
			WarningBorder:    s.RGBA(180, 83, 9, 0.35),
			MentionBg:        s.RGBA(20, 115, 230, 0.16),
			MentionBorder:    s.RGBA(13, 94, 194, 0.42),
			MentionText:      s.Hex("#0B4FA3"),
			Shadow:           s.RGBA(0, 0, 0, 0.24),
			ScrollThumb:      s.RGBA(0, 0, 0, 0.25),
			ScrollHover:      s.RGBA(0, 0, 0, 0.42),
			BallBg:           ballDarkBg,
			BrandCyan:        brandCyan,
		}
	case ThemeLight:
		return PSPalette{
			Name:             ThemeLight,
			Dark:             false,
			Bg:               s.Hex("#F0F0F0"),
			HeaderBg:         s.Hex("#E0E0E0"),
			SectionHeaderBg:  s.Hex("#E6E6E6"),
			Surface:          s.Hex("#E4E4E4"),
			SurfaceHover:     s.Hex("#DADADA"),
			SurfaceActive:    s.Hex("#D0D0D0"),
			GhostHover:       s.RGBA(0, 0, 0, 0.06),
			GhostPressed:     s.RGBA(0, 0, 0, 0.11),
			CardBg:           s.RGBA(0, 0, 0, 0.04),
			CardBgHover:      s.RGBA(0, 0, 0, 0.07),
			InputBg:          s.Hex("#FFFFFF"),
			InputBorder:      s.RGBA(0, 0, 0, 0.20),
			InputBorderHover: s.RGBA(0, 0, 0, 0.36),
			MenuBg:           s.Hex("#FFFFFF"),
			MenuHover:        s.RGBA(0, 0, 0, 0.06),
			Border:           s.RGBA(0, 0, 0, 0.14),
			Divider:          s.RGBA(0, 0, 0, 0.10),
			Text:             s.Hex("#1F1F1F"),
			TextMuted:        s.Hex("#545454"),
			TextSubtle:       s.Hex("#737373"),
			Placeholder:      s.Hex("#8A8A8A"),
			Accent:           accentBlue,
			AccentHover:      accentBlueHover,
			AccentActive:     accentBlueActive,
			AccentSoft:       s.RGBA(20, 115, 230, 0.14),
			OnAccent:         s.Hex("#FFFFFF"),
			Link:             s.Hex("#1473E6"),
			Danger:           s.Hex("#E34850"),
			DangerText:       s.Hex("#B8252C"),
			DangerSoft:       s.RGBA(227, 72, 80, 0.12),
			Success:          s.Hex("#1E8E3E"),
			Warning:          s.Hex("#B45309"),
			WarningBg:        s.RGBA(235, 168, 52, 0.16),
			WarningBorder:    s.RGBA(180, 83, 9, 0.32),
			MentionBg:        s.RGBA(20, 115, 230, 0.12),
			MentionBorder:    s.RGBA(20, 115, 230, 0.38),
			MentionText:      s.Hex("#0D5EC2"),
			Shadow:           s.RGBA(0, 0, 0, 0.18),
			ScrollThumb:      s.RGBA(0, 0, 0, 0.20),
			ScrollHover:      s.RGBA(0, 0, 0, 0.38),
			BallBg:           ballDarkBg,
			BrandCyan:        brandCyan,
		}
	default: // ThemeDark
		return PSPalette{
			Name:             ThemeDark,
			Dark:             true,
			Bg:               s.Hex("#535353"),
			HeaderBg:         s.Hex("#424242"),
			SectionHeaderBg:  s.Hex("#494949"),
			Surface:          s.Hex("#3D3D3D"),
			SurfaceHover:     s.Hex("#4E4E4E"),
			SurfaceActive:    s.Hex("#373737"),
			GhostHover:       s.RGBA(255, 255, 255, 0.08),
			GhostPressed:     s.RGBA(255, 255, 255, 0.14),
			CardBg:           s.RGBA(0, 0, 0, 0.16),
			CardBgHover:      s.RGBA(255, 255, 255, 0.06),
			InputBg:          s.Hex("#262626"),
			InputBorder:      s.RGBA(255, 255, 255, 0.14),
			InputBorderHover: s.RGBA(255, 255, 255, 0.28),
			MenuBg:           s.Hex("#2B2B2B"),
			MenuHover:        s.RGBA(255, 255, 255, 0.10),
			Border:           s.RGBA(255, 255, 255, 0.11),
			Divider:          s.RGBA(255, 255, 255, 0.08),
			Text:             s.Hex("#E8E8E8"),
			TextMuted:        s.Hex("#BDBDBD"),
			TextSubtle:       s.Hex("#969696"),
			Placeholder:      s.Hex("#7A7A7A"),
			Accent:           accentBlue,
			AccentHover:      accentBlueHover,
			AccentActive:     accentBlueActive,
			AccentSoft:       accentBlueSoft,
			OnAccent:         s.Hex("#FFFFFF"),
			Link:             s.Hex("#6AB0FF"),
			Danger:           s.Hex("#E34850"),
			DangerText:       s.Hex("#F3888D"),
			DangerSoft:       s.RGBA(227, 72, 80, 0.14),
			Success:          s.Hex("#45C867"),
			Warning:          s.Hex("#F59E0B"),
			WarningBg:        s.RGBA(235, 168, 52, 0.14),
			WarningBorder:    s.RGBA(235, 168, 52, 0.32),
			MentionBg:        s.RGBA(20, 115, 230, 0.26),
			MentionBorder:    s.RGBA(106, 176, 255, 0.48),
			MentionText:      s.Hex("#88C4FF"),
			Shadow:           s.RGBA(0, 0, 0, 0.48),
			ScrollThumb:      s.RGBA(255, 255, 255, 0.22),
			ScrollHover:      s.RGBA(255, 255, 255, 0.38),
			BallBg:           ballDarkBg,
			BrandCyan:        brandCyan,
		}
	}
}

// BuildTheme builds a MyGo 1.0 *ui.Theme synchronized with p.
func BuildTheme(p PSPalette) *ui.Theme {
	t := ui.LightTheme()
	if p.Dark {
		t = ui.DarkTheme()
	}
	t.Dark = p.Dark
	t.Background = p.Bg
	t.Surface = p.Surface
	t.SurfaceHover = p.SurfaceHover
	t.SurfacePressed = p.SurfaceActive
	t.Text = p.Text
	t.TextMuted = p.TextMuted
	t.Border = p.Border
	t.BorderStrong = p.InputBorderHover
	t.Accent = p.Accent
	t.InactiveAccent = p.Accent
	t.AccentHover = p.AccentHover
	t.AccentPressed = p.AccentActive
	t.AccentText = p.OnAccent
	t.Danger = p.Danger
	t.Warning = p.Warning
	t.Success = p.Success
	t.Selection = p.AccentSoft
	t.Focus = p.Accent.Alpha(0.55)
	t.Radius = 6
	t.FontSize = 12
	t.ScrollbarWidth = 5
	t.Scrollbar = p.ScrollThumb
	t.ScrollbarStyle = ui.ScrollbarStyle{
		TrackWidth: 7,
		ThumbWidth: 5,
		Radius:     3,
		MinLength:  24,
		Thumb:      p.ScrollThumb,
		Hover:      p.ScrollHover,
		Active:     p.ScrollHover,
	}
	t.TooltipDelay = 300 * time.Millisecond
	return t
}
