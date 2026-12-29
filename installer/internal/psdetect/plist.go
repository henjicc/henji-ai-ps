package psdetect

import (
	"bytes"
	"encoding/xml"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// macAppPlist holds the top-level Info.plist fields needed to identify a macOS .app bundle.
type macAppPlist struct {
	BundleIdentifier   string
	BundleExecutable   string
	BundleDisplayName  string
	BundleName         string
	ShortVersionString string
	BundleVersion      string
}

func readMacAppPlist(appBundle string) (macAppPlist, error) {
	plistPath := filepath.Join(appBundle, "Contents", "Info.plist")
	raw, err := readPlistXMLBytes(plistPath)
	if err != nil {
		return macAppPlist{}, err
	}
	return parsePlistTopLevelStrings(raw)
}

// parsePlistTopLevelStrings extracts top-level <key>/<string> pairs from an XML plist <dict>.
func parsePlistTopLevelStrings(raw []byte) (macAppPlist, error) {
	dec := xml.NewDecoder(bytes.NewReader(raw))
	var info macAppPlist
	dictDepth := 0
	var currentKey string

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return info, err
		}
		switch el := tok.(type) {
		case xml.StartElement:
			switch el.Name.Local {
			case "dict":
				dictDepth++
			case "key":
				if dictDepth == 1 {
					var k string
					if err := dec.DecodeElement(&k, &el); err == nil {
						currentKey = strings.TrimSpace(k)
					}
				}
			case "string":
				if dictDepth == 1 && currentKey != "" {
					var v string
					if err := dec.DecodeElement(&v, &el); err == nil {
						v = strings.TrimSpace(v)
						switch currentKey {
						case "CFBundleIdentifier":
							info.BundleIdentifier = v
						case "CFBundleExecutable":
							info.BundleExecutable = v
						case "CFBundleDisplayName":
							info.BundleDisplayName = v
						case "CFBundleName":
							info.BundleName = v
						case "CFBundleShortVersionString":
							info.ShortVersionString = v
						case "CFBundleVersion":
							info.BundleVersion = v
						}
					}
					currentKey = ""
				}
			default:
				if dictDepth == 1 && currentKey != "" {
					// Skip non-string value for top-level key so nested keys cannot bleed through.
					_ = dec.Skip()
					currentKey = ""
				}
			}
		case xml.EndElement:
			if el.Name.Local == "dict" && dictDepth > 0 {
				dictDepth--
			}
		}
	}
	return info, nil
}

func parseVersionString(raw string) (major, minor int, full string, ok bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, 0, "", false
	}
	// Strip trailing build annotations like "27.0.0 (20260101)" or "26.5 beta".
	if idx := strings.IndexAny(s, " ("); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	parts := strings.Split(s, ".")
	if len(parts) == 0 {
		return 0, 0, "", false
	}
	maj, err := strconv.Atoi(parts[0])
	if err != nil || maj <= 0 {
		return 0, 0, "", false
	}
	min := 0
	if len(parts) >= 2 {
		if m, err := strconv.Atoi(parts[1]); err == nil && m >= 0 {
			min = m
		}
	}
	return maj, min, s, true
}

func parsePluginVersionString(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	s = strings.TrimPrefix(strings.TrimPrefix(s, "v"), "V")
	if idx := strings.IndexAny(s, " ("); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	base := s
	if idx := strings.IndexAny(base, "-+"); idx > 0 {
		base = base[:idx]
	}
	parts := strings.Split(base, ".")
	if len(parts) == 0 {
		return "", false
	}
	anyPositive := false
	for _, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return "", false
		}
		if n > 0 {
			anyPositive = true
		}
	}
	if !anyPositive {
		return "", false
	}
	return s, true
}

// findEnclosingAppBundle returns the `.app` directory enclosing p, or "" if p is not in a `.app`.
func findEnclosingAppBundle(p string) string {
	cur := filepath.Clean(strings.TrimSpace(p))
	for cur != "" {
		if strings.HasSuffix(strings.ToLower(cur), ".app") {
			if st, err := os.Stat(cur); err == nil && st.IsDir() {
				return cur
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ""
}

func isMacPhotoshopAppBundle(appPath string) bool {
	if !strings.HasSuffix(strings.ToLower(strings.TrimSpace(appPath)), ".app") {
		return false
	}
	st, err := os.Stat(appPath)
	if err != nil || !st.IsDir() {
		return false
	}
	base := strings.ToLower(filepath.Base(appPath))
	for _, skip := range []string{"uninstall", "installer", "updater", "helper", "crash", "sniffer"} {
		if strings.Contains(base, skip) {
			return false
		}
	}
	if info, err := readMacAppPlist(appPath); err == nil {
		idLow := strings.ToLower(info.BundleIdentifier)
		if idLow == "com.adobe.photoshop" || strings.HasPrefix(idLow, "com.adobe.photoshop") {
			return true
		}
		nameLow := strings.ToLower(info.BundleName + " " + info.BundleDisplayName + " " + info.BundleExecutable)
		if strings.Contains(nameLow, "photoshop") && !strings.Contains(nameLow, "uninstall") {
			return true
		}
	}
	return strings.Contains(base, "photoshop")
}

// resolveMacAppExecutable resolves a Photoshop `.app` bundle directory into its main binary path.
func resolveMacAppExecutable(appPath string) (string, bool) {
	if !isMacPhotoshopAppBundle(appPath) {
		return "", false
	}
	macOSDir := filepath.Join(appPath, "Contents", "MacOS")
	if info, err := readMacAppPlist(appPath); err == nil && info.BundleExecutable != "" {
		cand := filepath.Join(macOSDir, info.BundleExecutable)
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand, true
		}
	}
	entries, err := os.ReadDir(macOSDir)
	if err != nil {
		return "", false
	}
	var fallback string
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		low := strings.ToLower(ent.Name())
		full := filepath.Join(macOSDir, ent.Name())
		if strings.Contains(low, "photoshop") && !strings.Contains(low, "helper") && !strings.Contains(low, "uninstall") {
			return full, true
		}
		if fallback == "" {
			fallback = full
		}
	}
	if fallback != "" {
		return fallback, true
	}
	return "", false
}

func isMacApplicationsRoot(dir string) bool {
	clean := strings.TrimRight(filepath.ToSlash(filepath.Clean(dir)), "/")
	if strings.EqualFold(clean, "/Applications") {
		return true
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		userApps := strings.TrimRight(filepath.ToSlash(filepath.Join(home, "Applications")), "/")
		if strings.EqualFold(clean, userApps) {
			return true
		}
	}
	return false
}
