package appinstall

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestNormalizeInstallDirThreeGuards(t *testing.T) {
	// Guard 1: Drive roots must be rejected.
	for _, root := range []string{`C:\`, `D:\`, `c:/`, `E:`} {
		if _, _, err := NormalizeInstallDir(root); err == nil {
			t.Fatalf("expected drive root %q to be rejected", root)
		}
	}

	tmp := t.TempDir()

	// Guard 2: Non-empty unrelated directory auto-appends \HenjiAI-PS.
	unrelated := filepath.Join(tmp, "Downloads")
	if err := os.MkdirAll(unrelated, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unrelated, "other.txt"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	resolved, adjusted, err := NormalizeInstallDir(unrelated)
	if err != nil {
		t.Fatalf("NormalizeInstallDir(unrelated) err: %v", err)
	}
	wantUnrelated := filepath.Join(unrelated, InstallDirName)
	if !adjusted || !samePathFold(resolved, wantUnrelated) {
		t.Fatalf("expected auto-appended %q (adjusted=true), got %q (adjusted=%v)", wantUnrelated, resolved, adjusted)
	}

	// Existing installation directory (contains HenjiAI-PS.exe) must NOT append again.
	existing := filepath.Join(tmp, "ExistingInstall")
	if err := os.MkdirAll(existing, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(existing, ExeName), []byte("exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(existing, "extra.dat"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	resolved, adjusted, err = NormalizeInstallDir(existing)
	if err != nil {
		t.Fatalf("NormalizeInstallDir(existing) err: %v", err)
	}
	if adjusted || !samePathFold(resolved, existing) {
		t.Fatalf("expected existing install dir kept as %q (adjusted=false), got %q (adjusted=%v)", existing, resolved, adjusted)
	}

	// Guard 3: Empty directory whose last segment is HenjiAI-PS (case-insensitive) must NOT double-nest.
	emptySlug := filepath.Join(tmp, "henjiai-ps")
	if err := os.MkdirAll(emptySlug, 0o755); err != nil {
		t.Fatal(err)
	}
	resolved, adjusted, err = NormalizeInstallDir(emptySlug)
	if err != nil {
		t.Fatalf("NormalizeInstallDir(emptySlug) err: %v", err)
	}
	if adjusted || !samePathFold(resolved, emptySlug) {
		t.Fatalf("expected empty HenjiAI-PS dir not to nest, got %q (adjusted=%v)", resolved, adjusted)
	}

	// Non-existent target directory stays as chosen without extra nesting.
	fresh := filepath.Join(tmp, "Apps", InstallDirName)
	resolved, adjusted, err = NormalizeInstallDir(fresh)
	if err != nil {
		t.Fatalf("NormalizeInstallDir(fresh) err: %v", err)
	}
	if adjusted || !samePathFold(resolved, fresh) {
		t.Fatalf("expected non-existent dir %q kept as-is, got %q (adjusted=%v)", fresh, resolved, adjusted)
	}
}

func TestDetectRunMode(t *testing.T) {
	defaultDir := `C:\Users\Demo\AppData\Local\HenjiAI-PS`
	regDir := `D:\Apps\HenjiAI-PS`
	dlExe := `C:\Users\Demo\Downloads\HenjiAI-PS_0.1.0_windows-x64-installer.exe`
	regExe := filepath.Join(regDir, ExeName)
	defaultExe := filepath.Join(defaultDir, ExeName)

	cases := []struct {
		name string
		in   RunModeInput
		want RunMode
	}{
		{
			name: "downloaded installer enters setup wizard",
			in: RunModeInput{
				SelfExe:           dlExe,
				DefaultInstallDir: defaultDir,
				Record:            &InstallRecord{InstallLocation: regDir},
			},
			want: ModeSetup,
		},
		{
			name: "dev mode goes straight to main",
			in: RunModeInput{
				DevEnabled:        true,
				SelfExe:           dlExe,
				DefaultInstallDir: defaultDir,
			},
			want: ModeMain,
		},
		{
			name: "dev mode with --setup previews setup wizard",
			in: RunModeInput{
				DevEnabled:        true,
				ForceSetup:        true,
				SelfExe:           defaultExe,
				DefaultInstallDir: defaultDir,
			},
			want: ModeSetup,
		},
		{
			name: "running from registry InstallLocation enters main",
			in: RunModeInput{
				SelfExe:           regExe,
				DefaultInstallDir: defaultDir,
				Record:            &InstallRecord{InstallLocation: regDir},
			},
			want: ModeMain,
		},
		{
			name: "running from default install path enters main even without registry",
			in: RunModeInput{
				SelfExe:           defaultExe,
				DefaultInstallDir: defaultDir,
			},
			want: ModeMain,
		},
		{
			name: "explicit --manage overrides download dir",
			in: RunModeInput{
				ForceManage:       true,
				SelfExe:           dlExe,
				DefaultInstallDir: defaultDir,
			},
			want: ModeMain,
		},
		{
			name: "--after-install enters main",
			in: RunModeInput{
				AfterInstall:      true,
				SelfExe:           dlExe,
				DefaultInstallDir: defaultDir,
			},
			want: ModeMain,
		},
		{
			name: "--after-update enters main",
			in: RunModeInput{
				AfterUpdate:       true,
				SelfExe:           dlExe,
				DefaultInstallDir: defaultDir,
			},
			want: ModeMain,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := DetectRunMode(tc.in); got != tc.want {
				t.Fatalf("DetectRunMode() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestValidateOTATargetSecurityBoundaries(t *testing.T) {
	tmp := t.TempDir()
	installDir := filepath.Join(tmp, InstallDirName)
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		t.Fatal(err)
	}
	installedExe := filepath.Join(installDir, ExeName)
	if err := os.WriteFile(installedExe, []byte("old-exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	otherExe := filepath.Join(tmp, "OtherApp", "victim.exe")
	if err := os.MkdirAll(filepath.Dir(otherExe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(otherExe, []byte("victim"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Valid: inside registry InstallLocation
	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe:         installedExe,
		RegInstallDir:     installDir,
		DefaultInstallDir: filepath.Join(tmp, "DefaultDir"),
	}); err != nil {
		t.Fatalf("expected installed exe allowed, got err: %v", err)
	}

	// Valid: matches ParentExe (e.g. portable run)
	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe:         otherExe,
		ParentExe:         otherExe,
		DefaultInstallDir: filepath.Join(tmp, "DefaultDir"),
	}); err != nil {
		t.Fatalf("expected parent-matched exe allowed, got err: %v", err)
	}

	// Reject non-.exe
	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe:     filepath.Join(installDir, "config.json"),
		RegInstallDir: installDir,
	}); err == nil {
		t.Fatal("expected non-.exe target to be rejected")
	}

	// Reject relative path
	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe:     `HenjiAI-PS\HenjiAI-PS.exe`,
		RegInstallDir: installDir,
	}); err == nil {
		t.Fatal("expected relative path target to be rejected")
	}

	// Reject UNC path
	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe: `\\fileserver\share\HenjiAI-PS.exe`,
		ParentExe: `\\fileserver\share\HenjiAI-PS.exe`,
	}); err == nil {
		t.Fatal("expected UNC path target to be rejected")
	}

	// Reject protected system directories even if ParentExe matches
	for _, sysTarget := range []string{
		`C:\Windows\System32\cmd.exe`,
		`C:\Windows\explorer.exe`,
		`C:\Program Files\SomeApp\app.exe`,
		`C:\Program Files (x86)\SomeApp\app.exe`,
	} {
		if err := ValidateOTATarget(OTATargetCheckInput{
			TargetExe: sysTarget,
			ParentExe: sysTarget,
		}); err == nil {
			t.Fatalf("expected system dir target %q to be rejected", sysTarget)
		}
	}

	// Reject out-of-bounds arbitrary exe when neither parent nor install dir matches
	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe:         otherExe,
		ParentExe:         installedExe,
		RegInstallDir:     installDir,
		DefaultInstallDir: filepath.Join(tmp, "DefaultDir"),
	}); err == nil {
		t.Fatal("expected arbitrary out-of-bounds exe to be rejected")
	}

	// Reject symlink target (if OS permits creating symlinks in test env)
	linkExe := filepath.Join(installDir, "symlink.exe")
	if err := os.Symlink(otherExe, linkExe); err == nil {
		if verr := ValidateOTATarget(OTATargetCheckInput{
			TargetExe:     linkExe,
			RegInstallDir: installDir,
		}); verr == nil {
			t.Fatal("expected symlink target to be rejected")
		}
	}
}

func TestTransactionalReplaceFileSuccessAndRollback(t *testing.T) {
	tmp := t.TempDir()
	srcV1 := filepath.Join(tmp, "src-v1.exe")
	srcV2 := filepath.Join(tmp, "src-v2.exe")
	target := filepath.Join(tmp, "install", ExeName)

	v1Data := []byte("henji-binary-v1-payload")
	v2Data := []byte("henji-binary-v2-payload-updated")
	if err := os.WriteFile(srcV1, v1Data, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(srcV2, v2Data, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Fresh install
	if err := TransactionalReplaceFile(srcV1, target); err != nil {
		t.Fatalf("fresh TransactionalReplaceFile failed: %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil || !bytes.Equal(got, v1Data) {
		t.Fatalf("expected target to match v1, got %q err=%v", got, err)
	}

	// 2. Corrupted copy during upgrade must fail SHA-256 verification and roll back to v1!
	err = transactionalReplaceFileWithHooks(srcV2, target, func(newPath string) error {
		return os.WriteFile(newPath, []byte("corrupted-bytes"), 0o755)
	}, nil)
	if err == nil {
		t.Fatal("expected corrupted copy to fail SHA-256 verification")
	}
	got, err = os.ReadFile(target)
	if err != nil || !bytes.Equal(got, v1Data) {
		t.Fatalf("expected rollback to restore v1 after checksum failure, got %q err=%v", got, err)
	}
	if fileExists(target + ".new") {
		t.Fatal("expected .new temp file cleaned on rollback")
	}

	// 3. Failure right before final rename must also roll back to v1!
	err = transactionalReplaceFileWithHooks(srcV2, target, nil, func(_, _ string) error {
		return errors.New("simulated rename failure")
	})
	if err == nil {
		t.Fatal("expected simulated rename failure")
	}
	got, err = os.ReadFile(target)
	if err != nil || !bytes.Equal(got, v1Data) {
		t.Fatalf("expected rollback to restore v1 after rename failure, got %q err=%v", got, err)
	}

	// 4. Clean upgrade v1 -> v2 succeeds and leaves no stale .new/.old behind.
	if err := TransactionalReplaceFile(srcV2, target); err != nil {
		t.Fatalf("upgrade TransactionalReplaceFile failed: %v", err)
	}
	got, err = os.ReadFile(target)
	if err != nil || !bytes.Equal(got, v2Data) {
		t.Fatalf("expected upgraded target v2, got %q err=%v", got, err)
	}
	if fileExists(target+".old") || fileExists(target+".new") {
		t.Fatal("expected no leftover .old or .new after clean upgrade")
	}

	// 5. Same-path repair is a safe no-op.
	if err := TransactionalReplaceFile(target, target); err != nil {
		t.Fatalf("same-path repair should succeed as no-op, got: %v", err)
	}
	got, err = os.ReadFile(target)
	if err != nil || !bytes.Equal(got, v2Data) {
		t.Fatalf("expected same-path repair to keep target intact, got %q err=%v", got, err)
	}
}

func TestCleanupAfterStartupEnforcesCacheBoundary(t *testing.T) {
	tmp := t.TempDir()
	installDir := filepath.Join(tmp, InstallDirName)
	cacheDir := filepath.Join(tmp, UpdateCacheDirName)
	outsideDir := filepath.Join(tmp, "UserDocs")
	for _, d := range []string{installDir, cacheDir, outsideDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	selfExe := filepath.Join(installDir, ExeName)
	oldBackup := filepath.Join(installDir, ExeName+".old")
	cachedNew := filepath.Join(cacheDir, "HenjiAI-PS_0.2.0_windows-x64-installer.exe")
	cachedStalePart := filepath.Join(cacheDir, "stale.exe.part")
	outsideFile := filepath.Join(outsideDir, "important.exe")

	for _, f := range []string{selfExe, oldBackup, cachedNew, cachedStalePart, outsideFile} {
		if err := os.WriteFile(f, []byte("data"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Attempt to pass an outside file as cleanupExe: MUST be refused!
	cleanupAfterStartupWithDirs(selfExe, outsideFile, cacheDir)

	if !fileExists(outsideFile) {
		t.Fatal("out-of-bounds cleanupExe must NEVER be deleted")
	}
	if !fileExists(selfExe) {
		t.Fatal("currently running selfExe must NEVER be deleted")
	}
	if fileExists(oldBackup) {
		t.Fatal("expected HenjiAI-PS.exe.old to be cleaned up")
	}
	if fileExists(cachedNew) || fileExists(cachedStalePart) {
		t.Fatal("expected stale files inside update cache dir to be cleaned up")
	}

	// Also verify IsSafeUpdateCacheFile rejects selfExe even if running inside cacheDir.
	selfInCache := filepath.Join(cacheDir, "running.exe")
	if err := os.WriteFile(selfInCache, []byte("self"), 0o644); err != nil {
		t.Fatal(err)
	}
	if IsSafeUpdateCacheFile(selfInCache, selfInCache, cacheDir) {
		t.Fatal("expected IsSafeUpdateCacheFile to reject selfExe")
	}
	if IsSafeUpdateCacheFile(cacheDir, selfExe, cacheDir) {
		t.Fatal("expected IsSafeUpdateCacheFile to reject cacheDir itself")
	}
}
