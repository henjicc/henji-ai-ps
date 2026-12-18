package psdetect

import (
	"bytes"
	"debug/pe"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// VS_FIXEDFILEINFO signature (0xFEEF04BD in little-endian).
var fixedFileInfoSig = []byte{0xBD, 0x04, 0xEF, 0xFE}

// PEVersion holds numeric version info parsed from a Windows PE executable.
type PEVersion struct {
	Major       int
	Minor       int
	Build       int
	Revision    int
	ProductName string
}

func (v PEVersion) String() string {
	if v.Build > 0 || v.Revision > 0 {
		if v.Revision > 0 {
			return fmt.Sprintf("%d.%d.%d.%d", v.Major, v.Minor, v.Build, v.Revision)
		}
		return fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Build)
	}
	return fmt.Sprintf("%d.%d", v.Major, v.Minor)
}

// ReadPEVersion parses VS_FIXEDFILEINFO directly from the PE `.rsrc` section.
// Pure Go implementation works identically on amd64, arm64, and non-Windows test hosts.
func ReadPEVersion(exePath string) (PEVersion, error) {
	f, err := os.Open(exePath)
	if err != nil {
		return PEVersion{}, err
	}
	defer f.Close()

	pf, err := pe.NewFile(f)
	if err != nil {
		return PEVersion{}, fmt.Errorf("not a PE executable: %w", err)
	}
	defer pf.Close()

	rsrc := pf.Section(".rsrc")
	if rsrc == nil {
		return PEVersion{}, errors.New("PE file has no .rsrc section")
	}

	// Read bounded slice of .rsrc (cap at 32 MB to guard against malformed binaries).
	const maxRsrcBytes = 32 * 1024 * 1024
	r := io.LimitReader(rsrc.Open(), maxRsrcBytes)
	data, err := io.ReadAll(r)
	if err != nil {
		return PEVersion{}, err
	}

	idx := bytes.Index(data, fixedFileInfoSig)
	if idx < 0 || idx+52 > len(data) {
		return PEVersion{}, errors.New("VS_FIXEDFILEINFO signature not found in .rsrc")
	}

	chunk := data[idx : idx+52]
	strucVer := binary.LittleEndian.Uint32(chunk[4:8])
	if strucVer != 0x00010000 {
		return PEVersion{}, fmt.Errorf("unexpected VS_FIXEDFILEINFO struc version: 0x%x", strucVer)
	}

	ms := binary.LittleEndian.Uint32(chunk[8:12])
	ls := binary.LittleEndian.Uint32(chunk[12:16])

	ver := PEVersion{
		Major:    int(ms >> 16),
		Minor:    int(ms & 0xFFFF),
		Build:    int(ls >> 16),
		Revision: int(ls & 0xFFFF),
	}

	// Try extracting UTF-16LE ProductName nearby the version block for friendly display.
	windowEnd := min(len(data), idx+4096)
	ver.ProductName = extractUTF16StringField(data[idx:windowEnd], "ProductName")
	return ver, nil
}

func extractUTF16StringField(block []byte, key string) string {
	keyUTF16 := encodeUTF16LE(key)
	pos := bytes.Index(block, keyUTF16)
	if pos < 0 {
		return ""
	}
	// Skip key + null terminator + 4-byte alignment padding.
	cur := pos + len(keyUTF16)
	for cur+2 <= len(block) && block[cur] == 0 && block[cur+1] == 0 {
		cur += 2
	}
	var out []rune
	for cur+2 <= len(block) && len(out) < 120 {
		u := binary.LittleEndian.Uint16(block[cur : cur+2])
		if u == 0 {
			break
		}
		if u >= 0x20 && u < 0xFFFE {
			out = append(out, rune(u))
		}
		cur += 2
	}
	return strings.TrimSpace(string(out))
}

func encodeUTF16LE(s string) []byte {
	buf := make([]byte, 0, len(s)*2)
	for _, r := range s {
		buf = append(buf, byte(r&0xFF), byte((r>>8)&0xFF))
	}
	return buf
}

var folderYearOrVersionRe = regexp.MustCompile(`(?i)Photoshop[^0-9]*((?:20)?\d{2})(?:\.(\d+))?`)

// ParseVersionString parses dotted major.minor version strings as fallback.
func ParseVersionString(raw string) (int, int, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, 0, false
	}
	// Strip build notes like "27.9 (20260803.r.1 65900e1)".
	if idx := strings.IndexAny(raw, " ("); idx > 0 {
		raw = raw[:idx]
	}
	parts := strings.Split(raw, ".")
	if len(parts) == 0 {
		return 0, 0, false
	}
	maj, err := strconv.Atoi(parts[0])
	if err != nil {
		return 0, 0, false
	}
	minor := 0
	if len(parts) > 1 {
		minor, _ = strconv.Atoi(parts[1])
	}
	return maj, minor, true
}
