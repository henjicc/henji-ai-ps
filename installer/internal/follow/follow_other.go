//go:build !windows && !darwin

package follow

// Start is not implemented on this platform yet; the window simply floats.
func Start(uintptr) *Follower { return &Follower{} }

type Follower struct{}

func (*Follower) SetTarget(int)                      {}
func (*Follower) SetOnStateChange(func(WindowState)) {}
func (*Follower) SetOnDockChange(func(Edge))         {}
func (*Follower) DockEdge() Edge                     { return EdgeNone }
func (*Follower) ToggleDock()                        {}
func (*Follower) IsCollapsed() bool                  { return false }
func (*Follower) SetCustomCollapsed(bool)            {}
func (*Follower) SetOnCollapsedChange(func(bool))    {}
func (*Follower) SetOnForegroundReturn(func())       {}
func (*Follower) SetCollapsed(bool, int) bool        { return false }
func (*Follower) BeginBallDrag()                       {}
func (*Follower) UpdateBallDrag()                      {}
func (*Follower) EndBallDrag()                         {}
func (*Follower) NotifyMoveSizeEnd()                   {}
func (*Follower) SelfThreadID() uint32                 { return 0 }
func (*Follower) SelfHWND() uintptr                    { return 0 }
func (*Follower) SetActivationHooks(func(), func(uint32)) {}
func (*Follower) SetWorkspaceHint(Rect, Rect)             {}
func (*Follower) SetWorkspaceRequester(func())            {}
func (*Follower) Restore(WindowState)                     {}
func (*Follower) Present()                           {}
func (*Follower) FocusHost()                         {}
func (*Follower) ActivateForTextInput() bool         { return false }
func (*Follower) RestoreHostFocus()                  {}
func (*Follower) Stop()                              {}
