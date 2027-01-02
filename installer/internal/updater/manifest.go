package updater

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const (
	FormatVersion   = 1
	KeyID           = "henjicc-henji-ai-ps-updater-v1"
	PublicKeyBase64 = "ykPnFEL2qvjeqHvFKhII6HRgRvvftvhm+mcjtt0DU6o="

	SiteBaseURL       = "https://henjicc.com/t/henji-ai-ps"
	MaxManifestBytes  = 512 * 1024
	MaxAssetSizeBytes = 512 * 1024 * 1024
)

var (
	DefaultPluginManifestURLs = []string{
		SiteBaseURL + "/update.json",
		"https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/update-manifest/update.json",
		"https://github.com/henjicc/henji-ai-ps/releases/download/update-manifest/update.json",
	}
	DefaultNodeManifestURLs = []string{
		SiteBaseURL + "/comfyui-update.json",
		"https://cnb.cool/henjicc/ComfyUI-Henjicc/-/releases/download/update-manifest/comfyui-update.json",
		"https://github.com/henjicc/ComfyUI-Henjicc/releases/download/update-manifest/comfyui-update.json",
	}
)

var (
	semverRe       = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$`)
	safeFilenameRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	sha256HexRe    = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
)

type SignedEnvelope struct {
	FormatVersion int    `json:"formatVersion"`
	KeyID         string `json:"keyId"`
	Payload       string `json:"payload"`
	Signature     string `json:"signature"`
}

type ManifestPayload struct {
	FormatVersion int              `json:"formatVersion"`
	Component     string           `json:"component,omitempty"`
	GeneratedAt   string           `json:"generatedAt"`
	Channels      ManifestChannels `json:"channels"`
}

type ManifestChannels struct {
	Stable *ReleaseEntry `json:"stable"`
	Beta   *ReleaseEntry `json:"beta"`
}

type ReleaseEntry struct {
	Version    string               `json:"version"`
	Tag        string               `json:"tag"`
	PubDate    string               `json:"pubDate"`
	Prerelease bool                 `json:"prerelease"`
	Notes      string               `json:"notes"`
	ReleaseURL string               `json:"releaseUrl"`
	SiteURL    string               `json:"siteUrl,omitempty"`
	Assets     map[string]AssetSpec `json:"assets"`
}

type AssetSpec struct {
	Filename  string   `json:"filename"`
	SizeBytes int64    `json:"sizeBytes"`
	SHA256    string   `json:"sha256"`
	URLs      []string `json:"urls"`
}

type semver struct {
	major int
	minor int
	patch int
	pre   []string
}

// SemverCore holds the numeric MAJOR.MINOR.PATCH of a SemVer 2.0 version.
type SemverCore struct {
	Major int
	Minor int
	Patch int
}

// ParseSemverCore parses the numeric MAJOR.MINOR.PATCH of a SemVer 2.0 string,
// accepting an optional leading "v" and prerelease/build suffixes.
func ParseSemverCore(raw string) (SemverCore, error) {
	v, err := parseSemver(raw)
	if err != nil {
		return SemverCore{}, err
	}
	return SemverCore{Major: v.major, Minor: v.minor, Patch: v.patch}, nil
}

func parseSemver(raw string) (semver, error) {
	s := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	m := semverRe.FindStringSubmatch(s)
	if m == nil {
		return semver{}, fmt.Errorf("非法 SemVer 版本号：%q", raw)
	}
	maj, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	pat, _ := strconv.Atoi(m[3])
	var pre []string
	if m[4] != "" {
		pre = strings.Split(m[4], ".")
		for _, p := range pre {
			if p == "" {
				return semver{}, fmt.Errorf("非法预发布段：%q", raw)
			}
		}
	}
	return semver{major: maj, minor: min, patch: pat, pre: pre}, nil
}

func IsPrerelease(raw string) bool {
	v, err := parseSemver(raw)
	return err == nil && len(v.pre) > 0
}

// CompareSemver implements SemVer 2.0 precedence (numeric core & prerelease identifiers).
func CompareSemver(left, right string) (int, error) {
	a, err := parseSemver(left)
	if err != nil {
		return 0, err
	}
	b, err := parseSemver(right)
	if err != nil {
		return 0, err
	}
	if a.major != b.major {
		return cmpInt(a.major, b.major), nil
	}
	if a.minor != b.minor {
		return cmpInt(a.minor, b.minor), nil
	}
	if a.patch != b.patch {
		return cmpInt(a.patch, b.patch), nil
	}
	if len(a.pre) == 0 && len(b.pre) == 0 {
		return 0, nil
	}
	if len(a.pre) == 0 {
		return 1, nil
	}
	if len(b.pre) == 0 {
		return -1, nil
	}
	n := len(a.pre)
	if len(b.pre) > n {
		n = len(b.pre)
	}
	for i := 0; i < n; i++ {
		if i >= len(a.pre) {
			return -1, nil
		}
		if i >= len(b.pre) {
			return 1, nil
		}
		x, y := a.pre[i], b.pre[i]
		if x == y {
			continue
		}
		xn, xErr := strconv.Atoi(x)
		yn, yErr := strconv.Atoi(y)
		if xErr == nil && yErr == nil {
			return cmpInt(xn, yn), nil
		}
		if (xErr == nil) != (yErr == nil) {
			if xErr == nil {
				return -1, nil
			}
			return 1, nil
		}
		if x < y {
			return -1, nil
		}
		return 1, nil
	}
	return 0, nil
}

func cmpInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// VerifySignedManifest verifies an Ed25519 signed raw-string envelope before JSON parsing payload.
func VerifySignedManifest(raw []byte, publicKeyB64, expectedKeyID string) (*ManifestPayload, error) {
	if len(raw) == 0 || len(raw) > MaxManifestBytes {
		return nil, fmt.Errorf("更新清单体积异常：%d 字节", len(raw))
	}
	var env SignedEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, fmt.Errorf("更新清单 JSON 解析失败：%w", err)
	}
	if env.FormatVersion != FormatVersion {
		return nil, fmt.Errorf("不支持的更新清单格式版本：%d", env.FormatVersion)
	}
	if env.KeyID != expectedKeyID {
		return nil, fmt.Errorf("不受信任的签名密钥标识：%s", env.KeyID)
	}
	if env.Payload == "" || env.Signature == "" {
		return nil, errors.New("更新清单缺少正文或签名")
	}

	pubBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(publicKeyB64))
	if err != nil || len(pubBytes) != ed25519.PublicKeySize {
		return nil, errors.New("内置 Ed25519 公钥无效")
	}
	sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(env.Signature))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return nil, errors.New("更新清单签名格式无效")
	}
	if !ed25519.Verify(ed25519.PublicKey(pubBytes), []byte(env.Payload), sigBytes) {
		return nil, errors.New("更新清单 Ed25519 签名验证失败")
	}

	var payload ManifestPayload
	if err := json.Unmarshal([]byte(env.Payload), &payload); err != nil {
		return nil, fmt.Errorf("更新清单正文解析失败：%w", err)
	}
	if payload.FormatVersion != FormatVersion {
		return nil, fmt.Errorf("不支持的更新清单正文版本：%d", payload.FormatVersion)
	}
	return &payload, nil
}

// PickCandidateForChannel selects stable or max(stable, beta) for beta channel.
func PickCandidateForChannel(payload *ManifestPayload, channel string) *ReleaseEntry {
	if payload == nil {
		return nil
	}
	if channel != "beta" {
		return payload.Channels.Stable
	}
	s := payload.Channels.Stable
	b := payload.Channels.Beta
	if s == nil {
		return b
	}
	if b == nil {
		return s
	}
	cmp, err := CompareSemver(s.Version, b.Version)
	if err == nil && cmp >= 0 {
		return s
	}
	return b
}

func IsTrustedHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" {
		return false
	}
	exact := map[string]bool{
		"henjihenji.com":                      true,
		"www.henjihenji.com":                  true,
		"henjicc.com":                         true,
		"www.henjicc.com":                     true,
		"cnb.cool":                            true,
		"github.com":                          true,
		"objects.githubusercontent.com":       true,
		"release-assets.githubusercontent.com": true,
		"codeload.github.com":                 true,
	}
	if exact[h] {
		return true
	}
	return strings.HasSuffix(h, ".cnb.cool")
}

func ValidateTrustedHTTPSURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return fmt.Errorf("无效下载地址：%w", err)
	}
	if u.Scheme != "https" {
		return fmt.Errorf("拒绝非 HTTPS 下载地址：%s", rawURL)
	}
	if !IsTrustedHost(u.Hostname()) {
		return fmt.Errorf("下载域名不在受信任白名单：%s", u.Hostname())
	}
	return nil
}

func ValidateSafeFilename(name string, requiredExt string) error {
	if name == "" || strings.Contains(name, "..") || strings.ContainsAny(name, `/\`) {
		return fmt.Errorf("不安全的文件名：%q", name)
	}
	if !safeFilenameRe.MatchString(name) {
		return fmt.Errorf("文件名包含非法字符：%q", name)
	}
	if requiredExt != "" && !strings.HasSuffix(strings.ToLower(name), strings.ToLower(requiredExt)) {
		return fmt.Errorf("文件扩展名不匹配，期望 %s：%q", requiredExt, name)
	}
	return nil
}

func ValidateAssetSpec(spec AssetSpec, requiredExt string) error {
	if err := ValidateSafeFilename(spec.Filename, requiredExt); err != nil {
		return err
	}
	if spec.SizeBytes <= 0 || spec.SizeBytes > MaxAssetSizeBytes {
		return fmt.Errorf("资产体积越界：%d", spec.SizeBytes)
	}
	if !sha256HexRe.MatchString(strings.TrimSpace(spec.SHA256)) {
		return errors.New("资产缺少有效的 SHA-256 校验值")
	}
	if len(spec.URLs) == 0 {
		return errors.New("资产缺少下载地址")
	}
	for _, u := range spec.URLs {
		if err := ValidateTrustedHTTPSURL(u); err != nil {
			return err
		}
	}
	return nil
}
