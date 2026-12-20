//go:build !windows && !darwin

package comfydetect

// DiscoverRunning is currently a no-op on non-Windows targets.
func DiscoverRunning() []RunningComfy {
	return nil
}
