package assets

import "embed"

//go:embed brand-mark.svg brand-tile.svg workflows-manifest.json templates/*.api.json
var FS embed.FS
