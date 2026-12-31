package companion

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"fmt"
	"io"
	"strconv"
	"strings"
)

const (
	chunkedSecretHeaderPrefix = "__henji_chunked_v1__:gz:"
	// Windows CredWriteW enforces CRED_MAX_CREDENTIAL_BLOB_SIZE (2560 bytes).
	// Keep every underlying entry comfortably below that ceiling.
	defaultSecretEntryLimit = 2400
	defaultSecretChunkSize  = 2048
	maxChunkedSecretCount   = 64
	maxDecodedSecretBytes   = 2 << 20 // 2 MiB decompression guard
)

// chunkedSecretBackend transparently compresses and splits secrets that exceed
// the underlying OS keychain's per-entry byte ceiling (e.g. 2560 bytes on Windows
// Credential Manager) while keeping small secrets 100% single-entry compatible.
type chunkedSecretBackend struct {
	base       SecretBackend
	entryLimit int
	chunkSize  int
}

func newChunkedSecretBackend(base SecretBackend, entryLimit, chunkSize int) SecretBackend {
	if base == nil {
		return nil
	}
	if entryLimit <= 0 {
		entryLimit = defaultSecretEntryLimit
	}
	if chunkSize <= 0 || chunkSize > entryLimit {
		chunkSize = defaultSecretChunkSize
		if chunkSize > entryLimit {
			chunkSize = entryLimit
		}
	}
	return &chunkedSecretBackend{
		base:       base,
		entryLimit: entryLimit,
		chunkSize:  chunkSize,
	}
}

func (c *chunkedSecretBackend) Get(key string) ([]byte, error) {
	raw, err := c.base.Get(key)
	if err != nil {
		return nil, err
	}
	count, ok := parseChunkedSecretHeader(raw)
	if !ok {
		return raw, nil
	}

	var encoded bytes.Buffer
	for i := 0; i < count; i++ {
		part, pErr := c.base.Get(secretChunkKey(key, i))
		if pErr != nil {
			return nil, fmt.Errorf("read secret chunk %d/%d: %w", i+1, count, pErr)
		}
		encoded.Write(part)
	}

	compressed, err := base64.StdEncoding.DecodeString(encoded.String())
	if err != nil {
		return nil, fmt.Errorf("decode chunked secret: %w", err)
	}

	gz, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return nil, fmt.Errorf("open chunked secret gzip stream: %w", err)
	}
	defer gz.Close()

	plain, err := io.ReadAll(io.LimitReader(gz, maxDecodedSecretBytes+1))
	if err != nil {
		return nil, fmt.Errorf("decompress chunked secret: %w", err)
	}
	if len(plain) > maxDecodedSecretBytes {
		return nil, fmt.Errorf("chunked secret exceeds maximum decoded size (%d bytes)", maxDecodedSecretBytes)
	}
	return plain, nil
}

func (c *chunkedSecretBackend) Set(key string, value []byte) error {
	prevCount := c.existingChunkCount(key)

	if len(value) <= c.entryLimit && !bytes.HasPrefix(value, []byte(chunkedSecretHeaderPrefix)) {
		if err := c.base.Set(key, value); err != nil {
			return err
		}
		c.deleteChunks(key, 0, prevCount)
		return nil
	}

	var compressed bytes.Buffer
	gz := gzip.NewWriter(&compressed)
	if _, err := gz.Write(value); err != nil {
		_ = gz.Close()
		return fmt.Errorf("compress secret: %w", err)
	}
	if err := gz.Close(); err != nil {
		return fmt.Errorf("finalize compressed secret: %w", err)
	}

	encoded := base64.StdEncoding.EncodeToString(compressed.Bytes())
	count := (len(encoded) + c.chunkSize - 1) / c.chunkSize
	if count == 0 {
		count = 1
	}
	if count > maxChunkedSecretCount {
		return fmt.Errorf("secret too large after compression (%d chunks, max %d)", count, maxChunkedSecretCount)
	}

	// Write all chunks before updating the header so a partial failure doesn't corrupt an existing header.
	for i := 0; i < count; i++ {
		start := i * c.chunkSize
		end := start + c.chunkSize
		if end > len(encoded) {
			end = len(encoded)
		}
		if err := c.base.Set(secretChunkKey(key, i), []byte(encoded[start:end])); err != nil {
			if i >= prevCount {
				c.deleteChunks(key, prevCount, i)
			}
			return fmt.Errorf("write secret chunk %d/%d: %w", i+1, count, err)
		}
	}

	header := []byte(fmt.Sprintf("%s%d", chunkedSecretHeaderPrefix, count))
	if err := c.base.Set(key, header); err != nil {
		if count > prevCount {
			c.deleteChunks(key, prevCount, count)
		}
		return fmt.Errorf("write secret chunk header: %w", err)
	}

	if prevCount > count {
		c.deleteChunks(key, count, prevCount)
	}
	return nil
}

func (c *chunkedSecretBackend) Delete(key string) error {
	prevCount := c.existingChunkCount(key)
	err := c.base.Delete(key)
	c.deleteChunks(key, 0, prevCount)
	return err
}

func (c *chunkedSecretBackend) existingChunkCount(key string) int {
	raw, err := c.base.Get(key)
	if err != nil {
		return 0
	}
	count, ok := parseChunkedSecretHeader(raw)
	if !ok {
		return 0
	}
	return count
}

func (c *chunkedSecretBackend) deleteChunks(key string, from, to int) {
	for i := from; i < to; i++ {
		_ = c.base.Delete(secretChunkKey(key, i))
	}
}

func secretChunkKey(key string, index int) string {
	return fmt.Sprintf("%s#p%d", key, index)
}

func parseChunkedSecretHeader(raw []byte) (int, bool) {
	if !bytes.HasPrefix(raw, []byte(chunkedSecretHeaderPrefix)) {
		return 0, false
	}
	rest := strings.TrimSpace(string(raw[len(chunkedSecretHeaderPrefix):]))
	n, err := strconv.Atoi(rest)
	if err != nil || n <= 0 || n > maxChunkedSecretCount {
		return 0, false
	}
	return n, true
}
