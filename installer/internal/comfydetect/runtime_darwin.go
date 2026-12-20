//go:build darwin

package comfydetect

import (
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type darwinProcRow struct {
	PID     uint32
	CmdLine string
}

// DiscoverRunning inspects currently running Python / ComfyUI processes on macOS,
// extracting their ComfyUI root directory via CLI flags + `lsof` cwd and ground-truth
// listening TCP ports via `lsof -iTCP -sTCP:LISTEN`.
func DiscoverRunning() []RunningComfy {
	ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
	defer cancel()

	psOut, err := exec.CommandContext(ctx, "/bin/ps", "-axo", "pid=,args=").Output()
	if err != nil {
		return nil
	}

	rows := parseDarwinPSLines(string(psOut))
	if len(rows) == 0 {
		return nil
	}

	var candidates []darwinProcRow
	for _, r := range rows {
		if looksLikeDarwinComfyProcess(r.CmdLine) {
			candidates = append(candidates, r)
		}
	}
	if len(candidates) == 0 {
		return nil
	}

	pidPorts := collectDarwinListeningPorts(ctx)

	var out []RunningComfy
	seenRoot := make(map[string]bool)
	for _, proc := range candidates {
		cwd := readDarwinProcessCWD(ctx, proc.PID)
		root := inferComfyRootFromProcess(proc.CmdLine, cwd)
		if root == "" {
			continue
		}
		ports := candidateDarwinPortsForPID(pidPorts[proc.PID], proc.CmdLine)
		ep, port, bridgeOK, ver := resolveDarwinLiveEndpointFromPorts(ports)
		if ep == "" && len(ports) > 0 {
			port = ports[0]
			ep = fmt.Sprintf("http://127.0.0.1:%d", port)
		}
		key := strings.ToLower(filepath.Clean(root)) + "|" + ep
		if seenRoot[key] {
			continue
		}
		seenRoot[key] = true
		out = append(out, RunningComfy{
			PID:             proc.PID,
			RootDir:         root,
			Endpoint:        ep,
			Port:            port,
			CommandLine:     proc.CmdLine,
			BridgeAvailable: bridgeOK,
			LiveVersion:     ver,
		})
	}
	return out
}

func parseDarwinPSLines(raw string) []darwinProcRow {
	var rows []darwinProcRow
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		idx := strings.IndexAny(trimmed, " \t")
		if idx <= 0 {
			continue
		}
		pidVal, err := strconv.ParseUint(trimmed[:idx], 10, 32)
		if err != nil || pidVal == 0 {
			continue
		}
		cmdLine := strings.TrimSpace(trimmed[idx+1:])
		if cmdLine == "" {
			continue
		}
		rows = append(rows, darwinProcRow{
			PID:     uint32(pidVal),
			CmdLine: cmdLine,
		})
	}
	return rows
}

func looksLikeDarwinComfyProcess(cmdLine string) bool {
	low := strings.ToLower(cmdLine)
	if !strings.Contains(low, "main.py") {
		return false
	}
	tokens := splitCommandTokens(cmdLine)
	if len(tokens) == 0 {
		return false
	}
	exeBase := strings.ToLower(filepath.Base(strings.Trim(tokens[0], `"'`)))
	if strings.HasPrefix(exeBase, "python") || exeBase == "uv" {
		return true
	}
	// Handle `/usr/bin/env python3 main.py` or paths containing spaces before `python3`.
	for i := 1; i < len(tokens) && i <= 3; i++ {
		tokBase := strings.ToLower(filepath.Base(strings.Trim(tokens[i], `"'`)))
		if strings.HasPrefix(tokBase, "python") {
			return true
		}
	}
	return false
}

func collectDarwinListeningPorts(ctx context.Context) map[uint32][]int {
	lsofCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(lsofCtx, "/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn").Output()
	if err != nil && len(out) == 0 {
		return map[uint32][]int{}
	}
	return parseLsofListeningPorts(string(out))
}

func parseLsofListeningPorts(raw string) map[uint32][]int {
	res := make(map[uint32][]int)
	var curPID uint32
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if len(line) < 2 {
			continue
		}
		switch line[0] {
		case 'p':
			if pid, err := strconv.ParseUint(line[1:], 10, 32); err == nil {
				curPID = uint32(pid)
			} else {
				curPID = 0
			}
		case 'n':
			if curPID == 0 {
				continue
			}
			addr := line[1:]
			// Strip optional " (LISTEN)" suffix if present.
			if sp := strings.IndexByte(addr, ' '); sp > 0 {
				addr = addr[:sp]
			}
			colon := strings.LastIndexByte(addr, ':')
			if colon < 0 || colon+1 >= len(addr) {
				continue
			}
			if port, err := strconv.Atoi(addr[colon+1:]); err == nil && port > 0 && port <= 65535 {
				res[curPID] = appendUniquePort(res[curPID], port)
			}
		}
	}
	return res
}

func readDarwinProcessCWD(ctx context.Context, pid uint32) string {
	cwdCtx, cancel := context.WithTimeout(ctx, 1*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cwdCtx, "/usr/sbin/lsof", "-a", "-p", strconv.FormatUint(uint64(pid), 10), "-d", "cwd", "-Fn").Output()
	if err != nil && len(out) == 0 {
		return ""
	}
	return parseLsofCWD(string(out))
}

func parseLsofCWD(raw string) string {
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "n/") {
			return strings.TrimSpace(line[1:])
		}
	}
	return ""
}

func candidateDarwinPortsForPID(socketPorts []int, cmdLine string) []int {
	var out []int
	seen := make(map[int]bool)
	add := func(p int) {
		if p <= 0 || p > 65535 || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}
	_, argPort := ParseEndpointFromCommand(cmdLine)
	add(argPort)
	for _, p := range socketPorts {
		add(p)
	}
	if strings.Contains(strings.ToLower(cmdLine), "comfyui.app") {
		add(DefaultDesktopPort)
	}
	add(DefaultDesktopV2Port)
	return out
}

func resolveDarwinLiveEndpointFromPorts(ports []int) (endpoint string, port int, bridgeOK bool, liveVer string) {
	for _, p := range ports {
		ep := fmt.Sprintf("http://127.0.0.1:%d", p)
		running, bridge, ver := ProbeEndpoint(ep)
		if running {
			return ep, p, bridge, ver
		}
	}
	return "", 0, false, ""
}

func appendUniquePort(list []int, v int) []int {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}
