package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type CheckResult struct {
	CurrentVersion string
	LatestVersion  string
	HasUpdate      bool
	Channel        string
	Entry          *ReleaseEntry
	Asset          *AssetSpec
	SourceURL      string
}

type DownloadProgress struct {
	BytesDone  int64
	TotalBytes int64
	Stage      string // "downloading" | "verifying" | "ready"
}

func CurrentInstallerPlatformKey() string {
	switch runtime.GOOS {
	case "darwin":
		if runtime.GOARCH == "arm64" {
			return "darwin-aarch64"
		}
		return "darwin-x86_64"
	default:
		if runtime.GOARCH == "arm64" {
			return "windows-aarch64"
		}
		return "windows-x86_64"
	}
}

func ExpectedInstallerExt() string {
	ext := expectedExtForPluginAsset(CurrentInstallerPlatformKey())
	if ext != "" {
		return ext
	}
	return ".exe"
}

func FetchSignedManifest(ctx context.Context, urls []string, publicKeyB64, keyID, userAgent string) (*ManifestPayload, string, error) {
	if len(urls) == 0 {
		return nil, "", errors.New("未配置更新清单地址")
	}
	var errs []string
	for idx, rawURL := range urls {
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		connectTimeout := 8 * time.Second
		headerTimeout := 15 * time.Second
		if idx == 0 {
			connectTimeout = 5 * time.Second
			headerTimeout = 10 * time.Second
		}
		resp, err := DoWithProxyFallback(
			ctx,
			http.MethodGet,
			rawURL,
			map[string]string{"Accept": "application/json"},
			connectTimeout,
			headerTimeout,
			userAgent,
		)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", rawURL, err))
			continue
		}
		data, rerr := io.ReadAll(io.LimitReader(resp.Body, MaxManifestBytes+1))
		_ = resp.Body.Close()
		if rerr != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", rawURL, rerr))
			continue
		}
		if resp.StatusCode != http.StatusOK {
			errs = append(errs, fmt.Sprintf("%s: HTTP %d", rawURL, resp.StatusCode))
			continue
		}
		if len(data) > MaxManifestBytes {
			errs = append(errs, fmt.Sprintf("%s: 清单超过体积上限", rawURL))
			continue
		}
		payload, verr := VerifySignedManifest(data, publicKeyB64, keyID)
		if verr != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", rawURL, verr))
			continue
		}
		return payload, rawURL, nil
	}
	return nil, "", fmt.Errorf("检查更新失败：%s", strings.Join(errs, "；"))
}

func expectedExtForPluginAsset(key string) string {
	switch key {
	case "windows-universal", "windows-x86_64", "windows-aarch64":
		return ".exe"
	case "darwin-aarch64", "darwin-x86_64":
		return ".dmg"
	case "ccx":
		return ".ccx"
	case "zip":
		return ".zip"
	default:
		return ""
	}
}

func hasValidPluginReleaseAssets(entry *ReleaseEntry) bool {
	if entry == nil || strings.TrimSpace(entry.Version) == "" || len(entry.Assets) == 0 {
		return false
	}
	platformKey := CurrentInstallerPlatformKey()
	if spec, ok := entry.Assets[platformKey]; ok {
		if ValidateAssetSpec(spec, expectedExtForPluginAsset(platformKey)) == nil {
			return true
		}
	}
	for key, spec := range entry.Assets {
		if ValidateAssetSpec(spec, expectedExtForPluginAsset(key)) == nil {
			return true
		}
	}
	return false
}

func findValidNodeZipAsset(entry *ReleaseEntry) *AssetSpec {
	if entry == nil || strings.TrimSpace(entry.Version) == "" || len(entry.Assets) == 0 {
		return nil
	}
	for _, key := range []string{"zip", "node-zip"} {
		if spec, ok := entry.Assets[key]; ok {
			if ValidateAssetSpec(spec, ".zip") == nil {
				cp := spec
				return &cp
			}
		}
	}
	return nil
}

// pickValidCandidateForChannel filters out placeholder entries whose assets are empty or invalid
// before applying channel precedence, so a high-version empty stub can never trigger a false
// update or shadow a valid channel entry.
func pickValidCandidateForChannel(
	payload *ManifestPayload,
	channel string,
	isValid func(*ReleaseEntry) bool,
) *ReleaseEntry {
	if payload == nil {
		return nil
	}
	filtered := *payload
	if !isValid(filtered.Channels.Stable) {
		filtered.Channels.Stable = nil
	}
	if !isValid(filtered.Channels.Beta) {
		filtered.Channels.Beta = nil
	}
	return PickCandidateForChannel(&filtered, channel)
}

func CheckPluginUpdate(ctx context.Context, currentVersion string, channel string, customURLs []string) (*CheckResult, error) {
	return checkPluginUpdateWithKey(ctx, currentVersion, channel, customURLs, PublicKeyBase64, KeyID)
}

func checkPluginUpdateWithKey(
	ctx context.Context,
	currentVersion string,
	channel string,
	customURLs []string,
	publicKeyB64 string,
	keyID string,
) (*CheckResult, error) {
	if channel == "" {
		if IsPrerelease(currentVersion) {
			channel = "beta"
		} else {
			channel = "stable"
		}
	}
	urls := customURLs
	if len(urls) == 0 {
		urls = DefaultPluginManifestURLs
	}
	payload, src, err := FetchSignedManifest(ctx, urls, publicKeyB64, keyID, DefaultUserAgent+"/"+currentVersion)
	if err != nil {
		return nil, err
	}
	entry := pickValidCandidateForChannel(payload, channel, hasValidPluginReleaseAssets)
	if entry == nil {
		return &CheckResult{
			CurrentVersion: currentVersion,
			LatestVersion:  currentVersion,
			HasUpdate:      false,
			Channel:        channel,
			SourceURL:      src,
		}, nil
	}

	platformKey := CurrentInstallerPlatformKey()
	var matchedAsset *AssetSpec
	if spec, ok := entry.Assets[platformKey]; ok {
		if err := ValidateAssetSpec(spec, expectedExtForPluginAsset(platformKey)); err == nil {
			cp := spec
			matchedAsset = &cp
		}
	}
	cmp, err := CompareSemver(entry.Version, currentVersion)
	if err != nil {
		return nil, err
	}
	return &CheckResult{
		CurrentVersion: currentVersion,
		LatestVersion:  entry.Version,
		HasUpdate:      cmp > 0,
		Channel:        channel,
		Entry:          entry,
		Asset:          matchedAsset,
		SourceURL:      src,
	}, nil
}

func CheckNodeUpdate(ctx context.Context, installedVersion string, customURLs []string) (*CheckResult, error) {
	return checkNodeUpdateWithKey(ctx, installedVersion, customURLs, PublicKeyBase64, KeyID)
}

func checkNodeUpdateWithKey(
	ctx context.Context,
	installedVersion string,
	customURLs []string,
	publicKeyB64 string,
	keyID string,
) (*CheckResult, error) {
	urls := customURLs
	if len(urls) == 0 {
		urls = DefaultNodeManifestURLs
	}
	payload, src, err := FetchSignedManifest(ctx, urls, publicKeyB64, keyID, DefaultUserAgent)
	if err != nil {
		return nil, err
	}
	entry := pickValidCandidateForChannel(payload, "stable", func(e *ReleaseEntry) bool {
		return findValidNodeZipAsset(e) != nil
	})
	if entry == nil {
		return &CheckResult{
			CurrentVersion: installedVersion,
			LatestVersion:  installedVersion,
			HasUpdate:      false,
			Channel:        "stable",
			SourceURL:      src,
		}, nil
	}
	zipAsset := findValidNodeZipAsset(entry)
	if zipAsset == nil {
		return &CheckResult{
			CurrentVersion: installedVersion,
			LatestVersion:  installedVersion,
			HasUpdate:      false,
			Channel:        "stable",
			SourceURL:      src,
		}, nil
	}
	hasUpdate := false
	if strings.TrimSpace(installedVersion) == "" {
		hasUpdate = true
	} else if cmp, err := CompareSemver(entry.Version, installedVersion); err == nil && cmp > 0 {
		hasUpdate = true
	}
	return &CheckResult{
		CurrentVersion: installedVersion,
		LatestVersion:  entry.Version,
		HasUpdate:      hasUpdate,
		Channel:        "stable",
		Entry:          entry,
		Asset:          zipAsset,
		SourceURL:      src,
	}, nil
}

func VerifyFileSHA256(filePath string, expectedHex string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	actual := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(actual, strings.TrimSpace(expectedHex)) {
		return fmt.Errorf("SHA-256 校验失败：期望 %s，实际 %s", expectedHex, actual)
	}
	return nil
}

// DownloadVerifiedAsset downloads an installer or zip asset with cache reuse, HTTP Range resume,
// size/SHA-256 validation, and multi-source fallback without re-downloading on local rename errors.
func DownloadVerifiedAsset(
	ctx context.Context,
	spec AssetSpec,
	requiredExt string,
	destDir string,
	skipHostValidation bool,
	onProgress func(DownloadProgress),
) (string, error) {
	if !skipHostValidation {
		if err := ValidateAssetSpec(spec, requiredExt); err != nil {
			return "", err
		}
	} else if err := ValidateSafeFilename(spec.Filename, requiredExt); err != nil {
		return "", err
	}
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return "", err
	}

	finalPath := filepath.Join(destDir, spec.Filename)
	if st, err := os.Stat(finalPath); err == nil && st.Size() == spec.SizeBytes {
		if err := VerifyFileSHA256(finalPath, spec.SHA256); err == nil {
			if onProgress != nil {
				onProgress(DownloadProgress{BytesDone: spec.SizeBytes, TotalBytes: spec.SizeBytes, Stage: "ready"})
			}
			return finalPath, nil
		}
		_ = os.Remove(finalPath)
	}

	partPath := finalPath + ".part"
	var lastErr error
	for _, rawURL := range spec.URLs {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if err := downloadPartWithResume(ctx, rawURL, partPath, spec.SizeBytes, onProgress); err != nil {
			if errors.Is(err, context.Canceled) {
				return "", err
			}
			lastErr = err
			continue
		}
		if onProgress != nil {
			onProgress(DownloadProgress{BytesDone: spec.SizeBytes, TotalBytes: spec.SizeBytes, Stage: "verifying"})
		}
		st, err := os.Stat(partPath)
		if err != nil || st.Size() != spec.SizeBytes {
			_ = os.Remove(partPath)
			lastErr = fmt.Errorf("文件体积与签名清单不符（期望 %d 字节）", spec.SizeBytes)
			continue
		}
		if err := VerifyFileSHA256(partPath, spec.SHA256); err != nil {
			_ = os.Remove(partPath)
			lastErr = err
			continue
		}
		// Verified bytes succeeded; if local rename fails (e.g. AV lock), return error directly instead of re-downloading.
		_ = os.Remove(finalPath)
		if err := os.Rename(partPath, finalPath); err != nil {
			return "", fmt.Errorf("校验已通过，但写入本地文件失败（可能被安全软件占用，请稍后重试）：%w", err)
		}
		if onProgress != nil {
			onProgress(DownloadProgress{BytesDone: spec.SizeBytes, TotalBytes: spec.SizeBytes, Stage: "ready"})
		}
		return finalPath, nil
	}
	if lastErr == nil {
		lastErr = errors.New("所有下载源均不可用")
	}
	return "", lastErr
}

func downloadPartWithResume(
	ctx context.Context,
	rawURL string,
	partPath string,
	expectedSize int64,
	onProgress func(DownloadProgress),
) error {
	var offset int64
	if st, err := os.Stat(partPath); err == nil {
		if st.Size() > expectedSize {
			_ = os.Remove(partPath)
		} else {
			offset = st.Size()
		}
	}

	headers := map[string]string{}
	if offset > 0 {
		headers["Range"] = fmt.Sprintf("bytes=%d-", offset)
	}
	resp, err := DoWithProxyFallback(ctx, http.MethodGet, rawURL, headers, 10*time.Second, 30*time.Second, DefaultUserAgent)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		_ = os.Remove(partPath)
		return errors.New("断点续传位置越界，已重置临时文件")
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	openFlags := os.O_CREATE | os.O_WRONLY
	if resp.StatusCode == http.StatusPartialContent && offset > 0 {
		cr := strings.TrimSpace(resp.Header.Get("Content-Range"))
		expectedPrefix := fmt.Sprintf("bytes %d-", offset)
		if !strings.HasPrefix(strings.ToLower(cr), expectedPrefix) {
			_ = os.Remove(partPath)
			return fmt.Errorf("断点响应头 Content-Range 不匹配 (%s)", cr)
		}
		openFlags |= os.O_APPEND
	} else {
		offset = 0
		openFlags |= os.O_TRUNC
	}

	f, err := os.OpenFile(partPath, openFlags, 0o644)
	if err != nil {
		return err
	}
	closed := false
	defer func() {
		if !closed {
			_ = f.Close()
		}
	}()

	buf := make([]byte, 64*1024)
	written := offset
	lastEmit := time.Now()
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if written+int64(n) > expectedSize {
				_ = f.Close()
				closed = true
				_ = os.Remove(partPath)
				return fmt.Errorf("响应超出预期大小 (%d bytes)", expectedSize)
			}
			if _, werr := f.Write(buf[:n]); werr != nil {
				return werr
			}
			written += int64(n)
			if onProgress != nil && (time.Since(lastEmit) >= 120*time.Millisecond || written == expectedSize) {
				lastEmit = time.Now()
				onProgress(DownloadProgress{BytesDone: written, TotalBytes: expectedSize, Stage: "downloading"})
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return rerr
		}
	}
	if err := f.Sync(); err != nil {
		return err
	}
	closed = true
	return f.Close()
}

// VerifyAndLaunchInstaller re-verifies SHA-256 right before spawning or opening the downloaded installer.
func VerifyAndLaunchInstaller(packagePath string, expectedSHA string) error {
	if err := VerifyFileSHA256(packagePath, expectedSHA); err != nil {
		return fmt.Errorf("启动前二次完整性校验失败：%w", err)
	}
	return launchInstallerPlatform(packagePath)
}

func buildOTAUpdateArgs(targetExe string, parentPID int, fromVersion string) []string {
	return []string{
		"--apply-ota-update",
		"--target", targetExe,
		"--parent-pid", strconv.Itoa(parentPID),
		"--from-version", fromVersion,
	}
}

func buildMacOTAUpdateArgs(packagePath, targetExe string, parentPID int, fromVersion string) []string {
	return []string{
		"--apply-ota-update",
		"--ota-package", packagePath,
		"--target", targetExe,
		"--parent-pid", strconv.Itoa(parentPID),
		"--from-version", fromVersion,
	}
}

// VerifyAndLaunchOTAUpdate re-verifies SHA-256 right before spawning headless in-place OTA apply mode.
func VerifyAndLaunchOTAUpdate(packagePath, expectedSHA, targetExe, fromVersion string) error {
	if err := VerifyFileSHA256(packagePath, expectedSHA); err != nil {
		return fmt.Errorf("启动前二次完整性校验失败：%w", err)
	}
	trimmedTarget := strings.TrimSpace(targetExe)
	if trimmedTarget == "" {
		return errors.New("缺少原地更新目标程序路径")
	}
	return launchOTAUpdatePlatform(packagePath, trimmedTarget, strings.TrimSpace(fromVersion))
}
