package userprefs

import (
	"os"
	"strings"
	"testing"
)

func setupSyncTestEnv(t *testing.T, clock *int64) string {
	t.Helper()
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	origNow := comfySyncNow
	comfySyncNow = func() int64 { return *clock }
	t.Cleanup(func() { comfySyncNow = origNow })
	return tmp
}

func TestNormalizeSyncEndpointAndLoopback(t *testing.T) {
	validCases := []struct {
		raw      string
		want     string
		loopback bool
	}{
		{"http://127.0.0.1:8188", "http://127.0.0.1:8188", true},
		{"  HTTP://127.0.0.1:8188///  ", "http://127.0.0.1:8188", true},
		{"http://LOCALHOST:8000/", "http://localhost:8000", true},
		{"http://[::1]:8188/", "http://[::1]:8188", true},
		{"http://127.0.0.1:80/", "http://127.0.0.1", true},
		{"https://Comfy.Example.com:443/api/", "https://comfy.example.com/api", false},
		{"http://192.168.1.50:8188/?token=dropme#frag", "http://192.168.1.50:8188", false},
		{"http://0.0.0.0:8188", "http://0.0.0.0:8188", false},
	}
	for _, tc := range validCases {
		got, ok := NormalizeSyncEndpoint(tc.raw)
		if !ok || got != tc.want {
			t.Fatalf("NormalizeSyncEndpoint(%q) = (%q, %v), want (%q, true)", tc.raw, got, ok, tc.want)
		}
		if lb := IsLoopbackEndpoint(tc.raw); lb != tc.loopback {
			t.Fatalf("IsLoopbackEndpoint(%q) = %v, want %v", tc.raw, lb, tc.loopback)
		}
	}

	invalidCases := []string{
		"",
		"127.0.0.1:8188",
		"ftp://127.0.0.1:8188",
		"file:///C:/Users/demo",
		"http://user:pass@127.0.0.1:8188",
		"http://token@127.0.0.1:8188",
		"http://@127.0.0.1:8188",
		"http://",
		"http://127.0.0.1:0",
		"http://127.0.0.1:99999",
	}
	for _, raw := range invalidCases {
		if got, ok := NormalizeSyncEndpoint(raw); ok {
			t.Fatalf("NormalizeSyncEndpoint(%q) unexpectedly succeeded with %q", raw, got)
		}
		if IsLoopbackEndpoint(raw) {
			t.Fatalf("IsLoopbackEndpoint(%q) must be false", raw)
		}
	}
}

func TestComfySyncStateMachineAndRemoteProtection(t *testing.T) {
	now := int64(1000)
	setupSyncTestEnv(t, &now)

	// Missing file returns ok=false.
	if _, ok := LoadComfySync(); ok {
		t.Fatal("expected LoadComfySync to return false when file does not exist")
	}

	// Explicit installer sync writes endpoint, endpointUpdatedAt, autoEnableAt, and updatedBy.
	if err := UpdateComfySyncFromInstaller("http://127.0.0.1:8188/", true); err != nil {
		t.Fatalf("UpdateComfySyncFromInstaller(autoEnable=true) failed: %v", err)
	}
	st, ok := LoadComfySync()
	if !ok || st.SchemaVersion != ComfySyncSchemaVersion || st.Endpoint != "http://127.0.0.1:8188" ||
		st.EndpointUpdatedAt != 1000 || st.AutoEnableAt != 1000 || st.UpdatedBy != ComfySyncByInstaller {
		t.Fatalf("unexpected state after explicit sync: %+v (ok=%v)", st, ok)
	}

	// Passive update (autoEnable=false) refreshes endpointUpdatedAt while preserving AutoEnableAt.
	now = 2000
	if err := UpdateComfySyncFromInstaller("http://127.0.0.1:8199/", false); err != nil {
		t.Fatalf("UpdateComfySyncFromInstaller(autoEnable=false) failed: %v", err)
	}
	st, ok = LoadComfySync()
	if !ok || st.Endpoint != "http://127.0.0.1:8199" || st.EndpointUpdatedAt != 2000 ||
		st.AutoEnableAt != 1000 || st.UpdatedBy != ComfySyncByInstaller {
		t.Fatalf("expected AutoEnableAt=1000 preserved, got %+v (ok=%v)", st, ok)
	}

	// PS plugin writes a non-loopback remote LAN endpoint.
	if err := SaveComfySync(ComfySyncState{
		SchemaVersion:     ComfySyncSchemaVersion,
		Endpoint:          "http://192.168.1.50:8188",
		EndpointUpdatedAt: 3000,
		AutoEnableAt:      1000,
		UpdatedBy:         ComfySyncByPSPlugin,
	}); err != nil {
		t.Fatalf("SaveComfySync remote failed: %v", err)
	}

	// Passive installer probe/dir-switch (autoEnable=false) must NOT overwrite PS remote endpoint.
	now = 4000
	if err := UpdateComfySyncFromInstaller("http://127.0.0.1:8188", false); err != nil {
		t.Fatalf("UpdateComfySyncFromInstaller passive against remote failed: %v", err)
	}
	st, ok = LoadComfySync()
	if !ok || st.Endpoint != "http://192.168.1.50:8188" || st.EndpointUpdatedAt != 3000 ||
		st.UpdatedBy != ComfySyncByPSPlugin {
		t.Fatalf("passive installer update overwrote PS remote endpoint: %+v", st)
	}

	// Explicit workflow sync (autoEnable=true) MUST still write AutoEnableAt and update sync state.
	now = 5000
	if err := UpdateComfySyncFromInstaller("http://127.0.0.1:8188", true); err != nil {
		t.Fatalf("UpdateComfySyncFromInstaller explicit sync failed: %v", err)
	}
	st, ok = LoadComfySync()
	if !ok || st.AutoEnableAt != 5000 || st.Endpoint != "http://127.0.0.1:8188" || st.UpdatedBy != ComfySyncByInstaller {
		t.Fatalf("explicit sync failed to write AutoEnableAt: %+v", st)
	}

	// PS plugin loopback endpoint CAN be updated by passive installer update while keeping AutoEnableAt.
	if err := SaveComfySync(ComfySyncState{
		SchemaVersion:     ComfySyncSchemaVersion,
		Endpoint:          "http://127.0.0.1:8000",
		EndpointUpdatedAt: 5200,
		AutoEnableAt:      5000,
		UpdatedBy:         ComfySyncByPSPlugin,
	}); err != nil {
		t.Fatalf("SaveComfySync loopback failed: %v", err)
	}
	now = 5500
	if err := UpdateComfySyncFromInstaller("http://127.0.0.1:8188", false); err != nil {
		t.Fatalf("UpdateComfySyncFromInstaller passive against loopback failed: %v", err)
	}
	st, ok = LoadComfySync()
	if !ok || st.Endpoint != "http://127.0.0.1:8188" || st.EndpointUpdatedAt != 5500 ||
		st.AutoEnableAt != 5000 || st.UpdatedBy != ComfySyncByInstaller {
		t.Fatalf("passive update should update loopback PS endpoint and keep AutoEnableAt: %+v", st)
	}

	// Reject credentialed URL without corrupting existing file.
	now = 6000
	if err := UpdateComfySyncFromInstaller("http://user:secret@127.0.0.1:8188", true); err == nil {
		t.Fatal("expected credentialed endpoint to be rejected")
	}
	st, ok = LoadComfySync()
	if !ok || st.Endpoint != "http://127.0.0.1:8188" || st.AutoEnableAt != 5000 {
		t.Fatalf("rejected update mutated state: %+v", st)
	}

	// Unsupported schemaVersion is ignored by LoadComfySync.
	fp, err := comfySyncPath()
	if err != nil {
		t.Fatalf("comfySyncPath: %v", err)
	}
	if err := os.WriteFile(fp, []byte(`{"schemaVersion":99,"endpoint":"http://127.0.0.1:8188"}`), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if _, ok := LoadComfySync(); ok {
		t.Fatal("expected unsupported schemaVersion to return ok=false")
	}

	// Prefs.ComfySyncSeenAt keeps omitempty compatibility and round-trips when set.
	p := Load()
	if err := Save(p); err != nil {
		t.Fatalf("Save default prefs: %v", err)
	}
	pfp, _ := prefsPath()
	rawPrefs, _ := os.ReadFile(pfp)
	if strings.Contains(string(rawPrefs), "comfySyncSeenAt") {
		t.Fatalf("expected zero ComfySyncSeenAt omitted from prefs.json, got: %s", string(rawPrefs))
	}
	p.ComfySyncSeenAt = 5000
	if err := Save(p); err != nil {
		t.Fatalf("Save prefs with ComfySyncSeenAt: %v", err)
	}
	if got := Load(); got.ComfySyncSeenAt != 5000 {
		t.Fatalf("ComfySyncSeenAt = %d, want 5000", got.ComfySyncSeenAt)
	}
}
