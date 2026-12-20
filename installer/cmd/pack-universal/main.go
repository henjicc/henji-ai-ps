package main

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	amd64ExtractedName = "HenjiAI-PS-windows-x64-installer.exe"
	arm64ExtractedName = "HenjiAI-PS-windows-arm64-installer.exe"
)

type payloadManifest struct {
	Version string                  `json:"version,omitempty"`
	Entries map[string]payloadEntry `json:"entries"`
}

type payloadEntry struct {
	Filename       string `json:"filename"`
	Size           int64  `json:"size"`
	SHA256         string `json:"sha256"`
	CompressedSize int64  `json:"compressedSize,omitempty"`
}

type buildOptions struct {
	X64Path      string
	ARM64Path    string
	OutPath      string
	Version      string
	ConfigPath   string
	InstallerDir string
	NoWinres     bool
}

type buildReport struct {
	Manifest   payloadManifest
	OutputPath string
	OutputSize int64
	Elapsed    time.Duration
}

func main() {
	x64Path := flag.String("x64", "", "path to built native Windows x64 installer .exe")
	arm64Path := flag.String("arm64", "", "path to built native Windows ARM64 installer .exe")
	outPath := flag.String("out", "", "output path for universal offline installer .exe")
	version := flag.String("version", "", "optional version metadata (defaults to mygo.json version)")
	configPath := flag.String("config", "", "path to mygo.json (defaults to <installer-dir>/mygo.json)")
	installerDir := flag.String("installer-dir", ".", "path to installer Go module root")
	noWinres := flag.Bool("no-winres", false, "skip embedding Windows icon/version .syso via gen-winres")
	flag.Parse()

	report, err := buildUniversalInstaller(buildOptions{
		X64Path:      *x64Path,
		ARM64Path:    *arm64Path,
		OutPath:      *outPath,
		Version:      *version,
		ConfigPath:   *configPath,
		InstallerDir: *installerDir,
		NoWinres:     *noWinres,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "pack-universal failed: %v\n", err)
		os.Exit(1)
	}

	x64 := report.Manifest.Entries["amd64"]
	arm64 := report.Manifest.Entries["arm64"]
	fmt.Printf(
		"Packed universal installer %s (%.2f MB) in %s [x64: %.2f MB -> %.2f MB gz, arm64: %.2f MB -> %.2f MB gz]\n",
		report.OutputPath,
		float64(report.OutputSize)/(1024*1024),
		report.Elapsed.Round(time.Millisecond),
		float64(x64.Size)/(1024*1024),
		float64(x64.CompressedSize)/(1024*1024),
		float64(arm64.Size)/(1024*1024),
		float64(arm64.CompressedSize)/(1024*1024),
	)
}

func validateInputBinary(path, label string) error {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return fmt.Errorf("missing required %s installer path", label)
	}
	fi, err := os.Stat(trimmed)
	if err != nil {
		return fmt.Errorf("stat %s installer %q: %w", label, trimmed, err)
	}
	if fi.IsDir() {
		return fmt.Errorf("%s installer path %q is a directory", label, trimmed)
	}
	if fi.Size() <= 0 {
		return fmt.Errorf("%s installer %q is empty", label, trimmed)
	}
	return nil
}

func compressFileGzip(srcPath, dstPath string) (rawSize int64, rawSHA256 string, compressedSize int64, err error) {
	src, err := os.Open(srcPath)
	if err != nil {
		return 0, "", 0, fmt.Errorf("open %s: %w", srcPath, err)
	}
	defer src.Close()

	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return 0, "", 0, fmt.Errorf("mkdir %s: %w", filepath.Dir(dstPath), err)
	}
	dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return 0, "", 0, fmt.Errorf("create %s: %w", dstPath, err)
	}
	closed := false
	defer func() {
		if !closed {
			_ = dst.Close()
		}
	}()

	gzw, err := gzip.NewWriterLevel(dst, gzip.BestCompression)
	if err != nil {
		return 0, "", 0, fmt.Errorf("create gzip writer: %w", err)
	}
	// Zero header metadata so identical inputs produce deterministic compressed bytes.
	gzw.ModTime = time.Time{}
	gzw.Name = ""

	hasher := sha256.New()
	rawSize, err = io.Copy(io.MultiWriter(gzw, hasher), src)
	if err != nil {
		_ = gzw.Close()
		return 0, "", 0, fmt.Errorf("compress %s: %w", srcPath, err)
	}
	if rawSize <= 0 {
		_ = gzw.Close()
		return 0, "", 0, fmt.Errorf("input %s is empty", srcPath)
	}
	if err := gzw.Close(); err != nil {
		return 0, "", 0, fmt.Errorf("finish gzip %s: %w", dstPath, err)
	}
	if err := dst.Sync(); err != nil {
		return 0, "", 0, fmt.Errorf("sync %s: %w", dstPath, err)
	}
	closed = true
	if err := dst.Close(); err != nil {
		return 0, "", 0, fmt.Errorf("close %s: %w", dstPath, err)
	}

	fi, err := os.Stat(dstPath)
	if err != nil {
		return 0, "", 0, fmt.Errorf("stat compressed %s: %w", dstPath, err)
	}
	return rawSize, hex.EncodeToString(hasher.Sum(nil)), fi.Size(), nil
}

func stageUniversalPayloads(x64Path, arm64Path, payloadDir, version string) (payloadManifest, error) {
	if err := validateInputBinary(x64Path, "x64"); err != nil {
		return payloadManifest{}, err
	}
	if err := validateInputBinary(arm64Path, "arm64"); err != nil {
		return payloadManifest{}, err
	}
	if err := os.MkdirAll(payloadDir, 0o755); err != nil {
		return payloadManifest{}, fmt.Errorf("create payload dir: %w", err)
	}

	x64Size, x64SHA, x64GzSize, err := compressFileGzip(x64Path, filepath.Join(payloadDir, "windows-amd64.exe.gz"))
	if err != nil {
		return payloadManifest{}, err
	}
	arm64Size, arm64SHA, arm64GzSize, err := compressFileGzip(arm64Path, filepath.Join(payloadDir, "windows-arm64.exe.gz"))
	if err != nil {
		return payloadManifest{}, err
	}

	manifest := payloadManifest{
		Version: strings.TrimSpace(version),
		Entries: map[string]payloadEntry{
			"amd64": {
				Filename:       amd64ExtractedName,
				Size:           x64Size,
				SHA256:         x64SHA,
				CompressedSize: x64GzSize,
			},
			"arm64": {
				Filename:       arm64ExtractedName,
				Size:           arm64Size,
				SHA256:         arm64SHA,
				CompressedSize: arm64GzSize,
			},
		},
	}
	rawJSON, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return payloadManifest{}, fmt.Errorf("marshal manifest: %w", err)
	}
	rawJSON = append(rawJSON, '\n')
	if err := os.WriteFile(filepath.Join(payloadDir, "manifest.json"), rawJSON, 0o644); err != nil {
		return payloadManifest{}, fmt.Errorf("write manifest.json: %w", err)
	}
	return manifest, nil
}

func readVersionFromMygoJSON(configPath string) string {
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return ""
	}
	var cfg struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return ""
	}
	return strings.TrimSpace(cfg.Version)
}

func withEnvOverrides(base []string, overrides map[string]string) []string {
	out := make([]string, 0, len(base)+len(overrides))
	for _, kv := range base {
		key, _, hasEq := strings.Cut(kv, "=")
		if !hasEq {
			continue
		}
		replaced := false
		for k := range overrides {
			if strings.EqualFold(key, k) {
				replaced = true
				break
			}
		}
		if !replaced {
			out = append(out, kv)
		}
	}
	for k, v := range overrides {
		out = append(out, k+"="+v)
	}
	return out
}

func buildUniversalInstaller(opts buildOptions) (buildReport, error) {
	started := time.Now()
	if strings.TrimSpace(opts.OutPath) == "" {
		return buildReport{}, errors.New("missing required -out path")
	}

	absInstallerDir, err := filepath.Abs(opts.InstallerDir)
	if err != nil {
		return buildReport{}, fmt.Errorf("resolve installer dir: %w", err)
	}
	absX64, err := filepath.Abs(opts.X64Path)
	if err != nil {
		return buildReport{}, fmt.Errorf("resolve x64 path: %w", err)
	}
	absARM64, err := filepath.Abs(opts.ARM64Path)
	if err != nil {
		return buildReport{}, fmt.Errorf("resolve arm64 path: %w", err)
	}
	absOut, err := filepath.Abs(opts.OutPath)
	if err != nil {
		return buildReport{}, fmt.Errorf("resolve output path: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(absOut), 0o755); err != nil {
		return buildReport{}, fmt.Errorf("create output parent dir: %w", err)
	}

	configPath := strings.TrimSpace(opts.ConfigPath)
	if configPath == "" {
		configPath = filepath.Join(absInstallerDir, "mygo.json")
	} else if !filepath.IsAbs(configPath) {
		configPath, err = filepath.Abs(configPath)
		if err != nil {
			return buildReport{}, fmt.Errorf("resolve config path: %w", err)
		}
	}

	version := strings.TrimSpace(opts.Version)
	if version == "" {
		version = readVersionFromMygoJSON(configPath)
	}

	setupPkgDir := filepath.Join(absInstallerDir, "cmd", "universal-setup")
	payloadDir := filepath.Join(setupPkgDir, "payload")
	sysoPath := filepath.Join(setupPkgDir, "rsrc_windows_amd64.syso")

	_ = os.RemoveAll(payloadDir)
	defer func() {
		_ = os.RemoveAll(payloadDir)
	}()

	manifest, err := stageUniversalPayloads(absX64, absARM64, payloadDir, version)
	if err != nil {
		return buildReport{}, err
	}

	if !opts.NoWinres {
		_ = os.Remove(sysoPath)
		defer func() {
			_ = os.Remove(sysoPath)
		}()

		winresCmd := exec.Command(
			"go", "run", "./cmd/gen-winres",
			"-arch", "amd64",
			"-config", configPath,
			"-out", sysoPath,
		)
		winresCmd.Dir = absInstallerDir
		if out, err := winresCmd.CombinedOutput(); err != nil {
			return buildReport{}, fmt.Errorf("gen-winres failed: %w\n%s", err, strings.TrimSpace(string(out)))
		}
	}

	buildCmd := exec.Command(
		"go", "build",
		"-tags", "universal_payload",
		"-ldflags=-s -w -H=windowsgui",
		"-o", absOut,
		"./cmd/universal-setup",
	)
	buildCmd.Dir = absInstallerDir
	buildCmd.Env = withEnvOverrides(os.Environ(), map[string]string{
		"CGO_ENABLED": "0",
		"GOOS":        "windows",
		"GOARCH":      "amd64",
	})
	if out, err := buildCmd.CombinedOutput(); err != nil {
		return buildReport{}, fmt.Errorf("go build universal-setup failed: %w\n%s", err, strings.TrimSpace(string(out)))
	}

	fi, err := os.Stat(absOut)
	if err != nil {
		return buildReport{}, fmt.Errorf("stat output PE: %w", err)
	}
	if err := verifyPEHeader(absOut); err != nil {
		return buildReport{}, err
	}

	return buildReport{
		Manifest:   manifest,
		OutputPath: absOut,
		OutputSize: fi.Size(),
		Elapsed:    time.Since(started),
	}, nil
}

func verifyPEHeader(exePath string) error {
	f, err := os.Open(exePath)
	if err != nil {
		return fmt.Errorf("open output PE: %w", err)
	}
	defer f.Close()
	var hdr [2]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		return fmt.Errorf("read output PE header: %w", err)
	}
	if hdr[0] != 'M' || hdr[1] != 'Z' {
		return fmt.Errorf("output %s is not a valid Windows PE executable (magic %q)", exePath, string(hdr[:]))
	}
	return nil
}
