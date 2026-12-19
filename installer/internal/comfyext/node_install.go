package comfyext

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
)

// DefaultReleaseArchiveURLs only lists the official release artifact URL (never mutable branches or third-party proxies).
// Signed domestic mirror URLs are resolved dynamically from the Ed25519-verified node manifest.
var DefaultReleaseArchiveURLs = []string{
	"https://github.com/henjicc/ComfyUI-Henjicc/releases/latest/download/ComfyUI-Henjicc.zip",
}

const (
	maxNodeArchiveEntries    = 5000
	maxNodeSingleFileBytes   = 32 * 1024 * 1024
	maxNodeTotalExtractBytes = 128 * 1024 * 1024
)

// InstallNodeOptions configures safe installation/updating of ComfyUI-Henjicc ONLY.
type InstallNodeOptions struct {
	ComfyRoot         string
	LocalSourceDir    string
	ReleaseURLs       []string
	ExpectedSHA256    string
	AllowOverwriteGit bool
}

// InstallOrUpdateNode installs or updates `<ComfyRoot>/custom_nodes/ComfyUI-Henjicc`
// without modifying PyTorch, ComfyUI core, or any other custom nodes.
func InstallOrUpdateNode(ctx context.Context, opts InstallNodeOptions) error {
	if strings.TrimSpace(opts.ComfyRoot) == "" {
		return errors.New("ComfyUI 根目录为空")
	}
	customNodes := filepath.Join(opts.ComfyRoot, "custom_nodes")
	if err := os.MkdirAll(customNodes, 0o755); err != nil {
		return fmt.Errorf("无法创建 custom_nodes 目录：%w", err)
	}

	targetDir := filepath.Join(customNodes, comfydetect.HenjiccNodeDirName)
	if _, err := os.Stat(filepath.Join(targetDir, ".git")); err == nil && !opts.AllowOverwriteGit {
		return errors.New("检测到 custom_nodes/ComfyUI-Henjicc 含 .git 开发仓库，默认保护不覆盖（如需覆盖请先在界面确认解锁）")
	}

	stagingDir := filepath.Join(customNodes, fmt.Sprintf(".%s.staging-%d", comfydetect.HenjiccNodeDirName, time.Now().UnixNano()))
	if err := os.MkdirAll(stagingDir, 0o755); err != nil {
		return fmt.Errorf("无法创建节点临时目录：%w", err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	if strings.TrimSpace(opts.LocalSourceDir) != "" {
		if err := copyNodeTreeSkippingGit(opts.LocalSourceDir, stagingDir); err != nil {
			return fmt.Errorf("从本地开发仓复制 ComfyUI-Henjicc 失败：%w", err)
		}
	} else {
		urls := append([]string(nil), opts.ReleaseURLs...)
		expectedSHA := strings.TrimSpace(opts.ExpectedSHA256)
		if len(urls) == 0 {
			checkRes, cerr := updater.CheckNodeUpdate(ctx, "", nil)
			if cerr != nil || checkRes == nil || checkRes.Asset == nil || len(checkRes.Asset.URLs) == 0 {
				if cerr != nil {
					return fmt.Errorf("无法获取经签名校验的 ComfyUI-Henjicc 节点清单（已阻止无校验回退）：%w", cerr)
				}
				return errors.New("节点签名清单中缺少可用下载地址（已阻止无校验回退）")
			}
			urls = append(urls, checkRes.Asset.URLs...)
			if expectedSHA == "" {
				expectedSHA = strings.TrimSpace(checkRes.Asset.SHA256)
			}
		}
		if expectedSHA == "" {
			return errors.New("节点包缺少 SHA-256 校验值，已拒绝安装未校验压缩包")
		}
		zipBytes, err := downloadFirstArchive(ctx, urls, expectedSHA)
		if err != nil {
			return fmt.Errorf("下载 ComfyUI-Henjicc 压缩包失败：%w", err)
		}
		if err := extractNodeArchive(zipBytes, stagingDir); err != nil {
			return fmt.Errorf("解压 ComfyUI-Henjicc 失败：%w", err)
		}
	}

	if _, err := os.Stat(filepath.Join(stagingDir, "pyproject.toml")); err != nil {
		return errors.New("节点包完整性校验失败：缺少 pyproject.toml")
	}

	backupDir := filepath.Join(customNodes, fmt.Sprintf(".%s.old-%d", comfydetect.HenjiccNodeDirName, time.Now().UnixNano()))
	hadOld := false
	if _, err := os.Stat(targetDir); err == nil {
		if err := os.Rename(targetDir, backupDir); err != nil {
			// Never fall back to destructive RemoveAll when rename fails (usually file locked by running ComfyUI),
			// otherwise partial deletion would corrupt the working installation without a rollback backup.
			return fmt.Errorf("无法替换旧节点目录（请先关闭正在运行的 ComfyUI 再重试）：%w", err)
		}
		hadOld = true
	}

	if err := os.Rename(stagingDir, targetDir); err != nil {
		if hadOld {
			_ = os.Rename(backupDir, targetDir)
		}
		return fmt.Errorf("写入 ComfyUI-Henjicc 目录失败：%w", err)
	}
	cleanup = false
	if hadOld {
		_ = os.RemoveAll(backupDir)
	}
	return nil
}

func downloadFirstArchive(ctx context.Context, urls []string, expectedSHA string) ([]byte, error) {
	var lastErr error
	for _, u := range urls {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err := updater.ValidateTrustedHTTPSURL(u); err != nil {
			lastErr = fmt.Errorf("拒绝不可信的节点下载地址：%w", err)
			continue
		}
		resp, err := updater.DoWithProxyFallback(
			ctx,
			http.MethodGet,
			u,
			nil,
			10*time.Second,
			45*time.Second,
			updater.DefaultUserAgent,
		)
		if err != nil {
			lastErr = err
			continue
		}
		data, rerr := io.ReadAll(io.LimitReader(resp.Body, 64*1024*1024+1))
		_ = resp.Body.Close()
		if rerr != nil {
			lastErr = rerr
			continue
		}
		if resp.StatusCode != http.StatusOK {
			lastErr = fmt.Errorf("HTTP %d from %s", resp.StatusCode, u)
			continue
		}
		if len(data) > 64*1024*1024 {
			lastErr = fmt.Errorf("节点包体积超过 64 MB 上限：%s", u)
			continue
		}
		if expectedSHA != "" {
			sum := sha256.Sum256(data)
			actual := hex.EncodeToString(sum[:])
			if !strings.EqualFold(actual, expectedSHA) {
				lastErr = fmt.Errorf("节点包 SHA-256 校验失败（来源 %s）", u)
				continue
			}
		}
		return data, nil
	}
	if lastErr == nil {
		lastErr = errors.New("无可用下载地址")
	}
	return nil, lastErr
}

func extractNodeArchive(zipBytes []byte, destDir string) error {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return err
	}
	if len(zr.File) > maxNodeArchiveEntries {
		return fmt.Errorf("压缩包条目数超出上限 (%d)", maxNodeArchiveEntries)
	}
	prefix := ""
	for _, f := range zr.File {
		norm := strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "./")
		if strings.HasSuffix(norm, "/pyproject.toml") {
			cand := strings.TrimSuffix(norm, "pyproject.toml")
			if prefix == "" || len(cand) < len(prefix) {
				prefix = cand
			}
		}
	}
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	var totalExtracted int64
	for _, f := range zr.File {
		if f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("压缩包包含不允许的符号链接条目：%s", f.Name)
		}
		norm := strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "./")
		if strings.HasPrefix(norm, "/") || strings.Contains(norm, ":") {
			return fmt.Errorf("越界压缩包路径：%s", f.Name)
		}
		if prefix != "" {
			if !strings.HasPrefix(norm, prefix) {
				continue
			}
			norm = strings.TrimPrefix(norm, prefix)
		}
		if norm == "" || strings.HasPrefix(norm, ".git/") || strings.HasPrefix(norm, ".local") {
			continue
		}
		nativeRel := filepath.FromSlash(norm)
		if filepath.IsAbs(nativeRel) || filepath.VolumeName(nativeRel) != "" {
			return fmt.Errorf("越界压缩包路径：%s", f.Name)
		}
		target := filepath.Join(absDest, nativeRel)
		rel, err := filepath.Rel(absDest, target)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return fmt.Errorf("越界压缩包路径：%s", f.Name)
		}
		if strings.HasSuffix(norm, "/") {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = rc.Close()
			return err
		}
		n, cerr := io.Copy(out, io.LimitReader(rc, maxNodeSingleFileBytes+1))
		closeErr := out.Close()
		_ = rc.Close()
		if cerr != nil {
			return cerr
		}
		if closeErr != nil {
			return closeErr
		}
		if n > maxNodeSingleFileBytes {
			return fmt.Errorf("压缩包单文件体积超出 32 MB 上限：%s", f.Name)
		}
		totalExtracted += n
		if totalExtracted > maxNodeTotalExtractBytes {
			return fmt.Errorf("压缩包总解压体积超出 128 MB 上限")
		}
	}
	return nil
}

func copyNodeTreeSkippingGit(srcDir, dstDir string) error {
	skipTop := map[string]bool{
		".git":          true,
		".local":        true,
		".local-data":   true,
		".worktrees":    true,
		"__pycache__":   true,
		".pytest_cache": true,
	}
	return filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil || rel == "." {
			return err
		}
		if d.IsDir() && skipTop[d.Name()] {
			return filepath.SkipDir
		}
		target := filepath.Join(dstDir, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			_ = out.Close()
			return err
		}
		return out.Close()
	})
}
