package diagnostics

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
)

const (
	gibBytes            = 1024.0 * 1024.0 * 1024.0
	comfyProbeTimeout   = 1500 * time.Millisecond
	maxLiveResponseSize = 256 * 1024
	maxErrorSummaryLen  = 240
)

// HostProbe holds strictly non-identifying hardware & OS telemetry probed locally.
type HostProbe struct {
	WindowsBuild     string
	MacOSVersion     string
	PhysicalRAMBytes uint64
	OSRAMTotalBytes  uint64
	OSRAMAvailBytes  uint64
	HWReservedBytes  uint64
	GPUs             []GPUAdapter
	NVMLAvailable    bool
	PDHGPUAvailable  bool
}

// GPUAdapter describes one non-software DXGI display/compute adapter.
type GPUAdapter struct {
	Description          string
	VendorID             uint32
	DedicatedVideoBytes  uint64
	DedicatedSystemBytes uint64
	SharedSystemBytes    uint64
	LUIDPresent          bool
	UMA                  bool
	CacheCoherentUMA     bool
	UMAMethod            string // "d3d12" | "heuristic" | "unknown"
}

// SnapshotInput carries the installer's in-memory UI state into BuildReport.
type SnapshotInput struct {
	AppVersion       string
	Platform         string
	PSInstances      []psdetect.PSInstance
	PsPreflight      psdetect.PreflightEnv
	ComfyInstance    *comfydetect.ComfyInstance
	ComfyEndpoint    string
	MountedDirsCount int
	PluginUpdate     *updater.CheckResult
	NodeUpdate       *updater.CheckResult
	UpdateError      string
}

// Package-level hook so unit tests can inject deterministic hardware probes.
var probeHostFn = probeHost

// inferUMAFromMemory falls back to comparing physical vs OS-visible RAM and
// dedicated vs shared GPU memory when D3D12 architecture queries are unavailable.
func inferUMAFromMemory(dedicatedBytes, sharedBytes, physicalBytes, osTotalBytes, hwReservedBytes uint64) bool {
	const mib = 1024 * 1024
	if physicalBytes > 0 && osTotalBytes > 0 && hwReservedBytes >= 512*mib && dedicatedBytes > 0 {
		if dedicatedBytes <= hwReservedBytes+2*1024*mib && hwReservedBytes*2 >= dedicatedBytes {
			return true
		}
	}
	if dedicatedBytes <= 512*mib && sharedBytes >= 2*1024*mib && sharedBytes >= dedicatedBytes*4 {
		return true
	}
	return false
}

// BuildReport collects host hardware info, installer state, and optional
// whitelisted live ComfyUI telemetry into a strictly sanitized plain-text report.
func BuildReport(ctx context.Context, in SnapshotInput) string {
	if ctx == nil {
		ctx = context.Background()
	}

	rawEndpoint := strings.TrimSpace(in.ComfyEndpoint)
	if rawEndpoint == "" && in.ComfyInstance != nil {
		rawEndpoint = strings.TrimSpace(in.ComfyInstance.Endpoint)
	}
	epKind, epPort, cleanBaseURL := classifyEndpoint(rawEndpoint)
	comfyRunning := in.ComfyInstance != nil && in.ComfyInstance.Running

	// Run host hardware probes and live ComfyUI HTTP probes concurrently so the
	// combined report easily fits within the caller's interactive timeout budget.
	var (
		probe    HostProbe
		live     comfyLiveProbe
		hasLive  bool
		probeWG  sync.WaitGroup
	)
	probeWG.Add(1)
	go func() {
		defer probeWG.Done()
		probe = probeHostFn(ctx)
	}()
	if comfyRunning && cleanBaseURL != "" {
		hasLive = true
		probeWG.Add(1)
		go func() {
			defer probeWG.Done()
			live = probeComfyLive(ctx, cleanBaseURL, epKind == "loopback")
		}()
	}
	probeWG.Wait()

	appVer := sanitizeVersionOrFallback(in.AppVersion, "unknown")
	platformKey := sanitizeTokenOrFallback(in.Platform, updater.CurrentInstallerPlatformKey())
	winBuild := sanitizeVersionOrFallback(probe.WindowsBuild, "n/a")

	var b strings.Builder
	b.WriteString("# Henji AI Installer Diagnostics\n")

	// 1. Installer & System
	b.WriteString("\n## 1. Installer & System\n")
	fmt.Fprintf(&b, "- appVersion: %s\n", appVer)
	fmt.Fprintf(&b, "- os/arch: %s/%s\n", runtime.GOOS, runtime.GOARCH)
	fmt.Fprintf(&b, "- platformKey: %s\n", platformKey)
	fmt.Fprintf(&b, "- windowsBuild: %s\n", winBuild)
	if macVer := SanitizeText(probe.MacOSVersion); macVer != "" {
		fmt.Fprintf(&b, "- macosVersion: %s\n", macVer)
	}
	fmt.Fprintf(&b, "- physicalRamGiB: %s\n", formatGiBOrNA(probe.PhysicalRAMBytes))
	fmt.Fprintf(&b, "- osRamTotalGiB: %s\n", formatGiBOrNA(probe.OSRAMTotalBytes))
	fmt.Fprintf(&b, "- osRamAvailGiB: %s\n", formatGiBOrNA(probe.OSRAMAvailBytes))
	if probe.PhysicalRAMBytes > 0 && probe.OSRAMTotalBytes > 0 {
		fmt.Fprintf(&b, "- hwReservedGiB: %.2f\n", float64(probe.HWReservedBytes)/gibBytes)
	} else {
		b.WriteString("- hwReservedGiB: n/a\n")
	}

	// 2. GPU & Unified Memory
	b.WriteString("\n## 2. GPU & Unified Memory\n")
	fmt.Fprintf(&b, "- nvmlAvailable: %t\n", probe.NVMLAvailable)
	fmt.Fprintf(&b, "- pdhGpuAvailable: %t\n", probe.PDHGPUAvailable)
	if len(probe.GPUs) == 0 {
		b.WriteString("- adapters: none\n")
	} else {
		for i, g := range probe.GPUs {
			name := SanitizeText(g.Description)
			if name == "" {
				name = "unknown"
			}
			umaMethod := sanitizeTokenOrFallback(g.UMAMethod, "unknown")
			fmt.Fprintf(
				&b,
				"- adapter[%d]: name=%q, vendorId=0x%04x, dedicatedGiB=%.2f, dedicatedSysGiB=%.2f, sharedGiB=%.2f, luidPresent=%t, uma=%t, cacheCoherentUma=%t, umaSource=%s\n",
				i,
				name,
				g.VendorID,
				float64(g.DedicatedVideoBytes)/gibBytes,
				float64(g.DedicatedSystemBytes)/gibBytes,
				float64(g.SharedSystemBytes)/gibBytes,
				g.LUIDPresent,
				g.UMA,
				g.CacheCoherentUMA,
				umaMethod,
			)
		}
	}

	// 3. Photoshop Summary (strictly path-free)
	b.WriteString("\n## 3. Photoshop\n")
	wvVer := sanitizeVersionOrFallback(in.PsPreflight.WebView2Version, "none")
	fmt.Fprintf(&b, "- webview2: available=%t, version=%s\n", in.PsPreflight.WebView2Available, wvVer)
	fmt.Fprintf(&b, "- ccxConflict: %t\n", in.PsPreflight.CcxConflictDetected)
	fmt.Fprintf(&b, "- instances: %d\n", len(in.PSInstances))
	for i, ps := range in.PSInstances {
		ver := sanitizeVersionOrFallback(ps.Version, "unknown")
		kind := SanitizeText(ps.Kind)
		if kind == "" {
			kind = "unknown"
		}
		installed := sanitizeVersionOrFallback(ps.InstalledVersion, "none")
		bridgeVer := sanitizeVersionOrFallback(ps.BridgeInstalledVersion, "none")
		fmt.Fprintf(
			&b,
			"- ps[%d]: version=%s, kind=%s, compatible=%t, running=%t, needsAdmin=%t, installedVersion=%s, bridgeVersion=%s\n",
			i,
			ver,
			kind,
			ps.Compatible,
			ps.Running,
			ps.NeedsAdmin,
			installed,
			bridgeVer,
		)
	}

	// 4. ComfyUI Summary & Whitelisted Live Telemetry
	b.WriteString("\n## 4. ComfyUI\n")

	detected := in.ComfyInstance != nil
	kind := "none"
	ver := "none"
	running := comfyRunning
	bridgeAvail := false
	epSource := "none"
	henjiccInstalled := false
	henjiccVer := "none"
	henjiccHasGit := false
	if in.ComfyInstance != nil {
		kind = nonEmptyOr(SanitizeText(in.ComfyInstance.Kind), "unknown")
		ver = sanitizeVersionOrFallback(in.ComfyInstance.Version, "unknown")
		bridgeAvail = in.ComfyInstance.BridgeAvailable
		epSource = nonEmptyOr(SanitizeText(in.ComfyInstance.EndpointSource), "unknown")
		henjiccInstalled = in.ComfyInstance.HenjiccInstalled
		henjiccVer = sanitizeVersionOrFallback(in.ComfyInstance.HenjiccVersion, "none")
		henjiccHasGit = in.ComfyInstance.HenjiccHasGit
	}
	mountedCount := in.MountedDirsCount
	if mountedCount < 0 {
		mountedCount = 0
	}

	fmt.Fprintf(&b, "- detected: %t\n", detected)
	fmt.Fprintf(&b, "- kind: %s\n", kind)
	fmt.Fprintf(&b, "- version: %s\n", ver)
	fmt.Fprintf(&b, "- running: %t\n", running)
	fmt.Fprintf(&b, "- bridgeAvailable: %t\n", bridgeAvail)
	fmt.Fprintf(&b, "- endpointKind: %s\n", epKind)
	if epPort > 0 {
		fmt.Fprintf(&b, "- endpointPort: %d\n", epPort)
	} else {
		b.WriteString("- endpointPort: n/a\n")
	}
	fmt.Fprintf(&b, "- endpointSource: %s\n", epSource)
	fmt.Fprintf(&b, "- henjiccInstalled: %t\n", henjiccInstalled)
	fmt.Fprintf(&b, "- henjiccVersion: %s\n", henjiccVer)
	fmt.Fprintf(&b, "- henjiccHasGit: %t\n", henjiccHasGit)
	fmt.Fprintf(&b, "- mountedDirsCount: %d\n", mountedCount)

	if hasLive {
		writeComfyLiveSection(&b, live)
	} else {
		b.WriteString("- liveTelemetry: skipped\n")
	}

	// 5. Updater Status
	b.WriteString("\n## 5. Updater\n")
	fmt.Fprintf(&b, "- plugin: %s\n", formatUpdateStatus(in.PluginUpdate))
	fmt.Fprintf(&b, "- node: %s\n", formatUpdateStatus(in.NodeUpdate))
	if errSummary := strings.TrimSpace(in.UpdateError); errSummary != "" {
		cleanedErr := SanitizeText(errSummary)
		if runes := []rune(cleanedErr); len(runes) > maxErrorSummaryLen {
			cleanedErr = string(runes[:maxErrorSummaryLen]) + "…"
		}
		fmt.Fprintf(&b, "- lastError: %s\n", cleanedErr)
	} else {
		b.WriteString("- lastError: none\n")
	}

	return b.String()
}

// classifyEndpoint maps a ComfyUI endpoint URL to its privacy-safe category, port,
// and sanitized scheme://host[:port] base URL (stripping userinfo, paths, and queries).
func classifyEndpoint(raw string) (kind string, port int, cleanBase string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "empty", 0, ""
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "empty", 0, ""
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return "empty", 0, ""
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return "empty", 0, ""
	}

	portStr := u.Port()
	if portStr != "" {
		p, perr := strconv.Atoi(portStr)
		if perr != nil || p <= 0 || p > 65535 {
			return "empty", 0, ""
		}
		port = p
	} else if scheme == "https" {
		port = 443
	} else {
		port = 80
	}

	// Reconstruct clean base URL without userinfo, path, query, or fragment.
	hostPort := u.Host
	if portStr == "" {
		hostPort = host
	}
	cleanBase = scheme + "://" + hostPort

	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return "loopback", port, cleanBase
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLoopback() {
			return "loopback", port, cleanBase
		}
		if ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
			return "lan", port, cleanBase
		}
		return "remote", port, cleanBase
	}
	if !strings.Contains(host, ".") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".lan") ||
		strings.HasSuffix(host, ".home") ||
		strings.HasSuffix(host, ".internal") {
		return "lan", port, cleanBase
	}
	return "remote", port, cleanBase
}

type comfyCapsPayload struct {
	BridgeAvailable      bool   `json:"bridgeAvailable"`
	BridgeAvailableSnake bool   `json:"bridge_available"`
	ProtocolVersion      int    `json:"protocolVersion"`
	ProtocolVersionSnake int    `json:"protocol_version"`
	NodeVersion          string `json:"nodeVersion"`
	NodeVersionSnake     string `json:"node_version"`
	ComfyUIVersion       string `json:"comfyuiVersion"`
	ComfyUIVersionSnake  string `json:"comfyui_version"`
	Telemetry            bool   `json:"telemetry"`
}

type comfyTelemetryPayload struct {
	GPUName            string   `json:"gpuName"`
	GPUUtil            *float64 `json:"gpuUtil"`
	GPUTemp            *float64 `json:"gpuTemp"`
	VRAMUsedBytes      *float64 `json:"vramUsedBytes"`
	VRAMTotalBytes     *float64 `json:"vramTotalBytes"`
	VRAMReservedBytes  *float64 `json:"vramReservedBytes"`
	RAMUsedBytes       *float64 `json:"ramUsedBytes"`
	RAMTotalBytes      *float64 `json:"ramTotalBytes"`
	CPUUtil            *float64 `json:"cpuUtil"`
	QueueRunning       *int     `json:"queueRunning"`
	QueuePending       *int     `json:"queuePending"`
	MemoryArchitecture string   `json:"memoryArchitecture"`
	UnifiedMemory      *bool    `json:"unifiedMemory"`
	Backend            string   `json:"backend"`
	VRAMBackend        string   `json:"vramBackend"`
}

// comfySystemStatsPayload strictly whitelists safe hardware/runtime fields.
// ComfyUI's `system.argv` and any path fields are intentionally omitted.
type comfySystemStatsPayload struct {
	System struct {
		OS                string   `json:"os"`
		PythonVersion     string   `json:"python_version"`
		PyTorchVersion    string   `json:"pytorch_version"`
		ComfyUIVersion    string   `json:"comfyui_version"`
		DeployEnvironment string   `json:"deploy_environment"`
		RAMTotal          *float64 `json:"ram_total"`
		RAMFree           *float64 `json:"ram_free"`
	} `json:"system"`
	Devices []struct {
		Name      string   `json:"name"`
		VRAMTotal *float64 `json:"vram_total"`
		VRAMFree  *float64 `json:"vram_free"`
	} `json:"devices"`
}

type comfyLiveProbe struct {
	caps      *comfyCapsPayload
	capsErr   string
	tel       *comfyTelemetryPayload
	telErr    string
	stats     *comfySystemStatsPayload
	statsErr  string
}

func probeComfyLive(ctx context.Context, cleanBaseURL string, isLoopback bool) comfyLiveProbe {
	probeCtx, cancel := context.WithTimeout(ctx, comfyProbeTimeout)
	defer cancel()

	transport := &http.Transport{
		DisableKeepAlives: true,
	}
	if !isLoopback {
		transport.Proxy = http.ProxyFromEnvironment
	}
	defer transport.CloseIdleConnections()

	client := &http.Client{
		Transport: transport,
		Timeout:   comfyProbeTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	var out comfyLiveProbe
	var wg sync.WaitGroup
	wg.Add(3)

	go func() {
		defer wg.Done()
		var p comfyCapsPayload
		if st := fetchWhitelistedJSON(probeCtx, client, cleanBaseURL+"/henjicc/ps/capabilities", &p); st == "" {
			out.caps = &p
		} else {
			out.capsErr = st
		}
	}()

	go func() {
		defer wg.Done()
		var p comfyTelemetryPayload
		if st := fetchWhitelistedJSON(probeCtx, client, cleanBaseURL+"/henjicc/ps/telemetry", &p); st == "" {
			out.tel = &p
		} else {
			out.telErr = st
		}
	}()

	go func() {
		defer wg.Done()
		var p comfySystemStatsPayload
		if st := fetchWhitelistedJSON(probeCtx, client, cleanBaseURL+"/system_stats", &p); st == "" {
			out.stats = &p
		} else {
			out.statsErr = st
		}
	}()

	wg.Wait()
	return out
}

func fetchWhitelistedJSON(ctx context.Context, client *http.Client, targetURL string, dst any) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return "invalid-request"
	}
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return "timeout"
		}
		return "unreachable"
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Sprintf("http-%d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxLiveResponseSize))
	if err != nil {
		return "read-error"
	}
	if err := json.Unmarshal(body, dst); err != nil {
		return "invalid-json"
	}
	return ""
}

func writeComfyLiveSection(b *strings.Builder, live comfyLiveProbe) {
	if live.caps != nil {
		bridgeOK := live.caps.BridgeAvailable || live.caps.BridgeAvailableSnake
		proto := live.caps.ProtocolVersion
		if proto == 0 {
			proto = live.caps.ProtocolVersionSnake
		}
		nodeVer := sanitizeVersionOrFallback(firstNonEmpty(live.caps.NodeVersion, live.caps.NodeVersionSnake), "none")
		comfyVer := sanitizeVersionOrFallback(firstNonEmpty(live.caps.ComfyUIVersion, live.caps.ComfyUIVersionSnake), "unknown")
		fmt.Fprintf(
			b,
			"- capabilities: ok (bridgeAvailable=%t, protocol=%d, nodeVersion=%s, comfyuiVersion=%s, telemetry=%t)\n",
			bridgeOK,
			proto,
			nodeVer,
			comfyVer,
			live.caps.Telemetry,
		)
	} else {
		fmt.Fprintf(b, "- capabilities: %s\n", nonEmptyOr(live.capsErr, "unavailable"))
	}

	if live.tel != nil {
		var parts []string
		if name := SanitizeText(live.tel.GPUName); name != "" {
			parts = append(parts, fmt.Sprintf("gpuName=%q", name))
		}
		if v, ok := validNonNeg(live.tel.GPUUtil); ok {
			parts = append(parts, fmt.Sprintf("gpuUtil=%.0f%%", v))
		}
		if v, ok := validNonNeg(live.tel.GPUTemp); ok {
			parts = append(parts, fmt.Sprintf("gpuTemp=%.0fC", v))
		}
		if v, ok := validNonNeg(live.tel.VRAMUsedBytes); ok {
			parts = append(parts, fmt.Sprintf("vramUsedGiB=%.2f", v/gibBytes))
		}
		if v, ok := validNonNeg(live.tel.VRAMTotalBytes); ok {
			parts = append(parts, fmt.Sprintf("vramTotalGiB=%.2f", v/gibBytes))
		}
		if v, ok := validNonNeg(live.tel.VRAMReservedBytes); ok {
			parts = append(parts, fmt.Sprintf("vramReservedGiB=%.2f", v/gibBytes))
		}
		if v, ok := validNonNeg(live.tel.RAMUsedBytes); ok {
			parts = append(parts, fmt.Sprintf("ramUsedGiB=%.2f", v/gibBytes))
		}
		if v, ok := validNonNeg(live.tel.RAMTotalBytes); ok {
			parts = append(parts, fmt.Sprintf("ramTotalGiB=%.2f", v/gibBytes))
		}
		if v, ok := validNonNeg(live.tel.CPUUtil); ok {
			parts = append(parts, fmt.Sprintf("cpuUtil=%.0f%%", v))
		}
		if live.tel.QueueRunning != nil {
			parts = append(parts, fmt.Sprintf("queueRunning=%d", *live.tel.QueueRunning))
		}
		if live.tel.QueuePending != nil {
			parts = append(parts, fmt.Sprintf("queuePending=%d", *live.tel.QueuePending))
		}
		if live.tel.UnifiedMemory != nil {
			parts = append(parts, fmt.Sprintf("unifiedMemory=%t", *live.tel.UnifiedMemory))
		}
		if arch := SanitizeText(live.tel.MemoryArchitecture); arch != "" {
			parts = append(parts, fmt.Sprintf("memoryArchitecture=%s", arch))
		}
		if be := SanitizeText(firstNonEmpty(live.tel.VRAMBackend, live.tel.Backend)); be != "" {
			parts = append(parts, fmt.Sprintf("backend=%s", be))
		}
		if len(parts) == 0 {
			b.WriteString("- telemetry: ok (empty)\n")
		} else {
			fmt.Fprintf(b, "- telemetry: ok (%s)\n", strings.Join(parts, ", "))
		}
	} else {
		fmt.Fprintf(b, "- telemetry: %s\n", nonEmptyOr(live.telErr, "unavailable"))
	}

	if live.stats != nil {
		sys := live.stats.System
		var parts []string
		parts = append(parts, fmt.Sprintf("os=%s", nonEmptyOr(SanitizeText(sys.OS), "unknown")))
		parts = append(parts, fmt.Sprintf("python_version=%q", nonEmptyOr(SanitizeText(sys.PythonVersion), "unknown")))
		parts = append(parts, fmt.Sprintf("pytorch_version=%q", nonEmptyOr(SanitizeText(sys.PyTorchVersion), "unknown")))
		parts = append(parts, fmt.Sprintf("comfyui_version=%q", sanitizeVersionOrFallback(sys.ComfyUIVersion, "unknown")))
		if env := SanitizeText(sys.DeployEnvironment); env != "" {
			parts = append(parts, fmt.Sprintf("deploy_environment=%q", env))
		}
		if v, ok := validNonNeg(sys.RAMTotal); ok {
			parts = append(parts, fmt.Sprintf("ram_total=%.2fGiB", v/gibBytes))
		}
		if v, ok := validNonNeg(sys.RAMFree); ok {
			parts = append(parts, fmt.Sprintf("ram_free=%.2fGiB", v/gibBytes))
		}
		fmt.Fprintf(b, "- systemStats: ok (%s)\n", strings.Join(parts, ", "))
		for i, dev := range live.stats.Devices {
			devName := nonEmptyOr(SanitizeText(dev.Name), "unknown")
			vTotal := "n/a"
			if v, ok := validNonNeg(dev.VRAMTotal); ok {
				vTotal = fmt.Sprintf("%.2fGiB", v/gibBytes)
			}
			vFree := "n/a"
			if v, ok := validNonNeg(dev.VRAMFree); ok {
				vFree = fmt.Sprintf("%.2fGiB", v/gibBytes)
			}
			fmt.Fprintf(b, "- systemStats.device[%d]: name=%q, vram_total=%s, vram_free=%s\n", i, devName, vTotal, vFree)
		}
	} else {
		fmt.Fprintf(b, "- systemStats: %s\n", nonEmptyOr(live.statsErr, "unavailable"))
	}
}

func formatUpdateStatus(res *updater.CheckResult) string {
	if res == nil {
		return "unchecked"
	}
	cur := sanitizeVersionOrFallback(res.CurrentVersion, "unknown")
	latest := sanitizeVersionOrFallback(res.LatestVersion, "unknown")
	ch := sanitizeTokenOrFallback(res.Channel, "unknown")
	host := extractSafeDomainHost(res.SourceURL)
	return fmt.Sprintf("current=%s, latest=%s, hasUpdate=%t, channel=%s, sourceHost=%s", cur, latest, res.HasUpdate, ch, host)
}

func extractSafeDomainHost(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "none"
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "none"
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return "none"
	}
	if net.ParseIP(host) != nil {
		return "<redacted-ip>"
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || !strings.Contains(host, ".") {
		return "<redacted-host>"
	}
	return SanitizeText(host)
}

var (
	safeVersionRe     = regexp.MustCompile(`^[vV]?\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z._-]+)?$`)
	safeTokenRe       = regexp.MustCompile(`^[0-9A-Za-z._/-]+$`)
	quotedWinPathRe   = regexp.MustCompile(`(?i)(["'])(?:[A-Za-z]:(?:\\|/[^/])[^"'\r\n]*|\\\\[^\\/\s"'\r\n]+\\[^"'\r\n]+)["']`)
	uncPathRe         = regexp.MustCompile(`\\\\[^\\/\s"'<>|\r\n]+(?:\\[^\s"'<>|,;()[\]{}:\r\n]*)+`)
	winDrivePathRe    = regexp.MustCompile(`\b[A-Za-z]:[\\/](?:[^\s"'<>|,;()[\]{}:\r\n]| [A-Za-z0-9._()+-]{1,32}(?: [A-Za-z0-9._()+-]{1,32})?[\\/])*[^\s"'<>|,;()[\]{}:\r\n]*`)
	unixUserPathRe    = regexp.MustCompile(`/(?:Users|home|root|var/folders|private/var)/[^\s"'<>|,;()[\]{}:\r\n]+`)
	urlRe             = regexp.MustCompile(`(?i)\b(?:https?|wss?)://[^\s"'<>)\]]+`)
	bearerRe          = regexp.MustCompile(`(?i)\b(bearer|authorization\s*:\s*bearer)\s+[A-Za-z0-9._~+/=-]{4,}`)
	secretKVRe        = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|henjicc_ps_token|client_secret|secret|token|password|passwd)\s*([:=])\s*[^\s,;'"&)\]]+`)
	knownAPIKeyRe     = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,})\b`)
	ipv4CandidateRe   = regexp.MustCompile(`(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?::\d{1,5})?`)
	ipv6BracketRe     = regexp.MustCompile(`\[[0-9a-fA-F:]*:[0-9a-fA-F:]*:[0-9a-fA-F:.]*\](?::\d{1,5})?`)
	ipv6BareRe        = regexp.MustCompile(`\b(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}\b`)
	multiSpaceRe      = regexp.MustCompile(`[\r\n\t]+`)
)

// SanitizeText scrubs local drive paths, UNC paths, Unix home paths, URL queries/userinfo,
// IPv4/IPv6 addresses, Bearer tokens, API keys, and local OS user/host identifiers.
func SanitizeText(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = multiSpaceRe.ReplaceAllString(s, " ")

	// 1. Scrub local OS home dir first (exact path including spaces) before generic rules.
	s = scrubLocalHomeDirs(s)

	// 2. Scrub URLs: strip userinfo, query string, fragment, and IP hosts.
	s = urlRe.ReplaceAllStringFunc(s, sanitizeRawURL)

	// 3. Scrub secrets / Bearer tokens / API keys.
	s = bearerRe.ReplaceAllString(s, "$1 <redacted>")
	s = secretKVRe.ReplaceAllString(s, "$1$2<redacted>")
	s = knownAPIKeyRe.ReplaceAllString(s, "<redacted-key>")

	// 4. Scrub Windows quoted paths, UNC paths, Windows drive paths, and Unix home paths.
	s = quotedWinPathRe.ReplaceAllString(s, "${1}<redacted-path>${1}")
	s = uncPathRe.ReplaceAllString(s, "<redacted-path>")
	s = winDrivePathRe.ReplaceAllStringFunc(s, func(tok string) string {
		if len(tok) >= 4 && strings.HasPrefix(tok[1:], "://") {
			return tok
		}
		return "<redacted-path>"
	})
	s = unixUserPathRe.ReplaceAllString(s, "<redacted-path>")

	// 5. Scrub IPv4 and IPv6 literals.
	s = redactIPv4Literals(s)
	s = ipv6BracketRe.ReplaceAllString(s, "<redacted-ip>")
	s = ipv6BareRe.ReplaceAllStringFunc(s, func(tok string) string {
		if net.ParseIP(tok) != nil {
			return "<redacted-ip>"
		}
		return tok
	})

	// 6. Scrub runtime hostname and username as defense-in-depth.
	s = scrubLocalIdentityTokens(s)

	return strings.TrimSpace(s)
}

func sanitizeRawURL(raw string) string {
	// Trim common trailing sentence punctuation that is not part of the URL.
	trimmed := raw
	trailing := ""
	for len(trimmed) > 0 {
		last := trimmed[len(trimmed)-1]
		if last == '.' || last == ',' || last == ';' || last == ':' {
			trailing = string(last) + trailing
			trimmed = trimmed[:len(trimmed)-1]
			continue
		}
		break
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return "<redacted-url>" + trailing
	}
	u.User = nil
	u.RawQuery = ""
	u.ForceQuery = false
	u.Fragment = ""

	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" || net.ParseIP(host) != nil {
		return strings.ToLower(u.Scheme) + "://<redacted-ip>" + trailing
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		!strings.Contains(host, ".") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".lan") ||
		strings.HasSuffix(host, ".internal") {
		return strings.ToLower(u.Scheme) + "://<redacted-host>" + trailing
	}
	return u.String() + trailing
}

func redactIPv4Literals(s string) string {
	matches := ipv4CandidateRe.FindAllStringIndex(s, -1)
	if len(matches) == 0 {
		return s
	}
	var b strings.Builder
	last := 0
	for _, m := range matches {
		start, end := m[0], m[1]
		if start > 0 && isIPBoundaryBlockingChar(s[start-1]) {
			continue
		}
		if end < len(s) && isIPBoundaryBlockingChar(s[end]) {
			continue
		}
		b.WriteString(s[last:start])
		b.WriteString("<redacted-ip>")
		last = end
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

func isIPBoundaryBlockingChar(c byte) bool {
	return (c >= '0' && c <= '9') || c == '.' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func scrubLocalHomeDirs(s string) string {
	candidates := []string{
		os.Getenv("USERPROFILE"),
		os.Getenv("HOME"),
	}
	if h, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, h)
	}
	seen := make(map[string]bool)
	for _, dir := range candidates {
		dir = strings.TrimSpace(dir)
		if len(dir) < 4 {
			continue
		}
		variants := []string{
			filepath.Clean(dir),
			filepath.ToSlash(filepath.Clean(dir)),
			strings.ReplaceAll(filepath.Clean(dir), "/", `\`),
		}
		for _, v := range variants {
			low := strings.ToLower(v)
			if seen[low] {
				continue
			}
			seen[low] = true
			s = replaceAllCaseInsensitive(s, v, "<redacted-path>")
		}
	}
	return s
}

func scrubLocalIdentityTokens(s string) string {
	hostCandidates := []string{os.Getenv("COMPUTERNAME")}
	if h, err := os.Hostname(); err == nil {
		hostCandidates = append(hostCandidates, h)
	}
	for _, h := range hostCandidates {
		h = strings.TrimSpace(h)
		if len(h) >= 3 && !strings.EqualFold(h, "localhost") {
			s = replaceTokenCaseInsensitive(s, h, "<redacted-host>")
		}
	}

	userCandidates := []string{os.Getenv("USERNAME"), os.Getenv("USER")}
	for _, u := range userCandidates {
		u = strings.TrimSpace(u)
		if len(u) >= 3 {
			s = replaceTokenCaseInsensitive(s, u, "<redacted-user>")
		}
	}
	return s
}

func replaceAllCaseInsensitive(s, needle, replacement string) string {
	if needle == "" || len(s) < len(needle) {
		return s
	}
	lowS := strings.ToLower(s)
	lowN := strings.ToLower(needle)
	var b strings.Builder
	i := 0
	for {
		idx := strings.Index(lowS[i:], lowN)
		if idx < 0 {
			if i == 0 {
				return s
			}
			b.WriteString(s[i:])
			return b.String()
		}
		pos := i + idx
		b.WriteString(s[i:pos])
		b.WriteString(replacement)
		i = pos + len(needle)
	}
}

func replaceTokenCaseInsensitive(s, token, replacement string) string {
	if token == "" || len(s) < len(token) {
		return s
	}
	lowS := strings.ToLower(s)
	lowT := strings.ToLower(token)
	var b strings.Builder
	i := 0
	replaced := false
	for i < len(s) {
		idx := strings.Index(lowS[i:], lowT)
		if idx < 0 {
			if !replaced {
				return s
			}
			b.WriteString(s[i:])
			return b.String()
		}
		pos := i + idx
		end := pos + len(token)
		leftOK := pos == 0 || !isAlphaNum(s[pos-1])
		rightOK := end == len(s) || !isAlphaNum(s[end])
		if leftOK && rightOK {
			b.WriteString(s[i:pos])
			b.WriteString(replacement)
			replaced = true
			i = end
			continue
		}
		b.WriteString(s[i : pos+1])
		i = pos + 1
	}
	if !replaced {
		return s
	}
	return b.String()
}

func isAlphaNum(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

func sanitizeVersionOrFallback(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fallback
	}
	if safeVersionRe.MatchString(trimmed) {
		if ip := net.ParseIP(trimmed); ip != nil && (ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsUnspecified()) {
			return "<redacted-ip>"
		}
		return trimmed
	}
	if cleaned := SanitizeText(trimmed); cleaned != "" {
		return cleaned
	}
	return fallback
}

func sanitizeTokenOrFallback(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fallback
	}
	if safeTokenRe.MatchString(trimmed) && net.ParseIP(trimmed) == nil {
		return trimmed
	}
	if cleaned := SanitizeText(trimmed); cleaned != "" {
		return cleaned
	}
	return fallback
}

func formatGiBOrNA(bytes uint64) string {
	if bytes == 0 {
		return "n/a"
	}
	return fmt.Sprintf("%.2f", float64(bytes)/gibBytes)
}

func validNonNeg(v *float64) (float64, bool) {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v < 0 {
		return 0, false
	}
	return *v, true
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func nonEmptyOr(val, fallback string) string {
	if strings.TrimSpace(val) != "" {
		return val
	}
	return fallback
}
