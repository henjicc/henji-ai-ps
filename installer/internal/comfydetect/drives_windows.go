//go:build windows

package comfydetect

import (
	"fmt"

	"golang.org/x/sys/windows"
)

// listFixedDriveRootsOS enumerates local fixed Windows drive roots (e.g. `C:\`, `D:\`)
// while skipping optical, network, and removable drives so auto-scan never stalls.
func listFixedDriveRootsOS() []string {
	mask, err := windows.GetLogicalDrives()
	if err != nil || mask == 0 {
		return nil
	}
	var roots []string
	for i := 0; i < 26; i++ {
		if mask&(1<<uint(i)) == 0 {
			continue
		}
		root := fmt.Sprintf("%c:\\", 'A'+i)
		ptr, err := windows.UTF16PtrFromString(root)
		if err != nil {
			continue
		}
		if windows.GetDriveType(ptr) == windows.DRIVE_FIXED {
			roots = append(roots, root)
		}
	}
	return roots
}
