//go:build embed_companion_ui

package main

import (
	"embed"
	"io/fs"
)

//go:embed all:payload/web
var embeddedCompanionWeb embed.FS

func resolveFrontendFS() fs.FS {
	sub, err := fs.Sub(embeddedCompanionWeb, "payload/web")
	if err != nil {
		return nil
	}
	return sub
}
