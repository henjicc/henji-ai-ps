//go:build darwin

package follow

import (
	"os"
	"testing"
)

func TestDarwinAPIsLoadAndScreenQueries(t *testing.T) {
	api := loadDarwinAPIs()
	if api == nil || !api.ready {
		t.Fatal("loadDarwinAPIs failed on macOS (check purego Dlsym symbol names)")
	}
	screens, primary := queryAllMonitorsQuartz(api)
	if len(screens) == 0 || primary.Empty() {
		t.Fatalf("expected non-empty display bounds, screens=%v primary=%+v", screens, primary)
	}
	// Querying CGWindowListCopyWindowInfo for our own PID must not crash or leak.
	_, _, _ = queryMainWindowQuartz(api, int32(os.Getpid()))
}
