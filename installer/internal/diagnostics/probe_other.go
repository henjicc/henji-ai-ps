//go:build !windows && !darwin

package diagnostics

import "context"

func probeHost(_ context.Context) HostProbe {
	return HostProbe{}
}
