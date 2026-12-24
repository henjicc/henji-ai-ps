//go:build !windows

package follow

// Start is not implemented on this platform yet; the window simply floats.
func Start(uintptr) *Follower { return &Follower{} }

type Follower struct{}

func (*Follower) SetTarget(int) {}
func (*Follower) Stop()         {}
