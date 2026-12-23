//go:build windows

package ui

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

const dwmwaBorderColor = 34

// needsDrawnOutline colors the system frame and reports whether that is unsupported (Windows 10).
func needsDrawnOutline(hwnd uintptr) bool {
	c := ColWindowOutline
	colorRef := uint32(c.R) | uint32(c.G)<<8 | uint32(c.B)<<16
	err := windows.DwmSetWindowAttribute(windows.HWND(hwnd), dwmwaBorderColor, unsafe.Pointer(&colorRef), uint32(unsafe.Sizeof(colorRef)))
	return err != nil
}
