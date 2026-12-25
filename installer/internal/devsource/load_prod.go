//go:build embed_payload || embed_companion || embed_bridge

package devsource

// Load always returns an empty Config in production release builds (`embed_payload`,
// `embed_companion`, or `embed_bridge`) so untrusted directories or environment
// variables can never bypass the setup wizard or hijack embedded payloads.
func Load() Config {
	return Config{}
}
