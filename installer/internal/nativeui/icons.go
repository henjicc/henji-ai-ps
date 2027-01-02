package nativeui

import (
	"fmt"
	"strings"
	"sync"

	"github.com/egoist/mygo/ui"
	"github.com/henjicc/henji-ai-ps/installer/assets/brand"
)

// IconName identifies crisp Lucide-style monochrome UI vector icons.
type IconName string

const (
	IconSettings      IconName = "settings"
	IconChevronDown   IconName = "chevron-down"
	IconChevronRight  IconName = "chevron-right"
	IconChevronLeft   IconName = "chevron-left"
	IconSearch        IconName = "search"
	IconX             IconName = "x"
	IconPlus          IconName = "plus"
	IconTrash         IconName = "trash"
	IconCheck         IconName = "check"
	IconCopy          IconName = "copy"
	IconDownload      IconName = "download"
	IconExternalLink  IconName = "external-link"
	IconEye           IconName = "eye"
	IconEyeOff        IconName = "eye-off"
	IconSparkles      IconName = "sparkles"
	IconUndo          IconName = "undo"
	IconRefresh       IconName = "refresh"
	IconImage         IconName = "image"
	IconLayers        IconName = "layers"
	IconLayout        IconName = "layout"
	IconEraser        IconName = "eraser"
	IconExpand        IconName = "expand"
	IconZoomIn        IconName = "zoom-in"
	IconZoomOut       IconName = "zoom-out"
	IconMaximize      IconName = "maximize"
	IconFolder        IconName = "folder"
	IconUpload        IconName = "upload"
	IconAlertTriangle IconName = "alert-triangle"
	IconInfo          IconName = "info"
	IconSliders       IconName = "sliders"
	IconDock          IconName = "dock"
	IconCollapse      IconName = "collapse"
	IconPlay          IconName = "play"
	IconCrop          IconName = "crop"
	IconArrowUpRight  IconName = "arrow-up-right"
	IconClipboard     IconName = "clipboard"
	IconCloud         IconName = "cloud"
	IconCpu            IconName = "cpu"
	IconComfy          IconName = "comfy"
	IconRotateCcw      IconName = "rotate-ccw"
	IconBookmark       IconName = "bookmark"
	IconMoreHorizontal IconName = "more-horizontal"
	IconPin            IconName = "pin"
	IconEdit           IconName = "edit"
	IconReplace        IconName = "replace"
)

var iconPaths = map[IconName]string{
	IconSettings:      `<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>`,
	IconChevronDown:   `<polyline points="6 9 12 15 18 9"/>`,
	IconChevronRight:  `<polyline points="9 18 15 12 9 6"/>`,
	IconChevronLeft:   `<polyline points="15 18 9 12 15 6"/>`,
	IconSearch:        `<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>`,
	IconX:             `<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>`,
	IconPlus:          `<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>`,
	IconTrash:         `<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>`,
	IconCheck:         `<polyline points="20 6 9 17 4 12"/>`,
	IconCopy:          `<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`,
	IconDownload:      `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>`,
	IconExternalLink:  `<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>`,
	IconEye:           `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>`,
	IconEyeOff:        `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/>`,
	IconSparkles:      `<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/>`,
	IconUndo:          `<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>`,
	IconRefresh:       `<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>`,
	IconImage:         `<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>`,
	IconLayers:        `<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>`,
	IconLayout:        `<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/>`,
	IconEraser:        `<path d="M20 20H7L3 16c-.6-.6-.6-1.5 0-2.1l10-10c.6-.6 1.5-.6 2.1 0l6 6c.6.6.6 1.5 0 2.1L13 20"/><path d="M6 11l7 7"/>`,
	IconExpand:        `<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>`,
	IconZoomIn:        `<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/>`,
	IconZoomOut:       `<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/>`,
	IconMaximize:      `<path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/>`,
	IconFolder:        `<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>`,
	IconUpload:        `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>`,
	IconAlertTriangle: `<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>`,
	IconInfo:          `<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>`,
	IconSliders:       `<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>`,
	IconDock:          `<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="15" y1="4" x2="15" y2="20"/>`,
	IconCollapse:      `<line x1="19" y1="4" x2="19" y2="20"/><line x1="4" y1="12" x2="15" y2="12"/><polyline points="11 8 15 12 11 16"/>`,
	IconPlay:          `<polygon points="5 3 19 12 5 21 5 3"/>`,
	IconCrop:          `<path d="M6.13 1L6 16a2 2 0 0 0 2 2h15"/><path d="M1 6.13L16 6a2 2 0 0 1 2 2v15"/>`,
	IconArrowUpRight:  `<line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/>`,
	IconClipboard:     `<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/>`,
	IconCloud:         `<path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>`,
	IconCpu:            `<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/>`,
	IconRotateCcw:      `<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>`,
	IconBookmark:       `<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>`,
	IconMoreHorizontal: `<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>`,
	IconPin:            `<line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/>`,
	IconEdit:           `<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>`,
	IconReplace:        `<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>`,
}

// IconSet caches parsed *ui.SVG objects for UI chrome icons, the Henji brand mark,
// and official provider brand icons fetched from @henjicc/ai-sdk/icons.
type IconSet struct {
	BrandMark       *ui.SVG
	ComfyMark       *ui.SVG
	runningHubDark  *ui.SVG
	runningHubLight *ui.SVG

	mu            sync.RWMutex
	uiIcons       map[IconName]*ui.SVG
	providerDark  map[string]*ui.SVG
	providerLight map[string]*ui.SVG
}

// NewIconSet parses built-in UI vector icons and brand marks once.
func NewIconSet() *IconSet {
	set := &IconSet{
		uiIcons:       make(map[IconName]*ui.SVG, len(iconPaths)),
		providerDark:  map[string]*ui.SVG{},
		providerLight: map[string]*ui.SVG{},
	}
	if svg, err := ui.ParseSVG(brand.MarkSVG); err == nil {
		set.BrandMark = svg
	}
	comfySVG := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><g transform="translate(2.929 2.344) scale(0.8046)"><path fill="currentColor" fill-rule="evenodd" d="M5.485 23.76c-.568 0-1.026-.207-1.325-.598-.307-.402-.387-.964-.22-1.54l.672-2.315a.605.605 0 00-.1-.536.622.622 0 00-.494-.243H2.085c-.568 0-1.026-.207-1.325-.598-.307-.403-.387-.964-.22-1.54l2.31-7.917.255-.87c.343-1.18 1.592-2.14 2.786-2.14h2.313c.276 0 .519-.18.595-.442l.764-2.633C9.906 1.208 11.155.249 12.35.249l4.945-.008h3.62c.568 0 1.027.206 1.325.597.307.402.387.964.22 1.54l-1.035 3.566c-.343 1.178-1.593 2.137-2.787 2.137l-4.956.01H11.37a.618.618 0 00-.594.441l-1.928 6.604a.605.605 0 00.1.537c.118.153.3.243.495.243l3.275-.006h3.61c.568 0 1.026.206 1.325.598.307.402.387.964.22 1.54l-1.036 3.565c-.342 1.179-1.592 2.138-2.786 2.138l-4.957.01h-3.61z"/></g></svg>`
	if svg, err := ui.ParseSVG([]byte(comfySVG)); err == nil {
		set.ComfyMark = svg
	}
	const rhLetterPath = `M7.5 6.2H13C15.1 6.2 16.5 7.6 16.5 9.6C16.5 11.2 15.6 12.4 14.1 12.8L17 17.8H14.6L12 13.2H9.7V17.8H7.5V6.2ZM9.7 8.1V11.2H12.8C13.8 11.2 14.3 10.6 14.3 9.6C14.3 8.7 13.8 8.1 12.8 8.1H9.7Z`
	if svg, err := ui.ParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><rect x="1.5" y="1.5" width="21" height="21" rx="5.5" fill="#2B2D33" stroke="#454852" stroke-width="1.2"/><path fill="#EAEAEA" fill-rule="evenodd" d="` + rhLetterPath + `"/></svg>`)); err == nil {
		set.runningHubDark = svg
	}
	if svg, err := ui.ParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><rect x="1.5" y="1.5" width="21" height="21" rx="5.5" fill="#E5E7EB" stroke="#C5C9D0" stroke-width="1.2"/><path fill="#262626" fill-rule="evenodd" d="` + rhLetterPath + `"/></svg>`)); err == nil {
		set.runningHubLight = svg
	}
	for name, body := range iconPaths {
		raw := fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">%s</svg>`, body)
		if svg, err := ui.ParseSVG([]byte(raw)); err == nil {
			set.uiIcons[name] = svg
		}
	}
	return set
}

// Get returns a parsed monochrome UI icon SVG.
func (s *IconSet) Get(name IconName) *ui.SVG {
	if s == nil {
		return nil
	}
	if name == IconComfy {
		return s.ComfyMark
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.uiIcons[name]
}

// LoadProviderSVGs parses the official brand SVG catalog returned by icons.getProviderSvgs.
func (s *IconSet) LoadProviderSVGs(darkMap, lightMap map[string]string) {
	if s == nil {
		return
	}
	dParsed := make(map[string]*ui.SVG, len(darkMap))
	for k, raw := range darkMap {
		if svg, err := ui.ParseSVG([]byte(raw)); err == nil {
			dParsed[strings.ToLower(k)] = svg
		}
	}
	lParsed := make(map[string]*ui.SVG, len(lightMap))
	for k, raw := range lightMap {
		if svg, err := ui.ParseSVG([]byte(raw)); err == nil {
			lParsed[strings.ToLower(k)] = svg
		}
	}
	s.mu.Lock()
	s.providerDark = dParsed
	s.providerLight = lParsed
	s.mu.Unlock()
}

// ProviderIcon returns the official brand SVG for providerId calibrated to theme dark/light.
func (s *IconSet) ProviderIcon(providerID string, dark bool) *ui.SVG {
	if s == nil || providerID == "" {
		return nil
	}
	id := strings.ToLower(strings.TrimSpace(providerID))
	s.mu.RLock()
	defer s.mu.RUnlock()
	if dark {
		if svg := s.providerDark[id]; svg != nil {
			return svg
		}
		if svg := s.providerLight[id]; svg != nil {
			return svg
		}
		if id == "runninghub" {
			return s.runningHubDark
		}
		return nil
	}
	if svg := s.providerLight[id]; svg != nil {
		return svg
	}
	if svg := s.providerDark[id]; svg != nil {
		return svg
	}
	if id == "runninghub" {
		return s.runningHubLight
	}
	return nil
}
