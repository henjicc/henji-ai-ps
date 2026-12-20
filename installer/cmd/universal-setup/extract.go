package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	appDialogTitle      = "痕迹 AI（Photoshop 版）安装器"
	tempDirPrefix       = "henji-ai-ps-setup-"
	maxEmbeddedExeBytes = 256 * 1024 * 1024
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

func isValidSafeExeFilename(name string) bool {
	if name == "" || strings.Contains(name, "..") || strings.ContainsAny(name, `/\`) {
		return false
	}
	if !strings.HasSuffix(strings.ToLower(name), ".exe") {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		ok := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func isHexSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !ok {
			return false
		}
	}
	return true
}

func resolvePayload(manifestRaw []byte, arch string, gzByArch map[string][]byte) (payloadEntry, []byte, error) {
	if len(manifestRaw) == 0 {
		return payloadEntry{}, nil, errors.New("安装包未内置离线程序载荷，请重新下载官方安装包")
	}
	var manifest payloadManifest
	if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
		return payloadEntry{}, nil, fmt.Errorf("解析安装包内嵌清单失败：%w", err)
	}
	entry, ok := manifest.Entries[arch]
	if !ok {
		return payloadEntry{}, nil, fmt.Errorf("安装包缺少 %s 架构程序清单", arch)
	}
	if !isValidSafeExeFilename(entry.Filename) {
		return payloadEntry{}, nil, fmt.Errorf("安装包内嵌文件名非法：%q", entry.Filename)
	}
	if entry.Size <= 0 || entry.Size > maxEmbeddedExeBytes {
		return payloadEntry{}, nil, fmt.Errorf("安装包内嵌程序体积异常（%d 字节）", entry.Size)
	}
	if !isHexSHA256(strings.TrimSpace(entry.SHA256)) {
		return payloadEntry{}, nil, errors.New("安装包内嵌校验值格式无效")
	}
	gzBytes := gzByArch[arch]
	if len(gzBytes) == 0 {
		return payloadEntry{}, nil, fmt.Errorf("安装包缺少 %s 架构离线载荷，请重新下载", arch)
	}
	return entry, gzBytes, nil
}

// extractVerifiedPayload decompresses gzBytes into a fresh per-PID temp folder,
// verifies exact byte length and SHA-256 checksum, and closes/syncs the file before returning.
// On any error, the temporary directory is removed before returning.
func extractVerifiedPayload(baseTempDir string, pid int, entry payloadEntry, gzBytes []byte) (string, string, error) {
	if !isValidSafeExeFilename(entry.Filename) {
		return "", "", fmt.Errorf("非法的目标文件名：%q", entry.Filename)
	}
	if entry.Size <= 0 || entry.Size > maxEmbeddedExeBytes {
		return "", "", fmt.Errorf("内嵌载荷体积越界：%d", entry.Size)
	}
	if !isHexSHA256(strings.TrimSpace(entry.SHA256)) {
		return "", "", errors.New("内嵌载荷 SHA-256 无效")
	}

	tempDir, err := os.MkdirTemp(baseTempDir, fmt.Sprintf("%s%d-", tempDirPrefix, pid))
	if err != nil {
		return "", "", fmt.Errorf("创建临时解压目录失败：%w", err)
	}
	cleanupOnErr := true
	defer func() {
		if cleanupOnErr {
			_ = removeDirWithRetry(tempDir, 3*time.Second)
		}
	}()

	gzr, err := gzip.NewReader(bytes.NewReader(gzBytes))
	if err != nil {
		return "", "", fmt.Errorf("安装包数据损坏（无法解压）：%w", err)
	}
	defer gzr.Close()

	exePath := filepath.Join(tempDir, entry.Filename)
	outFile, err := os.OpenFile(exePath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return "", "", fmt.Errorf("写入临时安装程序失败：%w", err)
	}
	closed := false
	defer func() {
		if !closed {
			_ = outFile.Close()
		}
	}()

	hasher := sha256.New()
	limited := io.LimitReader(gzr, entry.Size+1)
	written, copyErr := io.Copy(io.MultiWriter(outFile, hasher), limited)
	if copyErr != nil {
		return "", "", fmt.Errorf("解压原生安装程序失败：%w", copyErr)
	}
	if written != entry.Size {
		return "", "", fmt.Errorf("安装包体积校验失败（期望 %d 字节，实际 %d 字节），文件可能已损坏", entry.Size, written)
	}
	if err := gzr.Close(); err != nil {
		return "", "", fmt.Errorf("安装包压缩校验失败：%w", err)
	}
	if err := outFile.Sync(); err != nil {
		return "", "", fmt.Errorf("刷新临时安装程序失败：%w", err)
	}
	closed = true
	if err := outFile.Close(); err != nil {
		return "", "", fmt.Errorf("关闭临时安装程序失败：%w", err)
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(actualSHA, strings.TrimSpace(entry.SHA256)) {
		return "", "", fmt.Errorf("安装包完整性校验失败（SHA-256 不匹配），请重新下载官方安装包")
	}

	cleanupOnErr = false
	return tempDir, exePath, nil
}

// runExtractedChild launches the native installer with forwarded args and waits strictly
// for that child process to exit. Standard streams stay nil so os/exec does not attach
// pipe-copying goroutines that would block on a detached installed grandchild window.
func runExtractedChild(exePath string, args []string) (exitCode int, startErr error) {
	cmd := exec.Command(exePath, args...)
	if err := cmd.Start(); err != nil {
		return 1, fmt.Errorf("启动原生安装程序失败：%w", err)
	}
	if err := cmd.Wait(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return exitErr.ExitCode(), nil
		}
		return 1, fmt.Errorf("等待安装程序结束失败：%w", err)
	}
	return 0, nil
}

// removeDirWithRetry removes tempDir with brief retries to tolerate short antivirus
// or Windows file-handle release delays immediately after the child process exits.
func removeDirWithRetry(dir string, timeout time.Duration) error {
	if strings.TrimSpace(dir) == "" {
		return nil
	}
	deadline := time.Now().Add(timeout)
	var lastErr error
	for {
		err := os.RemoveAll(dir)
		if err == nil {
			if _, statErr := os.Stat(dir); os.IsNotExist(statErr) {
				return nil
			}
		} else {
			lastErr = err
		}
		if time.Now().After(deadline) {
			return lastErr
		}
		time.Sleep(150 * time.Millisecond)
	}
}

func runUniversalSetup(args []string) int {
	arch, err := detectNativeArch()
	if err != nil {
		showErrorDialog(appDialogTitle, err.Error())
		return 1
	}

	entry, gzBytes, err := resolvePayload(
		embeddedManifestJSON,
		arch,
		map[string][]byte{
			"amd64": embeddedAMD64Gz,
			"arm64": embeddedARM64Gz,
		},
	)
	if err != nil {
		showErrorDialog(appDialogTitle, err.Error())
		return 1
	}

	tempDir, exePath, err := extractVerifiedPayload("", os.Getpid(), entry, gzBytes)
	if err != nil {
		showErrorDialog(appDialogTitle, err.Error())
		return 1
	}
	defer func() {
		_ = removeDirWithRetry(tempDir, 5*time.Second)
	}()

	exitCode, startErr := runExtractedChild(exePath, args)
	if startErr != nil {
		showErrorDialog(appDialogTitle, startErr.Error())
		return 1
	}
	return exitCode
}
