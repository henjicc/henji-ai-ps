package brand

import _ "embed"

// MarkSVG is the compact Henji AI brand mark SVG used by the native companion
// titlebar, floating ball, and onboarding hero without embedding installer templates.
//
//go:embed brand-mark.svg
var MarkSVG []byte
