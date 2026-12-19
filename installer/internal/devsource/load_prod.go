//go:build embed_payload

package devsource

// Load always returns an empty Config in production (`-tags embed_payload`) builds
// so untrusted directories or environment variables can never hijack embedded
// plugin payloads, ComfyUI nodes, or model manifests.
func Load() Config {
	return Config{}
}
