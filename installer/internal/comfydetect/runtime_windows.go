//go:build windows

package comfydetect

import (
	"encoding/binary"
	"fmt"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	ntdllDLL                    = windows.NewLazySystemDLL("ntdll.dll")
	procNtQueryInformationProc  = ntdllDLL.NewProc("NtQueryInformationProcess")
	iphlpapiDLL                 = windows.NewLazySystemDLL("iphlpapi.dll")
	procGetExtendedTcpTable     = iphlpapiDLL.NewProc("GetExtendedTcpTable")
	kernel32DLL                 = windows.NewLazySystemDLL("kernel32.dll")
	procReadProcessMemory       = kernel32DLL.NewProc("ReadProcessMemory")
)

const (
	processBasicInformationClass = 0
	tcpTableOwnerPIDListener     = 3
	afInet                       = 2
	afInet6                      = 23
)

type processBasicInformation struct {
	ExitStatus                   uintptr
	PebBaseAddress               uintptr
	AffinityMask                 uintptr
	BasePriority                 uintptr
	UniqueProcessId              uintptr
	InheritedFromUniqueProcessId uintptr
}

type unicodeString struct {
	Length        uint16
	MaximumLength uint16
	_             uint32
	Buffer        uintptr
}

// DiscoverRunning inspects currently running Python / ComfyUI processes on Windows,
// extracts their ComfyUI root directory and ground-truth TCP listening port without
// shelling out to slow PowerShell/WMIC subprocesses.
func DiscoverRunning() []RunningComfy {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snap)

	pidPorts := collectListeningPortsByPID()

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return nil
	}

	var out []RunningComfy
	seenRoot := make(map[string]bool)

	for {
		exeName := strings.ToLower(windows.UTF16ToString(entry.ExeFile[:]))
		if exeName == "python.exe" || exeName == "pythonw.exe" || exeName == "comfyui.exe" {
			cmdLine, cwd := readProcessCmdAndCWD(entry.ProcessID)
			if cmdLine != "" && looksLikeComfyProcess(exeName, cmdLine) {
				root := inferComfyRootFromProcess(cmdLine, cwd)
				if root != "" {
					ports := candidatePortsForPID(pidPorts[entry.ProcessID], cmdLine, exeName)
					ep, port, bridgeOK, ver := resolveLiveEndpointFromPorts(ports)
					if ep == "" && len(ports) > 0 {
						port = ports[0]
						ep = fmt.Sprintf("http://127.0.0.1:%d", port)
					}
					key := strings.ToLower(filepath.Clean(root)) + "|" + ep
					if !seenRoot[key] {
						seenRoot[key] = true
						out = append(out, RunningComfy{
							PID:             entry.ProcessID,
							RootDir:         root,
							Endpoint:        ep,
							Port:            port,
							CommandLine:     cmdLine,
							BridgeAvailable: bridgeOK,
							LiveVersion:     ver,
						})
					}
				}
			}
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return out
}

func looksLikeComfyProcess(exeName, cmdLine string) bool {
	low := strings.ToLower(cmdLine)
	if exeName == "comfyui.exe" {
		return true
	}
	if !strings.Contains(low, "main.py") {
		return false
	}
	// Exclude unrelated helper shells or editors whose command lines merely mention main.py.
	return true
}

func inferComfyRootFromProcess(cmdLine, cwd string) string {
	tokens := splitCommandTokens(cmdLine)
	// ComfyUI Desktop runs bundled resources/ComfyUI/main.py with --user-directory "<basePath>/user".
	// Prefer the persistent user basePath over the auto-updated resources/ComfyUI directory.
	for i := 0; i < len(tokens); i++ {
		tok := strings.Trim(tokens[i], `"'`)
		lowTok := strings.ToLower(tok)
		if (lowTok == "--user-directory" || lowTok == "--output-directory" || lowTok == "--input-directory") && i+1 < len(tokens) {
			val := strings.Trim(tokens[i+1], `"'`)
			parent := filepath.Dir(filepath.Clean(val))
			if root, ok := ResolveComfyRoot(parent); ok {
				return root
			}
		}
		if strings.HasPrefix(lowTok, "--user-directory=") {
			val := strings.Trim(tok[len("--user-directory="):], `"'`)
			parent := filepath.Dir(filepath.Clean(val))
			if root, ok := ResolveComfyRoot(parent); ok {
				return root
			}
		}
	}

	for _, tok := range tokens {
		clean := strings.Trim(tok, `"'`)
		low := strings.ToLower(filepath.ToSlash(clean))
		if low == "main.py" || strings.HasSuffix(low, "/main.py") {
			candidate := clean
			if !filepath.IsAbs(candidate) && cwd != "" {
				candidate = filepath.Join(cwd, candidate)
			}
			dir := filepath.Dir(candidate)
			if root, ok := ResolveComfyRoot(dir); ok {
				return root
			}
		}
	}
	if cwd != "" {
		if root, ok := ResolveComfyRoot(cwd); ok {
			return root
		}
	}
	return ""
}

func candidatePortsForPID(socketPorts []int, cmdLine, exeName string) []int {
	var out []int
	seen := make(map[int]bool)
	add := func(p int) {
		if p <= 0 || p > 65535 || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}
	// Priority 1: Explicit --port in command line
	_, argPort := ParseEndpointFromCommand(cmdLine)
	add(argPort)
	// Priority 2: Ground-truth listening TCP sockets owned by this PID
	for _, p := range socketPorts {
		add(p)
	}
	// Priority 3: Standard defaults
	if exeName == "comfyui.exe" {
		add(8000)
	}
	add(8188)
	return out
}

func resolveLiveEndpointFromPorts(ports []int) (endpoint string, port int, bridgeOK bool, liveVer string) {
	for _, p := range ports {
		ep := fmt.Sprintf("http://127.0.0.1:%d", p)
		running, bridge, ver := ProbeEndpoint(ep)
		if running {
			return ep, p, bridge, ver
		}
	}
	return "", 0, false, ""
}

func readProcessCmdAndCWD(pid uint32) (cmdLine, cwd string) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		return "", ""
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_VM_READ, false, pid)
	if err != nil {
		return "", ""
	}
	defer windows.CloseHandle(h)

	var pbi processBasicInformation
	var retLen uint32
	status, _, _ := procNtQueryInformationProc.Call(
		uintptr(h),
		processBasicInformationClass,
		uintptr(unsafe.Pointer(&pbi)),
		uintptr(unsafe.Sizeof(pbi)),
		uintptr(unsafe.Pointer(&retLen)),
	)
	if status != 0 || pbi.PebBaseAddress == 0 {
		return "", ""
	}

	// 64-bit PEB.ProcessParameters is at offset 0x20 on both amd64 and arm64 Windows.
	var procParamsPtr uintptr
	if !readMem(h, pbi.PebBaseAddress+0x20, unsafe.Pointer(&procParamsPtr), unsafe.Sizeof(procParamsPtr)) || procParamsPtr == 0 {
		return "", ""
	}

	// 64-bit RTL_USER_PROCESS_PARAMETERS: CurrentDirectory.DosPath at 0x38, CommandLine at 0x70.
	cwd = readRemoteUnicodeString(h, procParamsPtr+0x38)
	cmdLine = readRemoteUnicodeString(h, procParamsPtr+0x70)
	return strings.TrimSpace(cmdLine), strings.TrimSpace(cwd)
}

func readRemoteUnicodeString(h windows.Handle, remoteAddr uintptr) string {
	var us unicodeString
	if !readMem(h, remoteAddr, unsafe.Pointer(&us), unsafe.Sizeof(us)) {
		return ""
	}
	if us.Length == 0 || us.Buffer == 0 || us.Length > 32768 {
		return ""
	}
	buf := make([]uint16, us.Length/2)
	if !readMem(h, us.Buffer, unsafe.Pointer(&buf[0]), uintptr(len(buf)*2)) {
		return ""
	}
	return windows.UTF16ToString(buf)
}

func readMem(h windows.Handle, addr uintptr, dst unsafe.Pointer, size uintptr) bool {
	var read uintptr
	r1, _, _ := procReadProcessMemory.Call(uintptr(h), addr, uintptr(dst), size, uintptr(unsafe.Pointer(&read)))
	return r1 != 0 && read == size
}

func collectListeningPortsByPID() map[uint32][]int {
	res := make(map[uint32][]int)
	appendTCPTable(res, afInet)
	appendTCPTable(res, afInet6)
	return res
}

func appendTCPTable(out map[uint32][]int, family uint32) {
	var size uint32
	_, _, _ = procGetExtendedTcpTable.Call(0, uintptr(unsafe.Pointer(&size)), 0, uintptr(family), tcpTableOwnerPIDListener, 0)
	if size == 0 || size > 16*1024*1024 {
		return
	}
	buf := make([]byte, size)
	r1, _, _ := procGetExtendedTcpTable.Call(
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&size)),
		0,
		uintptr(family),
		tcpTableOwnerPIDListener,
		0,
	)
	if r1 != 0 || len(buf) < 4 {
		return
	}
	count := int(binary.LittleEndian.Uint32(buf[0:4]))
	offset := 4
	if family == afInet {
		const rowSize = 24
		for i := 0; i < count && offset+rowSize <= len(buf); i++ {
			rawPort := binary.LittleEndian.Uint32(buf[offset+8 : offset+12])
			pid := binary.LittleEndian.Uint32(buf[offset+20 : offset+24])
			port := int(((rawPort & 0xFF) << 8) | ((rawPort >> 8) & 0xFF))
			if port > 0 && pid > 0 {
				out[pid] = appendUniqueInt(out[pid], port)
			}
			offset += rowSize
		}
		return
	}
	// MIB_TCP6ROW_OWNER_PID = 56 bytes: LocalPort at offset 20, OwningPid at offset 52.
	const row6Size = 56
	for i := 0; i < count && offset+row6Size <= len(buf); i++ {
		rawPort := binary.LittleEndian.Uint32(buf[offset+20 : offset+24])
		pid := binary.LittleEndian.Uint32(buf[offset+52 : offset+56])
		port := int(((rawPort & 0xFF) << 8) | ((rawPort >> 8) & 0xFF))
		if port > 0 && pid > 0 {
			out[pid] = appendUniqueInt(out[pid], port)
		}
		offset += row6Size
	}
}

func appendUniqueInt(list []int, v int) []int {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}
