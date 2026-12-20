//go:build windows

package appinstall

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows/registry"
)

func TestWindowsRegistryInstallRecordRoundTrip(t *testing.T) {
	testSubkey := fmt.Sprintf(`Software\HenjiAITest_%d`, time.Now().UnixNano())
	t.Cleanup(func() {
		_ = deleteInstallRecordAt(registry.CURRENT_USER, testSubkey)
	})

	tmp := t.TempDir()
	installDir := filepath.Join(tmp, InstallDirName)
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		t.Fatal(err)
	}
	exePath := filepath.Join(installDir, ExeName)
	if err := os.WriteFile(exePath, make([]byte, 4096), 0o755); err != nil {
		t.Fatal(err)
	}

	// Absent key returns (nil, nil).
	rec, err := readInstallRecordAt(registry.CURRENT_USER, testSubkey)
	if err != nil || rec != nil {
		t.Fatalf("expected (nil, nil) for absent key, got (%+v, %v)", rec, err)
	}

	if err := writeInstallRecordAt(registry.CURRENT_USER, testSubkey, installDir, "0.2.0"); err != nil {
		t.Fatalf("writeInstallRecordAt failed: %v", err)
	}

	rec, err = readInstallRecordAt(registry.CURRENT_USER, testSubkey)
	if err != nil || rec == nil {
		t.Fatalf("readInstallRecordAt failed: rec=%+v err=%v", rec, err)
	}
	if rec.DisplayName != AppDisplayName {
		t.Fatalf("DisplayName = %q, want %q", rec.DisplayName, AppDisplayName)
	}
	if rec.DisplayVersion != "0.2.0" {
		t.Fatalf("DisplayVersion = %q, want 0.2.0", rec.DisplayVersion)
	}
	if rec.Publisher != Publisher {
		t.Fatalf("Publisher = %q, want %q", rec.Publisher, Publisher)
	}
	if !samePathFold(rec.InstallLocation, installDir) {
		t.Fatalf("InstallLocation = %q, want %q", rec.InstallLocation, installDir)
	}
	if rec.DisplayIcon != exePath+",0" {
		t.Fatalf("DisplayIcon = %q, want %q", rec.DisplayIcon, exePath+",0")
	}
	wantUninstall := fmt.Sprintf(`"%s" --uninstall-app`, exePath)
	if rec.UninstallString != wantUninstall {
		t.Fatalf("UninstallString = %q, want %q", rec.UninstallString, wantUninstall)
	}
	wantQuiet := fmt.Sprintf(`"%s" --uninstall-app --quiet`, exePath)
	if rec.QuietUninstallString != wantQuiet {
		t.Fatalf("QuietUninstallString = %q, want %q", rec.QuietUninstallString, wantQuiet)
	}
	if rec.URLInfoAbout != URLInfoAbout {
		t.Fatalf("URLInfoAbout = %q, want %q", rec.URLInfoAbout, URLInfoAbout)
	}
	if rec.EstimatedSizeKB != 4 {
		t.Fatalf("EstimatedSizeKB = %d, want 4", rec.EstimatedSizeKB)
	}

	// Verify NoModify and NoRepair DWORD values directly.
	k, err := registry.OpenKey(registry.CURRENT_USER, testSubkey, registry.QUERY_VALUE)
	if err != nil {
		t.Fatal(err)
	}
	defer k.Close()
	for _, field := range []string{"NoModify", "NoRepair"} {
		v, _, err := k.GetIntegerValue(field)
		if err != nil || v != 1 {
			t.Fatalf("%s = %d (err=%v), want 1", field, v, err)
		}
	}

	if err := deleteInstallRecordAt(registry.CURRENT_USER, testSubkey); err != nil {
		t.Fatalf("deleteInstallRecordAt failed: %v", err)
	}
	rec, err = readInstallRecordAt(registry.CURRENT_USER, testSubkey)
	if err != nil || rec != nil {
		t.Fatalf("expected record deleted, got (%+v, %v)", rec, err)
	}
}

func TestWindowsCOMShortcutAndSelfDelete(t *testing.T) {
	tmp := t.TempDir()
	targetDir := filepath.Join(tmp, InstallDirName)
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		t.Fatal(err)
	}
	targetExe := filepath.Join(targetDir, ExeName)
	if err := os.WriteFile(targetExe, []byte("fake-exe"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Pure-Go COM IShellLinkW + IPersistFile round-trip with Chinese filename.
	lnkPath := filepath.Join(tmp, ShortcutFileName)
	if err := CreateShortcut(lnkPath, targetExe, targetDir, AppDisplayName, targetExe, 0); err != nil {
		t.Fatalf("CreateShortcut failed: %v", err)
	}
	rawLnk, err := os.ReadFile(lnkPath)
	if err != nil || len(rawLnk) < 76 || rawLnk[0] != 0x4C || rawLnk[1] != 0x00 || rawLnk[2] != 0x00 || rawLnk[3] != 0x00 {
		t.Fatalf("invalid .lnk header: len=%d err=%v", len(rawLnk), err)
	}
	gotTarget, err := readShortcutTarget(lnkPath)
	if err != nil {
		t.Fatalf("readShortcutTarget failed: %v", err)
	}
	if !samePathFold(gotTarget, targetExe) {
		t.Fatalf("shortcut target mismatch: got %q, want %q", gotTarget, targetExe)
	}

	// 2. Test scheduleSelfDelete deletes exe and empty folder safely even with spaces and '&' in path,
	//    and does NOT recursively delete a non-empty folder.
	specialDir := filepath.Join(tmp, "Apps & Tools", InstallDirName)
	if err := os.MkdirAll(specialDir, 0o755); err != nil {
		t.Fatal(err)
	}
	specialExe := filepath.Join(specialDir, ExeName)
	if err := os.WriteFile(specialExe, []byte("delete-me"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := scheduleSelfDelete(specialExe, specialDir); err != nil {
		t.Fatalf("scheduleSelfDelete(empty) failed: %v", err)
	}
	waitUntil(t, 6*time.Second, func() bool {
		_, err1 := os.Stat(specialExe)
		_, err2 := os.Stat(specialDir)
		return os.IsNotExist(err1) && os.IsNotExist(err2)
	}, fmt.Sprintf("expected %s and empty dir %s to be deleted", specialExe, specialDir))

	// Non-empty directory: exe deleted, sibling user file & directory MUST remain intact!
	nonEmptyDir := filepath.Join(tmp, "KeepSibling", InstallDirName)
	if err := os.MkdirAll(nonEmptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	nonEmptyExe := filepath.Join(nonEmptyDir, ExeName)
	keepFile := filepath.Join(nonEmptyDir, "user-note.txt")
	if err := os.WriteFile(nonEmptyExe, []byte("delete-me"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keepFile, []byte("do-not-delete"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := scheduleSelfDelete(nonEmptyExe, nonEmptyDir); err != nil {
		t.Fatalf("scheduleSelfDelete(non-empty) failed: %v", err)
	}
	waitUntil(t, 6*time.Second, func() bool {
		_, err := os.Stat(nonEmptyExe)
		return os.IsNotExist(err)
	}, "expected exe to be deleted")
	// Give rd a brief moment to attempt (and safely refuse) removal of non-empty dir.
	time.Sleep(300 * time.Millisecond)
	if !fileExists(keepFile) {
		t.Fatal("rd without /s must NEVER delete sibling files in non-empty dir")
	}
	if strings.TrimSpace(DefaultInstallDir()) == "" {
		t.Fatal("expected non-empty DefaultInstallDir")
	}
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal(msg)
}
