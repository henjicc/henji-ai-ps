package devsource

const (
	EnvDevConfig       = "HENJI_INSTALLER_DEV_CONFIG"
	EnvDevPluginDir    = "HENJI_DEV_PLUGIN_DIR"
	EnvDevNodeDir      = "HENJI_DEV_NODE_DIR"
	EnvDevManifestPath = "HENJI_DEV_MANIFEST_PATH"
	EnvDevTemplatesDir = "HENJI_DEV_TEMPLATES_DIR"
)

// Config controls optional local development overrides so developers can test
// installer flows against local repositories without publishing releases.
// Production release builds (`embed_payload`, `embed_companion`, or `embed_bridge`)
// disable overrides completely.
type Config struct {
	Enabled       bool   `json:"enabled"`
	ConfigPath    string `json:"-"`
	PluginDistDir string `json:"pluginDistDir,omitempty"`
	ComfyNodeDir  string `json:"comfyNodeDir,omitempty"`
	ManifestPath  string `json:"manifestPath,omitempty"`
	TemplatesDir  string `json:"templatesDir,omitempty"`
}
