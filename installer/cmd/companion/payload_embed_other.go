//go:build embed_companion_ui && !windows && !darwin

package main

import "errors"

func resolveCompanionPayload() (companionPayload, error) {
	return companionPayload{}, errors.New("embedded companion UI payload is only supported on Windows and macOS")
}
