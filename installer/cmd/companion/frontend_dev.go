//go:build !embed_companion_ui

package main

import (
	"embed"
	"io/fs"
	"os"
	"path/filepath"
)

//go:embed web
var fallbackWeb embed.FS

func resolveFrontendFS() fs.FS {
	candidates := []string{}
	if envDir := os.Getenv("HENJI_COMPANION_WEB_DIR"); envDir != "" {
		candidates = append(candidates, envDir)
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(dir, "companion-web"),
			filepath.Join(dir, "..", "build", "companion-web"),
		)
	}
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(wd, "build", "companion-web"),
			filepath.Join(wd, "installer", "build", "companion-web"),
		)
	}
	for _, dir := range candidates {
		if _, err := os.Stat(filepath.Join(dir, "index.html")); err == nil {
			if _, err2 := os.Stat(filepath.Join(dir, "companion-bootstrap.js")); err2 == nil {
				return os.DirFS(dir)
			}
		}
	}
	sub, _ := fs.Sub(fallbackWeb, "web")
	return sub
}
