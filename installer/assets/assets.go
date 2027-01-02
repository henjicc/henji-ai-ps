package assets

import "embed"

//go:embed brand-mark.svg brand-tile.svg hjps-file.svg ps-tile.svg ps-nav.svg qr-qq-henji-ai-ps.svg runninghub-dark.svg runninghub-light.svg workflows-manifest.json templates/*.json skills/comfyui-control
var FS embed.FS

//go:embed runninghub-dark.svg
var RunningHubDarkSVG []byte

//go:embed runninghub-light.svg
var RunningHubLightSVG []byte
