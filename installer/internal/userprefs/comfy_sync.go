package userprefs

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	comfySyncFileName = "comfyui-sync.json"

	ComfySyncSchemaVersion = 1
	ComfySyncByInstaller   = "installer"
	ComfySyncByPSPlugin    = "ps-plugin"
)

// ComfySyncState is the non-sensitive shared sync payload exchanged between the
// desktop installer and Photoshop UXP plugin via %APPDATA%\HenjiAI-PS-Installer\comfyui-sync.json.
type ComfySyncState struct {
	SchemaVersion     int    `json:"schemaVersion"`
	Endpoint          string `json:"endpoint,omitempty"`
	EndpointUpdatedAt int64  `json:"endpointUpdatedAt,omitempty"`
	AutoEnableAt      int64  `json:"autoEnableAt,omitempty"`
	UpdatedBy         string `json:"updatedBy,omitempty"`
}

var comfySyncNow = func() int64 {
	return time.Now().UnixMilli()
}

func comfySyncPath() (string, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, appConfigDirName, comfySyncFileName), nil
}

// NormalizeSyncEndpoint validates and normalizes an http/https ComfyUI endpoint.
// Rejects non-http(s) schemes, embedded credentials, missing hosts, and invalid ports,
// strips query/fragment and trailing slashes, and matches PS plugin URL normalization.
func NormalizeSyncEndpoint(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	if u.User != nil {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return "", false
	}
	port := u.Port()
	if port != "" {
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 {
			return "", false
		}
		if (scheme == "http" && p == 80) || (scheme == "https" && p == 443) {
			port = ""
		}
	}

	hostPort := host
	if strings.Contains(host, ":") {
		if port != "" {
			hostPort = net.JoinHostPort(host, port)
		} else {
			hostPort = "[" + host + "]"
		}
	} else if port != "" {
		hostPort = net.JoinHostPort(host, port)
	}

	cleanPath := strings.TrimRight(u.EscapedPath(), "/")
	if cleanPath != "" && !strings.HasPrefix(cleanPath, "/") {
		cleanPath = "/" + cleanPath
	}
	return scheme + "://" + hostPort + cleanPath, true
}

// IsLoopbackEndpoint reports whether raw is a valid http/https endpoint targeting
// a local loopback address (localhost, *.localhost, 127.0.0.0/8, or ::1).
func IsLoopbackEndpoint(raw string) bool {
	norm, ok := NormalizeSyncEndpoint(raw)
	if !ok {
		return false
	}
	u, err := url.Parse(norm)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// LoadComfySync reads and validates comfyui-sync.json. Returns (zero, false) when
// missing, unreadable, malformed, or carrying an unsupported schema version.
func LoadComfySync() (ComfySyncState, bool) {
	fp, err := comfySyncPath()
	if err != nil {
		return ComfySyncState{}, false
	}
	raw, err := os.ReadFile(fp)
	if err != nil {
		return ComfySyncState{}, false
	}
	var st ComfySyncState
	if err := json.Unmarshal(raw, &st); err != nil {
		return ComfySyncState{}, false
	}
	if st.SchemaVersion != ComfySyncSchemaVersion {
		return ComfySyncState{}, false
	}

	if norm, ok := NormalizeSyncEndpoint(st.Endpoint); ok {
		st.Endpoint = norm
		if st.EndpointUpdatedAt < 0 {
			st.EndpointUpdatedAt = 0
		}
	} else {
		st.Endpoint = ""
		st.EndpointUpdatedAt = 0
	}
	if st.AutoEnableAt < 0 {
		st.AutoEnableAt = 0
	}
	st.UpdatedBy = strings.TrimSpace(st.UpdatedBy)

	if st.Endpoint == "" && st.AutoEnableAt == 0 {
		return ComfySyncState{}, false
	}
	return st, true
}

// SaveComfySync atomically persists a validated ComfySyncState via temp-file + rename (0600).
func SaveComfySync(state ComfySyncState) error {
	clean := ComfySyncState{
		SchemaVersion: ComfySyncSchemaVersion,
		UpdatedBy:     strings.TrimSpace(state.UpdatedBy),
	}
	if strings.TrimSpace(state.Endpoint) != "" {
		norm, ok := NormalizeSyncEndpoint(state.Endpoint)
		if !ok {
			return fmt.Errorf("invalid comfy sync endpoint: %q", state.Endpoint)
		}
		clean.Endpoint = norm
		if state.EndpointUpdatedAt > 0 {
			clean.EndpointUpdatedAt = state.EndpointUpdatedAt
		}
	}
	if state.AutoEnableAt > 0 {
		clean.AutoEnableAt = state.AutoEnableAt
	}
	if clean.Endpoint == "" && clean.AutoEnableAt == 0 {
		return errors.New("comfy sync state requires endpoint or autoEnableAt")
	}

	fp, err := comfySyncPath()
	if err != nil {
		return err
	}
	dir := filepath.Dir(fp)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(clean, "", "  ")
	if err != nil {
		return err
	}

	tmpFile, err := os.CreateTemp(dir, ".comfyui-sync.*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	if _, err := tmpFile.Write(raw); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, fp); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// UpdateComfySyncFromInstaller merges an installer-side endpoint update into
// comfyui-sync.json while preserving existing AutoEnableAt and guarding any
// remote/LAN endpoint previously written by the Photoshop plugin during passive updates.
func UpdateComfySyncFromInstaller(endpoint string, autoEnable bool) error {
	trimmed := strings.TrimSpace(endpoint)
	var normEP string
	if trimmed != "" {
		var ok bool
		normEP, ok = NormalizeSyncEndpoint(trimmed)
		if !ok {
			return fmt.Errorf("invalid comfy sync endpoint: %q", endpoint)
		}
	} else if !autoEnable {
		return errors.New("empty comfy sync endpoint")
	}

	existing, hasExisting := LoadComfySync()
	isPSRemote := hasExisting &&
		existing.UpdatedBy == ComfySyncByPSPlugin &&
		existing.Endpoint != "" &&
		!IsLoopbackEndpoint(existing.Endpoint)

	if isPSRemote && !autoEnable {
		return nil
	}

	now := comfySyncNow()
	next := ComfySyncState{
		SchemaVersion: ComfySyncSchemaVersion,
		AutoEnableAt:  existing.AutoEnableAt,
		UpdatedBy:     ComfySyncByInstaller,
	}

	if normEP != "" {
		next.Endpoint = normEP
		next.EndpointUpdatedAt = now
	} else if hasExisting && existing.Endpoint != "" {
		next.Endpoint = existing.Endpoint
		next.EndpointUpdatedAt = existing.EndpointUpdatedAt
	}

	if autoEnable {
		next.AutoEnableAt = now
	}

	return SaveComfySync(next)
}
