//go:build !windows

package updater

import "os/exec"

func configureHiddenOTACmd(_ *exec.Cmd) {}
