package promptpresets

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/henjicc/henji-ai-ps/installer/internal/jsonstore"
)

const (
	// FileName is the standalone preset store file inside the companion config directory.
	FileName = "prompt-presets.json"
	// DefaultExportFileName is the suggested file name for export dialogs.
	DefaultExportFileName = "痕迹AI-提示词预设.json"

	// FormatID uniquely identifies exported/stored Henji AI prompt preset files.
	FormatID = "henji-ai-ps-prompt-presets"
	// SchemaVersion is the current supported format version.
	SchemaVersion = 1

	// MaxImportFileBytes caps imported file size (2 MiB).
	MaxImportFileBytes = 2 * 1024 * 1024
	// MaxPresetCount caps total stored presets to prevent unbounded growth.
	MaxPresetCount = 1000
	// MaxNameRunes caps the length of a single preset name in runes.
	MaxNameRunes = 120
	// MaxContentRunes caps the length of a single preset content in runes.
	MaxContentRunes = 20000
	// AutoNameMaxRunes is the rune count used when deriving a default name from content.
	AutoNameMaxRunes = 12
)

var (
	ErrEmptyContent       = errors.New("prompt preset content is empty")
	ErrContentTooLong     = errors.New("prompt preset content exceeds max length")
	ErrNameTooLong        = errors.New("prompt preset name exceeds max length")
	ErrNotFound           = errors.New("prompt preset not found")
	ErrFileTooLarge       = errors.New("import file exceeds size limit")
	ErrInvalidFormat      = errors.New("invalid prompt preset file format")
	ErrUnsupportedVersion = errors.New("unsupported prompt preset file version")
	ErrTooManyPresets     = errors.New("prompt preset count exceeds limit")
	ErrNothingToExport    = errors.New("no prompt presets to export")
	ErrCorrupted          = jsonstore.ErrCorrupted
)

// Preset is one user-saved prompt preset persisted on disk.
type Preset struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Content   string `json:"content"`
	Pinned    bool   `json:"pinned"`
	CreatedAt int64  `json:"createdAt"`
	UpdatedAt int64  `json:"updatedAt"`
}

// ExportItem is the portable wire representation of one preset (no machine/local metadata).
type ExportItem struct {
	Name    string `json:"name"`
	Content string `json:"content"`
	Pinned  bool   `json:"pinned"`
}

// ExportFile is the portable JSON document produced by Export and consumed by Import.
type ExportFile struct {
	Format  string       `json:"format"`
	Version int          `json:"version"`
	Presets []ExportItem `json:"presets"`
}

type storeFile struct {
	Format  string   `json:"format"`
	Version int      `json:"version"`
	Presets []Preset `json:"presets"`
}

// LoadResult holds loaded presets and an optional backup path if a corrupted store file was moved aside.
type LoadResult struct {
	Presets    []Preset
	BackupPath string
}

// ImportResult summarizes a merge import.
type ImportResult struct {
	Presets    []Preset
	Added      int
	Skipped    int
	BackupPath string
}

// Store manages persistence, CRUD, and portable import/export for prompt presets.
type Store struct {
	path  string
	nowMs func() int64
}

// DefaultPath returns the canonical preset file path under the companion config directory.
func DefaultPath(configDir string) string {
	if strings.TrimSpace(configDir) == "" {
		return ""
	}
	return filepath.Join(configDir, FileName)
}

// NewStore creates a Store backed by path.
func NewStore(path string) *Store {
	return &Store{
		path:  path,
		nowMs: func() int64 { return time.Now().UnixMilli() },
	}
}

// Path returns the backing file path.
func (s *Store) Path() string {
	if s == nil {
		return ""
	}
	return s.path
}

// DeriveName builds a concise default preset name from the leading runes of content.
func DeriveName(content string) string {
	collapsed := collapseSingleLine(content)
	if collapsed == "" {
		return ""
	}
	runes := []rune(collapsed)
	if len(runes) <= AutoNameMaxRunes {
		return collapsed
	}
	return string(runes[:AutoNameMaxRunes])
}

func collapseSingleLine(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	inSpace := false
	for _, r := range strings.TrimSpace(s) {
		if unicode.IsSpace(r) {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		inSpace = false
		b.WriteRune(r)
	}
	return b.String()
}

func validateNameAndContent(name, content string) (string, string, error) {
	if strings.TrimSpace(content) == "" {
		return "", "", ErrEmptyContent
	}
	if utf8.RuneCountInString(content) > MaxContentRunes {
		return "", "", ErrContentTooLong
	}
	trimmedName := strings.TrimSpace(name)
	if trimmedName == "" {
		trimmedName = DeriveName(content)
	}
	if utf8.RuneCountInString(trimmedName) > MaxNameRunes {
		return "", "", ErrNameTooLong
	}
	return trimmedName, content, nil
}

// SortPresets sorts presets in-place: pinned first, then most recently created/updated first.
func SortPresets(items []Preset) {
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].Pinned != items[j].Pinned {
			return items[i].Pinned
		}
		if items[i].UpdatedAt != items[j].UpdatedAt {
			return items[i].UpdatedAt > items[j].UpdatedAt
		}
		if items[i].CreatedAt != items[j].CreatedAt {
			return items[i].CreatedAt > items[j].CreatedAt
		}
		return items[i].ID < items[j].ID
	})
}

func clonePresets(items []Preset) []Preset {
	out := make([]Preset, len(items))
	copy(out, items)
	SortPresets(out)
	return out
}

func newPresetID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err == nil {
		return "pr_" + hex.EncodeToString(b[:])
	}
	return fmt.Sprintf("pr_%d", time.Now().UnixNano())
}

func (s *Store) now() int64 {
	if s != nil && s.nowMs != nil {
		return s.nowMs()
	}
	return time.Now().UnixMilli()
}

func nextMonotonicTimestamp(nowMs int64, items []Preset) int64 {
	maxTS := int64(0)
	for _, it := range items {
		if it.UpdatedAt > maxTS {
			maxTS = it.UpdatedAt
		}
		if it.CreatedAt > maxTS {
			maxTS = it.CreatedAt
		}
	}
	if nowMs <= maxTS {
		return maxTS + 1
	}
	return nowMs
}

// Load reads presets from disk under the store lock.
// If the file is missing, an empty list is returned without writing to disk.
// If the file is corrupted, it is backed up aside before returning an empty list so
// subsequent saves never silently overwrite the corrupted bytes.
func (s *Store) Load() (LoadResult, error) {
	if s == nil || strings.TrimSpace(s.path) == "" {
		return LoadResult{}, errors.New("prompt preset store path is empty")
	}
	var res LoadResult
	err := jsonstore.WithLock(s.path, jsonstore.DefaultLockTimeout, func() error {
		items, backupPath, rerr := s.readOrBackupLocked()
		if rerr != nil {
			return rerr
		}
		res.Presets = clonePresets(items)
		res.BackupPath = backupPath
		return nil
	})
	return res, err
}

// Create adds a new preset and persists the store atomically.
func (s *Store) Create(name, content string, pinned bool) (Preset, []Preset, string, error) {
	normName, normContent, err := validateNameAndContent(name, content)
	if err != nil {
		return Preset{}, nil, "", err
	}
	var created Preset
	var all []Preset
	var backupPath string
	err = s.mutateLocked(func(items []Preset) ([]Preset, bool, error) {
		if len(items) >= MaxPresetCount {
			return nil, false, ErrTooManyPresets
		}
		ts := nextMonotonicTimestamp(s.now(), items)
		created = Preset{
			ID:        newPresetID(),
			Name:      normName,
			Content:   normContent,
			Pinned:    pinned,
			CreatedAt: ts,
			UpdatedAt: ts,
		}
		next := append(items, created)
		return next, true, nil
	}, &all, &backupPath)
	return created, all, backupPath, err
}

// Update modifies an existing preset's name and content and refreshes UpdatedAt.
func (s *Store) Update(id, name, content string) (Preset, []Preset, string, error) {
	normName, normContent, err := validateNameAndContent(name, content)
	if err != nil {
		return Preset{}, nil, "", err
	}
	var updated Preset
	var all []Preset
	var backupPath string
	err = s.mutateLocked(func(items []Preset) ([]Preset, bool, error) {
		idx := -1
		for i := range items {
			if items[i].ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return nil, false, ErrNotFound
		}
		ts := nextMonotonicTimestamp(s.now(), items)
		items[idx].Name = normName
		items[idx].Content = normContent
		items[idx].UpdatedAt = ts
		updated = items[idx]
		return items, true, nil
	}, &all, &backupPath)
	return updated, all, backupPath, err
}

// TogglePin flips the pinned state of a preset without altering its UpdatedAt ordering key.
func (s *Store) TogglePin(id string) (Preset, []Preset, string, error) {
	var updated Preset
	var all []Preset
	var backupPath string
	err := s.mutateLocked(func(items []Preset) ([]Preset, bool, error) {
		idx := -1
		for i := range items {
			if items[i].ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return nil, false, ErrNotFound
		}
		items[idx].Pinned = !items[idx].Pinned
		updated = items[idx]
		return items, true, nil
	}, &all, &backupPath)
	return updated, all, backupPath, err
}

// Delete removes a preset by ID.
func (s *Store) Delete(id string) ([]Preset, string, error) {
	var all []Preset
	var backupPath string
	err := s.mutateLocked(func(items []Preset) ([]Preset, bool, error) {
		idx := -1
		for i := range items {
			if items[i].ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return nil, false, ErrNotFound
		}
		next := append(items[:idx], items[idx+1:]...)
		return next, true, nil
	}, &all, &backupPath)
	return all, backupPath, err
}

// MarshalExport serializes presets into the portable export JSON format (no machine metadata).
func MarshalExport(items []Preset) ([]byte, error) {
	if len(items) == 0 {
		return nil, ErrNothingToExport
	}
	sorted := clonePresets(items)
	doc := ExportFile{
		Format:  FormatID,
		Version: SchemaVersion,
		Presets: make([]ExportItem, len(sorted)),
	}
	for i, it := range sorted {
		doc.Presets[i] = ExportItem{
			Name:    it.Name,
			Content: it.Content,
			Pinned:  it.Pinned,
		}
	}
	return json.MarshalIndent(doc, "", "  ")
}

// ExportBytes loads all presets and returns portable JSON bytes and item count.
func (s *Store) ExportBytes() ([]byte, int, error) {
	res, err := s.Load()
	if err != nil {
		return nil, 0, err
	}
	if len(res.Presets) == 0 {
		return nil, 0, ErrNothingToExport
	}
	raw, err := MarshalExport(res.Presets)
	if err != nil {
		return nil, 0, err
	}
	return raw, len(res.Presets), nil
}

// ExportToFile writes all current presets to dstPath atomically in portable export format.
func (s *Store) ExportToFile(dstPath string) (int, error) {
	if strings.TrimSpace(dstPath) == "" {
		return 0, errors.New("export path is empty")
	}
	res, err := s.Load()
	if err != nil {
		return 0, err
	}
	if len(res.Presets) == 0 {
		return 0, ErrNothingToExport
	}
	sorted := clonePresets(res.Presets)
	doc := ExportFile{
		Format:  FormatID,
		Version: SchemaVersion,
		Presets: make([]ExportItem, len(sorted)),
	}
	for i, it := range sorted {
		doc.Presets[i] = ExportItem{
			Name:    it.Name,
			Content: it.Content,
			Pinned:  it.Pinned,
		}
	}
	if err := jsonstore.WriteJSONAtomic(dstPath, doc); err != nil {
		return 0, err
	}
	return len(sorted), nil
}

// ParseImportBytes strictly validates raw JSON bytes before any store mutation occurs.
func ParseImportBytes(raw []byte) ([]ExportItem, error) {
	if len(raw) > MaxImportFileBytes {
		return nil, ErrFileTooLarge
	}
	cleaned := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
	if len(cleaned) == 0 || cleaned[0] != '{' {
		return nil, ErrInvalidFormat
	}

	var envelope struct {
		Format  *string         `json:"format"`
		Version *int            `json:"version"`
		Presets json.RawMessage `json:"presets"`
	}
	if err := json.Unmarshal(cleaned, &envelope); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidFormat, err)
	}
	if envelope.Format == nil || *envelope.Format != FormatID {
		return nil, ErrInvalidFormat
	}
	if envelope.Version == nil || *envelope.Version < 1 {
		return nil, ErrInvalidFormat
	}
	if *envelope.Version > SchemaVersion {
		return nil, ErrUnsupportedVersion
	}
	presetsRaw := bytes.TrimSpace(envelope.Presets)
	if len(presetsRaw) == 0 || presetsRaw[0] != '[' {
		return nil, ErrInvalidFormat
	}

	var rawItems []json.RawMessage
	if err := json.Unmarshal(presetsRaw, &rawItems); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidFormat, err)
	}
	if len(rawItems) > MaxPresetCount {
		return nil, ErrTooManyPresets
	}

	parsed := make([]ExportItem, 0, len(rawItems))
	for _, entry := range rawItems {
		trimmedEntry := bytes.TrimSpace(entry)
		if len(trimmedEntry) == 0 || trimmedEntry[0] != '{' {
			return nil, ErrInvalidFormat
		}
		var item struct {
			Name    *string `json:"name"`
			Content *string `json:"content"`
			Pinned  *bool   `json:"pinned"`
		}
		if err := json.Unmarshal(trimmedEntry, &item); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalidFormat, err)
		}
		if item.Content == nil {
			return nil, ErrInvalidFormat
		}
		rawName := ""
		if item.Name != nil {
			rawName = *item.Name
		}
		normName, normContent, err := validateNameAndContent(rawName, *item.Content)
		if err != nil {
			if errors.Is(err, ErrEmptyContent) {
				return nil, ErrInvalidFormat
			}
			return nil, err
		}
		pinned := false
		if item.Pinned != nil {
			pinned = *item.Pinned
		}
		parsed = append(parsed, ExportItem{
			Name:    normName,
			Content: normContent,
			Pinned:  pinned,
		})
	}
	return parsed, nil
}

// ImportBytes merges validated import entries into the store without overwriting existing presets.
// Entries matching an existing (name, content) pair are skipped; same name with different content
// is kept as a new preset. If validation fails, the store is untouched.
func (s *Store) ImportBytes(raw []byte) (ImportResult, error) {
	incoming, err := ParseImportBytes(raw)
	if err != nil {
		return ImportResult{}, err
	}
	type dedupeKey struct {
		name    string
		content string
	}

	var res ImportResult
	err = s.mutateLocked(func(items []Preset) ([]Preset, bool, error) {
		seen := make(map[dedupeKey]bool, len(items)+len(incoming))
		for _, it := range items {
			seen[dedupeKey{name: it.Name, content: it.Content}] = true
		}

		added := 0
		skipped := 0
		toAdd := make([]ExportItem, 0, len(incoming))
		for _, inc := range incoming {
			k := dedupeKey{name: inc.Name, content: inc.Content}
			if seen[k] {
				skipped++
				continue
			}
			seen[k] = true
			toAdd = append(toAdd, inc)
			added++
		}

		if len(items)+len(toAdd) > MaxPresetCount {
			return nil, false, ErrTooManyPresets
		}

		res.Added = added
		res.Skipped = skipped
		if len(toAdd) == 0 {
			return items, false, nil
		}

		// Preserve imported relative order at the top of newly added entries.
		baseTS := nextMonotonicTimestamp(s.now(), items)
		next := make([]Preset, len(items), len(items)+len(toAdd))
		copy(next, items)
		for i, inc := range toAdd {
			ts := baseTS + int64(len(toAdd)-1-i)
			next = append(next, Preset{
				ID:        newPresetID(),
				Name:      inc.Name,
				Content:   inc.Content,
				Pinned:    inc.Pinned,
				CreatedAt: ts,
				UpdatedAt: ts,
			})
		}
		return next, true, nil
	}, &res.Presets, &res.BackupPath)
	if err != nil {
		return ImportResult{}, err
	}
	return res, nil
}

// ImportFromFile reads srcPath with a strict size limit and merges it into the store.
func (s *Store) ImportFromFile(srcPath string) (ImportResult, error) {
	if strings.TrimSpace(srcPath) == "" {
		return ImportResult{}, ErrInvalidFormat
	}
	f, err := os.Open(srcPath)
	if err != nil {
		return ImportResult{}, err
	}
	defer f.Close()

	if info, statErr := f.Stat(); statErr == nil && info.Size() > MaxImportFileBytes {
		return ImportResult{}, ErrFileTooLarge
	}
	limited := io.LimitReader(f, MaxImportFileBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return ImportResult{}, err
	}
	if len(raw) > MaxImportFileBytes {
		return ImportResult{}, ErrFileTooLarge
	}
	return s.ImportBytes(raw)
}

func (s *Store) mutateLocked(
	fn func(items []Preset) ([]Preset, bool, error),
	outAll *[]Preset,
	outBackup *string,
) error {
	if s == nil || strings.TrimSpace(s.path) == "" {
		return errors.New("prompt preset store path is empty")
	}
	return jsonstore.WithLock(s.path, jsonstore.DefaultLockTimeout, func() error {
		items, backupPath, rerr := s.readOrBackupLocked()
		if rerr != nil {
			return rerr
		}
		next, changed, merr := fn(items)
		if merr != nil {
			return merr
		}
		SortPresets(next)
		if changed {
			doc := storeFile{
				Format:  FormatID,
				Version: SchemaVersion,
				Presets: next,
			}
			if werr := jsonstore.WriteJSONAtomic(s.path, doc); werr != nil {
				return werr
			}
		}
		if outAll != nil {
			*outAll = clonePresets(next)
		}
		if outBackup != nil {
			*outBackup = backupPath
		}
		return nil
	})
}

func (s *Store) readOrBackupLocked() ([]Preset, string, error) {
	items, corrupted, err := readStoreFile(s.path)
	if err == nil {
		return items, "", nil
	}
	if !corrupted {
		return nil, "", err
	}
	// Never silently overwrite a corrupted preset file: move it aside as a timestamped backup first.
	backupPath, berr := backupCorruptedFile(s.path)
	if berr != nil {
		return nil, "", fmt.Errorf("backup corrupted preset file: %w", berr)
	}
	return []Preset{}, backupPath, nil
}

func readStoreFile(path string) ([]Preset, bool, error) {
	var raw []byte
	var err error
	for attempt := 0; attempt < 5; attempt++ {
		raw, err = os.ReadFile(path)
		if err == nil || os.IsNotExist(err) {
			break
		}
		if runtime.GOOS != "windows" {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 5 * time.Millisecond)
	}
	if err != nil {
		if os.IsNotExist(err) {
			return []Preset{}, false, nil
		}
		return nil, false, err
	}
	cleaned := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
	if len(cleaned) == 0 || cleaned[0] != '{' {
		return nil, true, fmt.Errorf("parse %s: %w", path, ErrCorrupted)
	}

	var doc struct {
		Format  *string         `json:"format"`
		Version *int            `json:"version"`
		Presets json.RawMessage `json:"presets"`
	}
	if err := json.Unmarshal(cleaned, &doc); err != nil {
		return nil, true, fmt.Errorf("parse %s: %w: %v", path, ErrCorrupted, err)
	}
	if doc.Format == nil || *doc.Format != FormatID || doc.Version == nil || *doc.Version < 1 || *doc.Version > SchemaVersion {
		return nil, true, fmt.Errorf("parse %s: %w", path, ErrCorrupted)
	}
	presetsRaw := bytes.TrimSpace(doc.Presets)
	if len(presetsRaw) == 0 || presetsRaw[0] != '[' {
		return nil, true, fmt.Errorf("parse %s: %w", path, ErrCorrupted)
	}
	var items []Preset
	if err := json.Unmarshal(presetsRaw, &items); err != nil {
		return nil, true, fmt.Errorf("parse %s: %w: %v", path, ErrCorrupted, err)
	}

	seenID := make(map[string]bool, len(items))
	out := make([]Preset, 0, len(items))
	for _, it := range items {
		if strings.TrimSpace(it.Content) == "" {
			continue
		}
		if strings.TrimSpace(it.ID) == "" || seenID[it.ID] {
			it.ID = newPresetID()
		}
		seenID[it.ID] = true
		if strings.TrimSpace(it.Name) == "" {
			it.Name = DeriveName(it.Content)
		}
		out = append(out, it)
	}
	SortPresets(out)
	return out, false, nil
}

func backupCorruptedFile(path string) (string, error) {
	ts := time.Now().UTC().Format("20060102-150405.000000000")
	base := path + ".corrupt-" + ts
	for seq := 0; seq < 100; seq++ {
		candidate := base
		if seq > 0 {
			candidate = fmt.Sprintf("%s-%d", base, seq)
		}
		if _, err := os.Stat(candidate); err == nil {
			continue
		}
		var renameErr error
		for attempt := 0; attempt < 6; attempt++ {
			renameErr = os.Rename(path, candidate)
			if renameErr == nil {
				return candidate, nil
			}
			if runtime.GOOS != "windows" {
				break
			}
			time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
		}
		return "", renameErr
	}
	return "", fmt.Errorf("failed to allocate backup path for %s", path)
}
