//go:build windows

package main

import "golang.org/x/sys/windows"

// claimInstance reports false when the companion already runs. The bridge serves one client,
// so two instances would keep disconnecting each other.
func claimInstance() bool {
	name, _ := windows.UTF16PtrFromString(`Local\HenjiAIPhotoshopCompanion`)
	_, err := windows.CreateMutex(nil, false, name) // held until the process exits
	return err != windows.ERROR_ALREADY_EXISTS
}
