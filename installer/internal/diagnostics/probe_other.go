//go:build !windows

package diagnostics

import "context"

func probeHost(_ context.Context) HostProbe {
	return HostProbe{}
}
