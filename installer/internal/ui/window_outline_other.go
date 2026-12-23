//go:build !windows

package ui

func needsDrawnOutline(uintptr) bool { return false }
