package devsource

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

const (
	EnvDevConfig       = "HENJI_INSTALLER_DEV_CONFIG"
	EnvDevPluginDir    = "HENJI_DEV_PLUGIN_DIR"
	EnvDevNodeDir      = "HENJI_DEV_NODE_DIR"
	EnvDevManifestPath = "HENJI_DEV_MANIFEST_PATH"
	EnvDevTemplatesDir = "HENJI_DEV_TEMPLATES_DIR"
)

// Config controls optional local development overrides so developers can test
// installer flows against local repositories without publishing releases.
type Config struct {
	Enabled       bool   `json:"enabled"`
	ConfigPath    string `json:"-"`
	PluginDistDir string `json:"pluginDistDir,omitempty"`
	ComfyNodeDir  string `json:"comfyNodeDir,omitempty"`
	ManifestPath  string `json:"manifestPath,omitempty"`
	TemplatesDir  string `json:"templatesDir,omitempty"`
}

// Load discovers local development overrides from environment variables or a
// gitignored `.local-data/installer-dev.json` file above the working directory.
func Load() Config {
	var cfg Config

	configPath := strings.TrimSpace(os.Getenv(EnvDevConfig))
	if configPath == "" {
		configPath = findLocalDevConfig()
	}

	if configPath != "" {
		if raw, err := os.ReadFile(configPath); err == nil {
			var fileCfg Config
			if json.Unmarshal(raw, &fileCfg) == nil {
				baseDir := filepath.Dir(configPath)
				cfg = fileCfg
				cfg.ConfigPath = configPath
				cfg.PluginDistDir = resolveRelative(baseDir, cfg.PluginDistDir)
				cfg.ComfyNodeDir = resolveRelative(baseDir, cfg.ComfyNodeDir)
				cfg.ManifestPath = resolveRelative(baseDir, cfg.ManifestPath)
				cfg.TemplatesDir = resolveRelative(baseDir, cfg.TemplatesDir)
				if !cfg.Enabled && (cfg.PluginDistDir != "" || cfg.ComfyNodeDir != "" || cfg.ManifestPath != "" || cfg.TemplatesDir != "") {
					cfg.Enabled = true
				}
			}
		}
	}

	if v := strings.TrimSpace(os.Getenv(EnvDevPluginDir)); v != "" {
		cfg.PluginDistDir = v
		cfg.Enabled = true
	}
	if v := strings.TrimSpace(os.Getenv(EnvDevNodeDir)); v != "" {
		cfg.ComfyNodeDir = v
		cfg.Enabled = true
	}
	if v := strings.TrimSpace(os.Getenv(EnvDevManifestPath)); v != "" {
		cfg.ManifestPath = v
		cfg.Enabled = true
	}
	if v := strings.TrimSpace(os.Getenv(EnvDevTemplatesDir)); v != "" {
		cfg.TemplatesDir = v
		cfg.Enabled = true
	}

	return cfg
}

func resolveRelative(baseDir, p string) string {
	p = strings.TrimSpace(p)
	if p == "" || filepath.IsAbs(p) {
		return p
	}
	return filepath.Clean(filepath.Join(baseDir, p))
}

func findLocalDevConfig() string {
	candidates := make([]string, 0, 2)
	if wd, err := os.Getwd(); err == nil && wd != "" {
		candidates = append(candidates, wd)
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		candidates = append(candidates, filepath.Dir(exe))
	}

	for _, start := range candidates {
		dir := start
		for range 5 {
			p := filepath.Join(dir, ".local-data", "installer-dev.json")
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				return p
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return ""
}
