package diagnostics

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	maxLogScanBytes       = 2 * 1024 * 1024 // Read at most tail 2 MiB per log file
	maxLogExcerptLines    = 80
	maxLogExcerptHead     = 20
	maxLogExcerptTail     = maxLogExcerptLines - maxLogExcerptHead
	maxLogExcerptChars    = 16 * 1024
	defaultLogLeadWindow  = 5 * time.Second
	defaultLogTrailWindow = 15 * time.Second
)

// TaskTraceEvent represents a single recorded stage transition on a task.
type TaskTraceEvent struct {
	Ts         int64          `json:"ts"`
	Stage      string         `json:"stage"`
	Detail     string         `json:"detail,omitempty"`
	DurationMs *int64         `json:"durationMs,omitempty"`
	Meta       map[string]any `json:"meta,omitempty"`
}

// TaskBridgeInfo captures live Photoshop bridge connection state from Go.
type TaskBridgeInfo struct {
	Connected      bool
	PSVersion      string
	BridgeVersion  string
	BridgeOutdated bool
	Displaced      bool
	Theme          string
	Error          string
}

// TaskReportInput carries all data assembled on the Go side for one task.
type TaskReportInput struct {
	Now                time.Time
	AppVersion         string
	Platform           string
	SystemSnapshot     SnapshotInput
	Bridge             TaskBridgeInfo
	JSHostUnresponsive bool
	JSHostError        string
	RecoveredFromDisk  bool

	TaskID              string
	TabType             string
	AttachCanvas        *bool
	ModelID             string
	ModelName           string
	ProviderID          string
	ProviderName        string
	Status              string
	CurrentStage        string
	Progress            float64
	CreatedAtMs         int64
	CompletedAtMs       *int64
	Interrupted         bool
	HasCheckpoint       bool
	CheckpointEngine    string
	TargetCount         int
	FailedSubtasks      int
	ResultCount         int
	PromptChars         int
	NegativePromptChars int
	ToolResultKind      string

	DocumentWidth     int
	DocumentHeight    int
	SelectionWidth    int
	SelectionHeight   int
	InputWidth        int
	InputHeight       int
	RefImageCount     int
	OutputWidth       int
	OutputHeight      int
	OutputBytes       int64
	OutputDestination string
	OutputAspectRatio string
	MaskMode          string
	Feather           *int

	ProviderTaskID     string
	ComfyPromptID      string
	ComfyWorkflowID    string
	ComfyErrorNodeID   string
	ComfyErrorNodeName string
	ComfyErrorNodeType string
	HTTPStatus         int
	ErrorCode           string
	ErrorMessage        string
	ErrorDetail         string
	ErrorStack          string
	LastPlacementStatus string
	LastPlacementAction string
	LastPlacementAtMs   *int64
	LastPlacementError  string
	LastPlacementStack  string

	SafeParams   map[string]any
	HasTrace     bool
	TotalEvents  int
	DroppedEvent int
	Events       []TaskTraceEvent

	// Sensitive literals used strictly for defense-in-depth scrubbing (NEVER written to output).
	RedactLiterals []string

	// Companion log file path (e.g. applog.Path()) or pre-extracted lines for tests.
	CompanionLogPath  string
	CompanionLogLines []string
}

var (
	taskDataURLRe       = regexp.MustCompile(`(?i)data:[^;,\s"']+;base64,[A-Za-z0-9+/=]{16,}`)
	taskLongBase64Re    = regexp.MustCompile(`\b[A-Za-z0-9+/]{80,}={0,2}\b`)
	taskKeyHeaderRe     = regexp.MustCompile(`(?i)\b(authorization\s*:\s*(?:key|bearer)|key)\s+[A-Za-z0-9._~+/=-]{8,}`)
	taskExtraSecretKVRe = regexp.MustCompile(`(?i)\b(x-api-key|fal-key|api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|signature|sig|client_secret|secret|token|password|passwd)\s*([:=])\s*[^\s,;'"&)\]}]+`)
	taskExtraAPIKeyRe   = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{12,}|(?:sk|pk|rk|hf|fal|key)_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,})\b`)
	taskSignedQueryHint = regexp.MustCompile(`(?i)(?:^|&)(?:x-amz-[^=&]*|x-goog-[^=&]*|x-oss-[^=&]*|signature|sig|sign|token|expires|policy|credential|auth|key|access_token|api_key)=`)
	taskForbiddenKeyRe  = regexp.MustCompile(`(?i)(?:prompt|negative[-_]?prompt|document[-_]?name|doc[-_]?name|file[-_]?name|layer[-_]?name|native[-_]?path|file[-_]?path|path|authorization|api[-_]?key|token|secret|password|passwd|credential|signature|cookie|base64|image[-_]?url|data[-_]?url|selection[-_]?image|reference[-_]?images?|mask[-_]?image)`)
	applogLineTsRe      = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)`)
)

// SanitizeTaskText scrubs secrets, API keys, tokens, signed URLs, data URLs,
// base64 payloads, local paths, host/user identity, and explicit sensitive literals
// (such as prompt text or document name) while optionally preserving line breaks.
func SanitizeTaskText(raw string, redactLiterals []string, preserveLines bool) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	if !preserveLines {
		return sanitizeTaskSingleLine(raw, redactLiterals)
	}
	norm := strings.ReplaceAll(strings.ReplaceAll(raw, "\r\n", "\n"), "\r", "\n")
	lines := strings.Split(norm, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		cleaned := sanitizeTaskSingleLine(line, redactLiterals)
		if cleaned != "" {
			out = append(out, cleaned)
		}
	}
	return strings.Join(out, "\n")
}

func sanitizeTaskSingleLine(line string, redactLiterals []string) string {
	s := strings.TrimSpace(line)
	if s == "" {
		return ""
	}

	// 1. Scrub explicit sensitive literals (prompt text, document name, etc.) first.
	for _, lit := range redactLiterals {
		trimmed := strings.TrimSpace(lit)
		if len(trimmed) < 3 {
			continue
		}
		// Avoid false positives on tiny 3-char ASCII words unless they look like a filename.
		if len([]rune(trimmed)) < 4 && !strings.Contains(trimmed, ".") {
			continue
		}
		s = replaceAllCaseInsensitive(s, trimmed, "<redacted>")
	}

	// 2. Scrub inline data URLs and long base64 payloads before generic URL/token passes.
	s = taskDataURLRe.ReplaceAllString(s, "<redacted-data-url>")

	// 3. Scrub signed URLs completely (signed query params or presigned asset URLs).
	s = urlRe.ReplaceAllStringFunc(s, sanitizeTaskURL)

	// 4. Scrub extra key headers, API keys, and secret KV pairs.
	s = taskKeyHeaderRe.ReplaceAllString(s, "$1 <redacted>")
	s = taskExtraSecretKVRe.ReplaceAllString(s, "$1$2<redacted>")
	s = taskExtraAPIKeyRe.ReplaceAllString(s, "<redacted-key>")

	// 5. Run shared diagnostics.SanitizeText (paths, URLs, IPs, Bearer, home dirs, username, hostname).
	s = SanitizeText(s)

	// 6. Final pass for long raw base64 chunks.
	s = taskLongBase64Re.ReplaceAllStringFunc(s, func(m string) string {
		return fmt.Sprintf("<redacted-base64:%d>", len(m))
	})

	return strings.TrimSpace(s)
}

func sanitizeTaskURL(raw string) string {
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
	if u.RawQuery != "" && taskSignedQueryHint.MatchString(u.RawQuery) {
		return "<redacted-signed-url>" + trailing
	}
	// Delegate remaining URL redaction (userinfo, query, IP/local host) to shared helper.
	return sanitizeRawURL(raw)
}

// ShortTaskID derives a compact pure-ASCII task suffix suitable for display and filenames.
func ShortTaskID(taskID string) string {
	trimmed := strings.TrimSpace(taskID)
	if trimmed == "" {
		return "unknown"
	}
	parts := strings.Split(trimmed, "_")
	candidate := parts[len(parts)-1]
	if len(candidate) < 4 {
		candidate = trimmed
	}
	var b strings.Builder
	for _, r := range candidate {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	clean := strings.ToLower(b.String())
	if clean == "" {
		return "task"
	}
	if len(clean) > 8 {
		clean = clean[len(clean)-8:]
	}
	return clean
}

// BuildTaskExportFilename builds an ASCII-only UTF-8 .txt filename containing the short task ID and timestamp.
func BuildTaskExportFilename(taskID string, now time.Time) string {
	if now.IsZero() {
		now = time.Now()
	}
	return fmt.Sprintf("henji-task-diag-%s-%s.txt", ShortTaskID(taskID), now.Format("20060102-150405"))
}

// BuildTaskReport builds a complete, privacy-sanitized plain-text diagnostic report
// for a single task, reusing BuildReport for system & GPU hardware info.
func BuildTaskReport(ctx context.Context, in TaskReportInput) string {
	if ctx == nil {
		ctx = context.Background()
	}
	now := in.Now
	if now.IsZero() {
		now = time.Now()
	}

	appVer := sanitizeVersionOrFallback(in.AppVersion, "unknown")
	taskID := sanitizeTokenOrFallback(in.TaskID, "unknown")
	shortID := ShortTaskID(in.TaskID)
	tabType := sanitizeTokenOrFallback(in.TabType, "unknown")
	providerID := sanitizeTokenOrFallback(in.ProviderID, inferProviderFromModelID(in.ModelID))
	providerName := SanitizeTaskText(in.ProviderName, in.RedactLiterals, false)
	modelID := sanitizeTokenOrFallback(in.ModelID, "unknown")
	modelName := SanitizeTaskText(in.ModelName, in.RedactLiterals, false)
	status := sanitizeTokenOrFallback(in.Status, "unknown")
	currentStage := sanitizeTokenOrFallback(in.CurrentStage, inferCurrentStage(in))

	isComfy := strings.EqualFold(providerID, "comfyui") ||
		strings.HasPrefix(strings.ToLower(in.ModelID), "comfyui:") ||
		in.ToolResultKind == "comfyui-outputs" ||
		in.ComfyPromptID != "" ||
		in.ComfyWorkflowID != "" ||
		in.ComfyErrorNodeType != "" ||
		in.ComfyErrorNodeName != ""

	comfyRawEndpoint := strings.TrimSpace(in.SystemSnapshot.ComfyEndpoint)
	if comfyRawEndpoint == "" && in.SystemSnapshot.ComfyInstance != nil {
		comfyRawEndpoint = strings.TrimSpace(in.SystemSnapshot.ComfyInstance.Endpoint)
	}
	comfyEpKind, comfyEpPort, comfyCleanBase := classifyEndpoint(comfyRawEndpoint)

	// Reuse BuildReport strictly for system & GPU hardware info (without ComfyUI
	// installation fields), and run a direct short-timeout read-only live probe
	// against the configured ComfyUI address concurrently for ComfyUI tasks.
	envSnap := in.SystemSnapshot
	if strings.TrimSpace(envSnap.AppVersion) == "" {
		envSnap.AppVersion = in.AppVersion
	}
	if strings.TrimSpace(envSnap.Platform) == "" {
		envSnap.Platform = in.Platform
	}
	envSnap.ComfyInstance = nil
	envSnap.ComfyEndpoint = ""

	var (
		envReport   string
		comfyLive   comfyLiveProbe
		comfyProbed bool
		probeWG     sync.WaitGroup
	)
	probeWG.Add(1)
	go func() {
		defer probeWG.Done()
		envReport = BuildReport(ctx, envSnap)
	}()
	if isComfy && comfyCleanBase != "" {
		comfyProbed = true
		probeWG.Add(1)
		go func() {
			defer probeWG.Done()
			comfyLive = probeComfyLive(ctx, comfyCleanBase, comfyEpKind == "loopback")
		}()
	}
	probeWG.Wait()

	envSystemLines := extractMarkdownSection(envReport, "## 1. Installer & System")
	envGPULines := extractMarkdownSection(envReport, "## 2. GPU & Unified Memory")

	var b strings.Builder
	b.WriteString("# Henji AI Task Diagnostics\n")
	fmt.Fprintf(&b, "- generatedAt: %s\n", now.Format(time.RFC3339))
	fmt.Fprintf(&b, "- appVersion: %s\n", appVer)
	switch {
	case in.JSHostUnresponsive:
		if in.RecoveredFromDisk {
			b.WriteString("- jsHostStatus: timeout (脚本引擎未响应 / JS host unresponsive; fallback from Go snapshot + history.json)\n")
		} else {
			b.WriteString("- jsHostStatus: timeout (脚本引擎未响应 / JS host unresponsive; fallback from Go snapshot)\n")
		}
	case strings.TrimSpace(in.JSHostError) != "":
		fmt.Fprintf(&b, "- jsHostStatus: degraded (%s)\n", SanitizeTaskText(in.JSHostError, in.RedactLiterals, false))
	default:
		b.WriteString("- jsHostStatus: ok\n")
	}

	// 1. Environment & Photoshop Bridge
	b.WriteString("\n## 1. Environment & Photoshop\n")
	psVer := sanitizeVersionOrFallback(in.Bridge.PSVersion, "unknown")
	bridgeVer := sanitizeVersionOrFallback(in.Bridge.BridgeVersion, "unknown")
	fmt.Fprintf(&b, "- photoshopConnected: %t\n", in.Bridge.Connected)
	fmt.Fprintf(&b, "- photoshopVersion: %s\n", psVer)
	fmt.Fprintf(&b, "- bridgeVersion: %s\n", bridgeVer)
	if in.Bridge.BridgeOutdated {
		b.WriteString("- bridgeOutdated: true\n")
	}
	if in.Bridge.Displaced {
		b.WriteString("- bridgeDisplaced: true\n")
	}
	if theme := sanitizeTokenOrFallback(in.Bridge.Theme, ""); theme != "" {
		fmt.Fprintf(&b, "- theme: %s\n", theme)
	}
	if bErr := SanitizeTaskText(in.Bridge.Error, in.RedactLiterals, false); bErr != "" {
		fmt.Fprintf(&b, "- bridgeError: %s\n", bErr)
	}
	for _, line := range envSystemLines {
		if strings.HasPrefix(line, "- appVersion:") {
			continue
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	for _, line := range envGPULines {
		b.WriteString(line)
		b.WriteByte('\n')
	}

	// 2. Task Summary
	b.WriteString("\n## 2. Task Summary\n")
	fmt.Fprintf(&b, "- taskId: %s (short=%s)\n", taskID, shortID)
	modeSuffix := ""
	if in.TabType == "create" && in.AttachCanvas != nil {
		if *in.AttachCanvas {
			modeSuffix = " (edit)"
		} else {
			modeSuffix = " (generate)"
		}
	}
	fmt.Fprintf(&b, "- type: %s%s\n", tabType, modeSuffix)
	if providerName != "" && !strings.EqualFold(providerName, providerID) {
		fmt.Fprintf(&b, "- provider: %s (%s)\n", providerID, providerName)
	} else {
		fmt.Fprintf(&b, "- provider: %s\n", providerID)
	}
	if modelName != "" && modelName != modelID {
		fmt.Fprintf(&b, "- model: %s (%s)\n", modelID, modelName)
	} else {
		fmt.Fprintf(&b, "- model: %s\n", modelID)
	}
	fmt.Fprintf(&b, "- status: %s\n", status)
	fmt.Fprintf(&b, "- currentStage: %s\n", currentStage)
	if ps := sanitizeTokenOrFallback(in.LastPlacementStatus, ""); ps != "" {
		action := sanitizeTokenOrFallback(in.LastPlacementAction, "")
		if ps == "failed" {
			reason := firstSanitizedLine(in.LastPlacementError, in.RedactLiterals, 160)
			var parts []string
			if action != "" {
				parts = append(parts, "action="+action)
			}
			if reason != "" {
				parts = append(parts, "reason="+reason)
			}
			if len(parts) > 0 {
				fmt.Fprintf(&b, "- lastPlacement: failed (%s)\n", strings.Join(parts, ", "))
			} else {
				b.WriteString("- lastPlacement: failed\n")
			}
		} else if action != "" {
			fmt.Fprintf(&b, "- lastPlacement: %s (action=%s)\n", ps, action)
		} else {
			fmt.Fprintf(&b, "- lastPlacement: %s\n", ps)
		}
	}
	if in.Status == "running" && in.Progress > 0 {
		fmt.Fprintf(&b, "- progress: %.0f%%\n", in.Progress)
	}
	if in.Interrupted {
		b.WriteString("- interrupted: true\n")
	}
	if in.HasCheckpoint {
		eng := sanitizeTokenOrFallback(in.CheckpointEngine, "sdk")
		fmt.Fprintf(&b, "- hasCheckpoint: true (engine=%s)\n", eng)
	} else {
		b.WriteString("- hasCheckpoint: false\n")
	}
	if in.CreatedAtMs > 0 {
		createdTime := time.UnixMilli(in.CreatedAtMs)
		fmt.Fprintf(&b, "- createdAt: %s\n", createdTime.Format(time.RFC3339))
	}
	endMs := now.UnixMilli()
	if in.CompletedAtMs != nil && *in.CompletedAtMs > 0 {
		endMs = *in.CompletedAtMs
		fmt.Fprintf(&b, "- completedAt: %s\n", time.UnixMilli(endMs).Format(time.RFC3339))
	}
	if in.CreatedAtMs > 0 && endMs >= in.CreatedAtMs {
		fmt.Fprintf(&b, "- totalElapsed: %s\n", formatDurationMs(endMs-in.CreatedAtMs))
	}
	if stayMs, ok := computeCurrentStageStayMs(in, now.UnixMilli()); ok {
		fmt.Fprintf(&b, "- currentStageElapsed: %s\n", formatDurationMs(stayMs))
	}
	fmt.Fprintf(&b, "- promptChars: %d\n", max(0, in.PromptChars))
	if in.NegativePromptChars > 0 {
		fmt.Fprintf(&b, "- negativePromptChars: %d\n", in.NegativePromptChars)
	}
	if ptid := SanitizeTaskText(in.ProviderTaskID, in.RedactLiterals, false); ptid != "" {
		fmt.Fprintf(&b, "- providerTaskId: %s\n", ptid)
	}
	if in.HTTPStatus > 0 {
		fmt.Fprintf(&b, "- httpStatus: %d\n", in.HTTPStatus)
	}
	if in.ToolResultKind != "" {
		fmt.Fprintf(&b, "- toolResultKind: %s\n", sanitizeTokenOrFallback(in.ToolResultKind, "unknown"))
	}

	// Media & dimensions (strictly no document name, no image content, no signed URLs)
	targetCount := max(1, in.TargetCount)
	fmt.Fprintf(&b, "- images: target=%d, outputs=%d, failedSubtasks=%d, refInputs=%d\n",
		targetCount, max(0, in.ResultCount), max(0, in.FailedSubtasks), max(0, in.RefImageCount))
	if in.DocumentWidth > 0 && in.DocumentHeight > 0 {
		fmt.Fprintf(&b, "- documentSize: %dx%d\n", in.DocumentWidth, in.DocumentHeight)
	}
	if in.SelectionWidth > 0 && in.SelectionHeight > 0 {
		fmt.Fprintf(&b, "- selectionSize: %dx%d\n", in.SelectionWidth, in.SelectionHeight)
	}
	if in.InputWidth > 0 && in.InputHeight > 0 {
		fmt.Fprintf(&b, "- inputSize: %dx%d\n", in.InputWidth, in.InputHeight)
	}
	if in.OutputWidth > 0 && in.OutputHeight > 0 {
		fmt.Fprintf(&b, "- outputSize: %dx%d\n", in.OutputWidth, in.OutputHeight)
	}
	if in.OutputBytes > 0 {
		fmt.Fprintf(&b, "- outputBytes: %d (%s)\n", in.OutputBytes, formatByteSize(in.OutputBytes))
	}

	// Non-sensitive parameters
	writeSafeParams(&b, in)

	// ComfyUI section (only for ComfyUI tasks or when ComfyUI fields are present).
	// Reports only task-level facts and live read-only probe results — never unprobed
	// installation metadata filled with placeholder false/none values.
	if isComfy {
		b.WriteString("\n## 3. ComfyUI\n")
		if wfID := SanitizeTaskText(in.ComfyWorkflowID, in.RedactLiterals, false); wfID != "" {
			fmt.Fprintf(&b, "- workflowId: %s\n", wfID)
		}
		if pid := SanitizeTaskText(in.ComfyPromptID, in.RedactLiterals, false); pid != "" {
			fmt.Fprintf(&b, "- prompt_id: %s\n", pid)
		} else {
			b.WriteString("- prompt_id: none\n")
		}
		if nName := SanitizeTaskText(in.ComfyErrorNodeName, in.RedactLiterals, false); nName != "" {
			fmt.Fprintf(&b, "- errorNodeName: %s\n", nName)
		}
		if nType := SanitizeTaskText(in.ComfyErrorNodeType, in.RedactLiterals, false); nType != "" {
			fmt.Fprintf(&b, "- errorNodeType: %s\n", nType)
		}
		if nID := SanitizeTaskText(in.ComfyErrorNodeID, in.RedactLiterals, false); nID != "" {
			fmt.Fprintf(&b, "- errorNodeId: %s\n", nID)
		}
		fmt.Fprintf(&b, "- endpointKind: %s\n", comfyEpKind)
		if comfyEpPort > 0 {
			fmt.Fprintf(&b, "- endpointPort: %d\n", comfyEpPort)
		}
		if comfyProbed {
			writeTaskComfyLiveSection(&b, comfyLive)
		} else {
			b.WriteString("- reachable: false (no endpoint configured)\n")
		}
	}

	// Error Details
	cleanErrMsg := SanitizeTaskText(in.ErrorMessage, in.RedactLiterals, true)
	cleanErrDetail := SanitizeTaskText(in.ErrorDetail, in.RedactLiterals, true)
	cleanErrStack := SanitizeTaskText(in.ErrorStack, in.RedactLiterals, true)
	cleanPlaceErr := SanitizeTaskText(in.LastPlacementError, in.RedactLiterals, true)
	cleanPlaceStack := SanitizeTaskText(in.LastPlacementStack, in.RedactLiterals, true)
	hasPlaceErr := strings.EqualFold(in.LastPlacementStatus, "failed") || cleanPlaceErr != "" || cleanPlaceStack != ""
	if in.Status == "failed" || in.ErrorCode != "" || cleanErrMsg != "" || cleanErrDetail != "" || cleanErrStack != "" || hasPlaceErr {
		b.WriteString("\n## Error Details\n")
		if in.ErrorCode != "" {
			fmt.Fprintf(&b, "- errorCode: %s\n", sanitizeTokenOrFallback(in.ErrorCode, "unknown"))
		}
		if in.HTTPStatus > 0 {
			fmt.Fprintf(&b, "- httpStatus: %d\n", in.HTTPStatus)
		}
		if cleanErrMsg != "" {
			fmt.Fprintf(&b, "- errorMessage: %s\n", cleanErrMsg)
		}
		if cleanErrDetail != "" && cleanErrDetail != cleanErrMsg {
			b.WriteString("- errorDetail:\n")
			writeIndentedBlock(&b, cleanErrDetail)
		}
		if cleanErrStack != "" {
			b.WriteString("- errorStack:\n")
			writeIndentedBlock(&b, cleanErrStack)
		}
		if hasPlaceErr {
			if ps := sanitizeTokenOrFallback(in.LastPlacementStatus, ""); ps != "" {
				fmt.Fprintf(&b, "- placementStatus: %s\n", ps)
			}
			if pa := sanitizeTokenOrFallback(in.LastPlacementAction, ""); pa != "" {
				fmt.Fprintf(&b, "- placementAction: %s\n", pa)
			}
			if cleanPlaceErr != "" {
				b.WriteString("- placementError:\n")
				writeIndentedBlock(&b, cleanPlaceErr)
			}
			if cleanPlaceStack != "" {
				b.WriteString("- placementStack:\n")
				writeIndentedBlock(&b, cleanPlaceStack)
			}
		}
	}

	// Stage Durations & Timeline
	b.WriteString("\n## Stage Timeline\n")
	if !in.HasTrace || len(in.Events) == 0 {
		b.WriteString("- trace: 无过程记录 (no stage timeline recorded)\n")
	} else {
		events := append([]TaskTraceEvent(nil), in.Events...)
		sort.SliceStable(events, func(i, j int) bool {
			return events[i].Ts < events[j].Ts
		})

		// Per-stage durations summary
		stageDurs := computeStageDurations(events, endMs)
		if len(stageDurs) > 0 {
			b.WriteString("- stageDurations:\n")
			for _, sd := range stageDurs {
				fmt.Fprintf(&b, "  - %s: %s\n", sd.stage, formatDurationMs(sd.durationMs))
			}
		}

		totalEv := in.TotalEvents
		if totalEv < len(events) {
			totalEv = len(events) + max(0, in.DroppedEvent)
		}
		fmt.Fprintf(&b, "- events: %d recorded", totalEv)
		if in.DroppedEvent > 0 {
			fmt.Fprintf(&b, " (showing %d; %d middle events omitted)", len(events), in.DroppedEvent)
		}
		b.WriteByte('\n')

		baseTs := in.CreatedAtMs
		if baseTs <= 0 && len(events) > 0 {
			baseTs = events[0].Ts
		}
		for i, ev := range events {
			if in.DroppedEvent > 0 && i == 16 && len(events) > 16 {
				fmt.Fprintf(&b, "  ... (%d middle events omitted) ...\n", in.DroppedEvent)
			}
			relMs := ev.Ts - baseTs
			if relMs < 0 {
				relMs = 0
			}
			tsStr := time.UnixMilli(ev.Ts).Format("15:04:05.000")
			stage := sanitizeTokenOrFallback(ev.Stage, "event")
			detail := SanitizeTaskText(ev.Detail, in.RedactLiterals, false)
			var parts []string
			parts = append(parts, fmt.Sprintf("[+%s] %s %s", formatDurationMs(relMs), tsStr, stage))
			if detail != "" {
				parts = append(parts, "("+detail+")")
			}
			if ev.DurationMs != nil && *ev.DurationMs >= 0 {
				parts = append(parts, fmt.Sprintf("duration=%s", formatDurationMs(*ev.DurationMs)))
			}
			if len(ev.Meta) > 0 {
				metaStr := formatSafeMapInline(ev.Meta, in.RedactLiterals)
				if metaStr != "" {
					parts = append(parts, metaStr)
				}
			}
			fmt.Fprintf(&b, "  %s\n", strings.Join(parts, " "))
		}
	}

	// Companion Log Excerpt
	// When a task stage timeline is present, omit this task's redundant [TASK] lines so
	// the excerpt quota goes to surrounding RPC/bridge/proxy/error logs. Keep [TASK] lines
	// when no JS timeline is available (unresponsive JS host or legacy history).
	hasTaskTimeline := in.HasTrace && hasNonThumbnailTraceEvents(in.Events)
	logEndMs := endMs
	if in.LastPlacementAtMs != nil && *in.LastPlacementAtMs > logEndMs {
		logEndMs = *in.LastPlacementAtMs
	}
	for _, ev := range in.Events {
		if ev.Ts > logEndMs {
			logEndMs = ev.Ts
		}
	}
	b.WriteString("\n## Companion Log Excerpt\n")
	logLines := in.CompanionLogLines
	if len(logLines) == 0 && strings.TrimSpace(in.CompanionLogPath) != "" {
		logLines = ExtractCompanionLogExcerpt(in.CompanionLogPath, LogExcerptOptions{
			TaskID:              in.TaskID,
			ProviderTaskID:      in.ProviderTaskID,
			ComfyPromptID:       in.ComfyPromptID,
			StartMs:             in.CreatedAtMs,
			EndMs:               logEndMs,
			Now:                 now,
			RedactLiterals:      in.RedactLiterals,
			ExcludeOwnTaskTrace: hasTaskTimeline,
		})
	} else if len(logLines) > 0 {
		cleaned := make([]string, 0, len(logLines))
		for _, line := range logLines {
			if hasTaskTimeline && isOwnTaskTraceLogLine(line, in.TaskID, shortID) {
				continue
			}
			if c := SanitizeTaskText(line, in.RedactLiterals, false); c != "" {
				cleaned = append(cleaned, c)
			}
		}
		logLines = boundLogLines(cleaned)
	}
	if len(logLines) == 0 {
		b.WriteString("- lines: none\n")
	} else {
		fmt.Fprintf(&b, "- lines: %d\n", len(logLines))
		for _, line := range logLines {
			b.WriteString("  ")
			b.WriteString(line)
			b.WriteByte('\n')
		}
	}

	return b.String()
}

// LogExcerptOptions controls time-windowed extraction from companion.log.
type LogExcerptOptions struct {
	TaskID              string
	ProviderTaskID      string
	ComfyPromptID       string
	StartMs             int64
	EndMs               int64
	Now                 time.Time
	RedactLiterals      []string
	ExcludeOwnTaskTrace bool
}

// ExtractCompanionLogExcerpt reads relevant sanitized lines from companion.log
// (and companion.1.log if rotated) within the task's time window.
func ExtractCompanionLogExcerpt(logPath string, opts LogExcerptOptions) []string {
	trimmedPath := strings.TrimSpace(logPath)
	if trimmedPath == "" {
		return nil
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	startTime := now.Add(-5 * time.Minute)
	if opts.StartMs > 0 {
		startTime = time.UnixMilli(opts.StartMs).Add(-defaultLogLeadWindow)
	}
	endTime := now.Add(defaultLogTrailWindow)
	if opts.EndMs > 0 {
		endTime = time.UnixMilli(opts.EndMs).Add(defaultLogTrailWindow)
	}

	// Read rotated backup first (older lines), then active companion.log.
	ext := filepath.Ext(trimmedPath)
	base := strings.TrimSuffix(trimmedPath, ext)
	candidateFiles := []string{
		fmt.Sprintf("%s.1%s", base, ext),
		trimmedPath,
	}

	var matched []string
	var psbridgeErrors []string
	var fallbackWindow []string
	taskID := strings.TrimSpace(opts.TaskID)
	shortID := ShortTaskID(taskID)
	provID := strings.TrimSpace(opts.ProviderTaskID)
	promptID := strings.TrimSpace(opts.ComfyPromptID)

	for _, fpath := range candidateFiles {
		rawLines := readTailLines(fpath, maxLogScanBytes)
		for _, rawLine := range rawLines {
			ts, hasTs := parseApplogTimestamp(rawLine, now.Location())
			if hasTs && (ts.Before(startTime) || ts.After(endTime)) {
				continue
			}
			if opts.ExcludeOwnTaskTrace && isOwnTaskTraceLogLine(rawLine, taskID, shortID) {
				continue
			}
			isDirectMatch := (taskID != "" && strings.Contains(rawLine, taskID)) ||
				(provID != "" && len(provID) >= 6 && strings.Contains(rawLine, provID)) ||
				(promptID != "" && len(promptID) >= 6 && strings.Contains(rawLine, promptID)) ||
				(len(shortID) >= 6 && strings.Contains(rawLine, shortID))
			isPSBridgeErr := isPSBridgeFailureLogLine(rawLine)
			isRelevantCat := strings.Contains(rawLine, "[WARN]") ||
				strings.Contains(rawLine, "[ERROR]") ||
				strings.Contains(rawLine, "[TASK]") ||
				strings.Contains(rawLine, "[rpc]") ||
				strings.Contains(rawLine, "[psbridge]") ||
				strings.Contains(rawLine, "[proxy]") ||
				strings.Contains(rawLine, "[js]")

			if !isDirectMatch && !isPSBridgeErr && !isRelevantCat {
				continue
			}
			clean := SanitizeTaskText(rawLine, opts.RedactLiterals, false)
			if clean == "" {
				continue
			}
			if isPSBridgeErr {
				psbridgeErrors = append(psbridgeErrors, clean)
			} else if isDirectMatch {
				matched = append(matched, clean)
			} else if hasTs {
				fallbackWindow = append(fallbackWindow, clean)
			}
		}
	}

	// Keep psbridge warning/error lines even when direct taskId matches fill the quota.
	const maxPriorityPSBridgeLines = 20
	if len(psbridgeErrors) > maxPriorityPSBridgeLines {
		psbridgeErrors = psbridgeErrors[len(psbridgeErrors)-maxPriorityPSBridgeLines:]
	}
	if len(matched) == 0 && len(psbridgeErrors) == 0 {
		return boundLogLines(fallbackWindow)
	}

	combined := make([]string, 0, len(psbridgeErrors)+len(matched)+len(fallbackWindow))
	seen := make(map[string]bool, len(psbridgeErrors)+len(matched))
	appendUnique := func(src []string, limit int) {
		if limit <= 0 || len(src) == 0 {
			return
		}
		if len(src) > limit {
			src = src[len(src)-limit:]
		}
		for _, l := range src {
			if !seen[l] {
				seen[l] = true
				combined = append(combined, l)
			}
		}
	}
	appendUnique(psbridgeErrors, maxPriorityPSBridgeLines)
	if remaining := maxLogExcerptLines - len(combined); remaining > 0 {
		if len(matched) > remaining {
			headN := min(maxLogExcerptHead, remaining/3)
			tailN := remaining - headN
			appendUnique(matched[:headN], headN)
			appendUnique(matched[len(matched)-tailN:], tailN)
		} else {
			appendUnique(matched, remaining)
		}
	}
	if remaining := maxLogExcerptLines - len(combined); remaining > 0 {
		appendUnique(fallbackWindow, remaining)
	}
	sort.SliceStable(combined, func(i, j int) bool {
		return combined[i] < combined[j]
	})
	return boundLogLines(combined)
}

func isPSBridgeFailureLogLine(line string) bool {
	return strings.Contains(line, "[psbridge]") &&
		(strings.Contains(line, "[WARN]") || strings.Contains(line, "[ERROR]"))
}

func boundLogLines(lines []string) []string {
	if len(lines) == 0 {
		return nil
	}
	res := lines
	if len(res) > maxLogExcerptLines {
		omitted := len(res) - maxLogExcerptLines
		head := append([]string(nil), res[:maxLogExcerptHead]...)
		middle := res[maxLogExcerptHead : len(res)-maxLogExcerptTail]
		tail := res[len(res)-maxLogExcerptTail:]
		var preserved []string
		for _, l := range middle {
			if isPSBridgeFailureLogLine(l) {
				preserved = append(preserved, l)
			}
		}
		const maxPreservedMiddle = 10
		if len(preserved) > maxPreservedMiddle {
			preserved = preserved[len(preserved)-maxPreservedMiddle:]
		}
		if len(preserved) > 0 {
			trimHead := min(len(head), len(preserved))
			head = head[:len(head)-trimHead]
			res = append(head, fmt.Sprintf("... (%d log lines omitted) ...", max(1, omitted-len(preserved))))
			res = append(res, preserved...)
			res = append(res, tail...)
		} else {
			res = append(head, fmt.Sprintf("... (%d log lines omitted) ...", omitted))
			res = append(res, tail...)
		}
	}
	// Enforce total character budget, keeping tail + any psbridge failure lines.
	totalChars := 0
	for _, l := range res {
		totalChars += len(l) + 1
	}
	if totalChars <= maxLogExcerptChars {
		return res
	}
	keptIdx := make([]bool, len(res))
	budget := maxLogExcerptChars
	for i := len(res) - 1; i >= 0; i-- {
		if isPSBridgeFailureLogLine(res[i]) && len(res[i])+1 <= budget {
			keptIdx[i] = true
			budget -= len(res[i]) + 1
		}
	}
	for i := len(res) - 1; i >= 0; i-- {
		if keptIdx[i] {
			continue
		}
		if len(res[i])+1 > budget {
			continue
		}
		keptIdx[i] = true
		budget -= len(res[i]) + 1
	}
	trimmed := make([]string, 0, len(res))
	for i, l := range res {
		if keptIdx[i] {
			trimmed = append(trimmed, l)
		}
	}
	return trimmed
}

func readTailLines(path string, maxBytes int64) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() || st.Size() == 0 {
		return nil
	}
	startOffset := int64(0)
	if st.Size() > maxBytes {
		startOffset = st.Size() - maxBytes
		if _, err := f.Seek(startOffset, io.SeekStart); err != nil {
			return nil
		}
	}
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 512*1024)
	var lines []string
	first := true
	for scanner.Scan() {
		line := scanner.Text()
		if first && startOffset > 0 {
			// Skip potentially truncated leading line after seeking mid-file.
			first = false
			continue
		}
		first = false
		lines = append(lines, line)
	}
	return lines
}

func parseApplogTimestamp(line string, loc *time.Location) (time.Time, bool) {
	m := applogLineTsRe.FindStringSubmatch(line)
	if len(m) < 2 {
		return time.Time{}, false
	}
	if loc == nil {
		loc = time.Local
	}
	if t, err := time.ParseInLocation("2006-01-02T15:04:05.000", m[1], loc); err == nil {
		return t, true
	}
	if t, err := time.ParseInLocation("2006-01-02T15:04:05", m[1], loc); err == nil {
		return t, true
	}
	return time.Time{}, false
}

func extractMarkdownSection(report, header string) []string {
	lines := strings.Split(report, "\n")
	inSec := false
	var out []string
	for _, line := range lines {
		if strings.HasPrefix(line, "## ") {
			if inSec {
				break
			}
			if strings.TrimSpace(line) == header {
				inSec = true
			}
			continue
		}
		if inSec && strings.TrimSpace(line) != "" {
			out = append(out, line)
		}
	}
	return out
}

func inferProviderFromModelID(modelID string) string {
	low := strings.ToLower(strings.TrimSpace(modelID))
	if low == "" {
		return "unknown"
	}
	if strings.HasPrefix(low, "comfyui:") {
		return "comfyui"
	}
	if strings.HasPrefix(low, "ext:") {
		parts := strings.Split(low, ":")
		if len(parts) >= 2 {
			return "ext:" + parts[1]
		}
		return "ext"
	}
	if idx := strings.IndexByte(low, '-'); idx > 0 {
		return low[:idx]
	}
	return low
}

func inferCurrentStage(in TaskReportInput) string {
	if len(in.Events) > 0 {
		last := in.Events[len(in.Events)-1]
		if last.Detail != "" {
			return last.Stage + " (" + last.Detail + ")"
		}
		return last.Stage
	}
	return nonEmptyOr(in.Status, "unknown")
}

func computeCurrentStageStayMs(in TaskReportInput, nowMs int64) (int64, bool) {
	refEnd := nowMs
	if in.Status != "running" && in.CompletedAtMs != nil && *in.CompletedAtMs > 0 {
		refEnd = *in.CompletedAtMs
	}
	if len(in.Events) > 0 {
		lastTs := in.Events[len(in.Events)-1].Ts
		if lastTs > 0 {
			if refEnd >= lastTs {
				return refEnd - lastTs, true
			}
			if in.Status != "running" {
				return 0, true
			}
		}
	}
	if in.CreatedAtMs > 0 && refEnd >= in.CreatedAtMs {
		return refEnd - in.CreatedAtMs, true
	}
	return 0, false
}

func hasNonThumbnailTraceEvents(events []TaskTraceEvent) bool {
	for _, ev := range events {
		if !strings.EqualFold(strings.TrimSpace(ev.Stage), "thumbnail") {
			return true
		}
	}
	return false
}

func isOwnTaskTraceLogLine(line, taskID, shortID string) bool {
	if !strings.Contains(line, "[TASK]") {
		return false
	}
	if taskID != "" && strings.Contains(line, taskID) {
		return true
	}
	if len(shortID) >= 6 && strings.Contains(line, shortID) {
		return true
	}
	return false
}

func firstSanitizedLine(raw string, redactLiterals []string, maxRunes int) string {
	cleaned := SanitizeTaskText(raw, redactLiterals, true)
	if cleaned == "" {
		return ""
	}
	first := strings.TrimSpace(strings.SplitN(cleaned, "\n", 2)[0])
	if runes := []rune(first); maxRunes > 0 && len(runes) > maxRunes {
		return string(runes[:maxRunes]) + "..."
	}
	return first
}

func writeTaskComfyLiveSection(b *strings.Builder, live comfyLiveProbe) {
	reachable := live.caps != nil || live.stats != nil || live.tel != nil
	fmt.Fprintf(b, "- reachable: %t\n", reachable)
	if !reachable {
		if live.statsErr != "" {
			fmt.Fprintf(b, "- systemStats: %s\n", live.statsErr)
		}
		if live.capsErr != "" {
			fmt.Fprintf(b, "- capabilities: %s\n", live.capsErr)
		}
		return
	}

	var comfyVerRaw string
	if live.stats != nil && strings.TrimSpace(live.stats.System.ComfyUIVersion) != "" {
		comfyVerRaw = live.stats.System.ComfyUIVersion
	} else if live.caps != nil {
		comfyVerRaw = firstNonEmpty(live.caps.ComfyUIVersion, live.caps.ComfyUIVersionSnake)
	}
	if comfyVer := sanitizeVersionOrFallback(comfyVerRaw, ""); comfyVer != "" {
		fmt.Fprintf(b, "- comfyuiVersion: %s\n", comfyVer)
	}

	if live.caps != nil {
		bridgeOK := live.caps.BridgeAvailable || live.caps.BridgeAvailableSnake
		if nodeVer := sanitizeVersionOrFallback(firstNonEmpty(live.caps.NodeVersion, live.caps.NodeVersionSnake), ""); nodeVer != "" {
			fmt.Fprintf(b, "- henjiccNodeVersion: %s\n", nodeVer)
		}
		fmt.Fprintf(b, "- bridgeAvailable: %t\n", bridgeOK)
	} else if live.capsErr != "" {
		fmt.Fprintf(b, "- capabilities: %s\n", live.capsErr)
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
		if len(parts) > 0 {
			fmt.Fprintf(b, "- telemetry: ok (%s)\n", strings.Join(parts, ", "))
		}
	} else if live.telErr != "" && live.caps != nil {
		fmt.Fprintf(b, "- telemetry: %s\n", live.telErr)
	}

	if live.stats != nil {
		sys := live.stats.System
		var parts []string
		if osStr := SanitizeText(sys.OS); osStr != "" {
			parts = append(parts, fmt.Sprintf("os=%s", osStr))
		}
		if pyVer := SanitizeText(sys.PythonVersion); pyVer != "" {
			parts = append(parts, fmt.Sprintf("python_version=%q", pyVer))
		}
		if ptVer := SanitizeText(sys.PyTorchVersion); ptVer != "" {
			parts = append(parts, fmt.Sprintf("pytorch_version=%q", ptVer))
		}
		if env := SanitizeText(sys.DeployEnvironment); env != "" {
			parts = append(parts, fmt.Sprintf("deploy_environment=%q", env))
		}
		if v, ok := validNonNeg(sys.RAMTotal); ok {
			parts = append(parts, fmt.Sprintf("ram_total=%.2fGiB", v/gibBytes))
		}
		if v, ok := validNonNeg(sys.RAMFree); ok {
			parts = append(parts, fmt.Sprintf("ram_free=%.2fGiB", v/gibBytes))
		}
		if len(parts) > 0 {
			fmt.Fprintf(b, "- systemStats: ok (%s)\n", strings.Join(parts, ", "))
		}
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
			fmt.Fprintf(b, "- device[%d]: name=%q, vram_total=%s, vram_free=%s\n", i, devName, vTotal, vFree)
		}
	} else if live.statsErr != "" {
		fmt.Fprintf(b, "- systemStats: %s\n", live.statsErr)
	}
}

type stageDurationEntry struct {
	stage      string
	durationMs int64
}

func computeStageDurations(events []TaskTraceEvent, endMs int64) []stageDurationEntry {
	if len(events) == 0 {
		return nil
	}
	order := make([]string, 0, len(events))
	totals := make(map[string]int64, len(events))
	addDur := func(stage string, ms int64) {
		if ms < 0 {
			return
		}
		if _, ok := totals[stage]; !ok {
			order = append(order, stage)
		}
		totals[stage] += ms
	}
	for i, ev := range events {
		stage := sanitizeTokenOrFallback(ev.Stage, "event")
		if ev.DurationMs != nil && *ev.DurationMs >= 0 && stage != "complete" && stage != "fail" && stage != "cancel" {
			addDur(stage, *ev.DurationMs)
			continue
		}
		if stage == "complete" || stage == "fail" || stage == "cancel" {
			continue
		}
		var nextTs int64
		if i+1 < len(events) {
			nextTs = events[i+1].Ts
		} else if endMs > ev.Ts {
			nextTs = endMs
		}
		if nextTs >= ev.Ts && nextTs > 0 {
			addDur(stage, nextTs-ev.Ts)
		}
	}
	out := make([]stageDurationEntry, 0, len(order))
	for _, st := range order {
		out = append(out, stageDurationEntry{stage: st, durationMs: totals[st]})
	}
	return out
}

func writeSafeParams(b *strings.Builder, in TaskReportInput) {
	merged := map[string]string{}
	if in.OutputDestination != "" {
		merged["outputDestination"] = sanitizeTokenOrFallback(in.OutputDestination, "")
	}
	if in.OutputAspectRatio != "" {
		merged["outputAspectRatio"] = SanitizeTaskText(in.OutputAspectRatio, in.RedactLiterals, false)
	}
	if in.MaskMode != "" {
		merged["maskMode"] = sanitizeTokenOrFallback(in.MaskMode, "")
	}
	if in.Feather != nil {
		merged["feather"] = fmt.Sprintf("%d", *in.Feather)
	}
	for k, v := range in.SafeParams {
		if taskForbiddenKeyRe.MatchString(k) {
			continue
		}
		cleanKey := sanitizeTokenOrFallback(k, "")
		if cleanKey == "" {
			continue
		}
		valStr := formatSafeScalar(v, in.RedactLiterals)
		if valStr != "" {
			merged[cleanKey] = valStr
		}
	}
	if len(merged) == 0 {
		return
	}
	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s=%s", k, merged[k]))
	}
	fmt.Fprintf(b, "- parameters: %s\n", strings.Join(parts, ", "))
}

func formatSafeMapInline(m map[string]any, redactLiterals []string) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		if !taskForbiddenKeyRe.MatchString(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	var parts []string
	for _, k := range keys {
		vStr := formatSafeScalar(m[k], redactLiterals)
		if vStr != "" {
			parts = append(parts, fmt.Sprintf("%s=%s", sanitizeTokenOrFallback(k, k), vStr))
		}
	}
	return strings.Join(parts, " ")
}

func formatSafeScalar(v any, redactLiterals []string) string {
	switch x := v.(type) {
	case bool:
		return fmt.Sprintf("%t", x)
	case int:
		return fmt.Sprintf("%d", x)
	case int64:
		return fmt.Sprintf("%d", x)
	case float64:
		if x == float64(int64(x)) {
			return fmt.Sprintf("%d", int64(x))
		}
		return fmt.Sprintf("%.4g", x)
	case string:
		return SanitizeTaskText(x, redactLiterals, false)
	default:
		return ""
	}
}

func formatDurationMs(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	if ms < 1000 {
		return fmt.Sprintf("%dms", ms)
	}
	secs := float64(ms) / 1000.0
	if secs < 60 {
		return fmt.Sprintf("%.2fs", secs)
	}
	mins := int(secs) / 60
	rem := secs - float64(mins*60)
	return fmt.Sprintf("%dm%.1fs", mins, rem)
}

func formatByteSize(bytes int64) string {
	if bytes < 1024 {
		return fmt.Sprintf("%d B", bytes)
	}
	if bytes < 1024*1024 {
		return fmt.Sprintf("%.1f KiB", float64(bytes)/1024.0)
	}
	return fmt.Sprintf("%.2f MiB", float64(bytes)/(1024.0*1024.0))
}

func writeIndentedBlock(b *strings.Builder, text string) {
	for _, line := range strings.Split(text, "\n") {
		b.WriteString("  ")
		b.WriteString(line)
		b.WriteByte('\n')
	}
}
