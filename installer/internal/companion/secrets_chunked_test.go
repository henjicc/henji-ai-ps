package companion

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"testing"
)

type cappedSecretBackend struct {
	maxBytes int
	store    map[string][]byte
}

func newCappedSecretBackend(maxBytes int) *cappedSecretBackend {
	return &cappedSecretBackend{
		maxBytes: maxBytes,
		store:    make(map[string][]byte),
	}
}

func (b *cappedSecretBackend) Get(key string) ([]byte, error) {
	v, ok := b.store[key]
	if !ok {
		return nil, errors.New("secret not found")
	}
	cp := make([]byte, len(v))
	copy(cp, v)
	return cp, nil
}

func (b *cappedSecretBackend) Set(key string, value []byte) error {
	if len(value) > b.maxBytes {
		return fmt.Errorf("secret %q has %d bytes, more than MaxSecretSize (%d)", key, len(value), b.maxBytes)
	}
	cp := make([]byte, len(value))
	copy(cp, value)
	b.store[key] = cp
	return nil
}

func (b *cappedSecretBackend) Delete(key string) error {
	delete(b.store, key)
	return nil
}

func TestChunkedSecretBackend_SmallSecretBackwardsCompatible(t *testing.T) {
	base := newCappedSecretBackend(2560)
	backend := newChunkedSecretBackend(base, defaultSecretEntryLimit, defaultSecretChunkSize)

	if err := backend.Set("api_key_apimart", []byte("sk-test-123456")); err != nil {
		t.Fatalf("Set small secret failed: %v", err)
	}
	if len(base.store) != 1 {
		t.Fatalf("expected 1 raw entry for small secret, got %d", len(base.store))
	}
	if string(base.store["api_key_apimart"]) != "sk-test-123456" {
		t.Fatalf("expected raw plaintext value in underlying store for small secret")
	}

	got, err := backend.Get("api_key_apimart")
	if err != nil || string(got) != "sk-test-123456" {
		t.Fatalf("Get small secret mismatch: got=%q err=%v", string(got), err)
	}
}

func TestChunkedSecretBackend_LargeHighEntropyCookiesRoundTripAndCleanup(t *testing.T) {
	// Simulate Windows Credential Manager's strict 2560-byte cap.
	base := newCappedSecretBackend(2560)
	backend := newChunkedSecretBackend(base, defaultSecretEntryLimit, defaultSecretChunkSize)

	// Generate ~12 KB of incompressible high-entropy cookie JSON to force multiple chunks.
	var sb strings.Builder
	sb.WriteString("[")
	for i := 0; i < 40; i++ {
		if i > 0 {
			sb.WriteString(",")
		}
		buf := make([]byte, 128)
		if _, err := rand.Read(buf); err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&sb, `{"name":"ck_%d","value":"%s","domain":".example.com","path":"/","secure":true,"httpOnly":true}`, i, hex.EncodeToString(buf))
	}
	sb.WriteString("]")
	largePayload := []byte(sb.String())
	if len(largePayload) < 10000 {
		t.Fatalf("expected large payload >= 10000 bytes, got %d", len(largePayload))
	}

	key := "ext_secret_demo.web_web_cookies"
	if err := backend.Set(key, largePayload); err != nil {
		t.Fatalf("Set large secret failed: %v", err)
	}
	if len(base.store) < 3 {
		t.Fatalf("expected header + multiple chunks in underlying store, got %d entries", len(base.store))
	}

	got, err := backend.Get(key)
	if err != nil {
		t.Fatalf("Get large secret failed: %v", err)
	}
	if !bytes.Equal(got, largePayload) {
		t.Fatalf("round-trip payload mismatch: got %d bytes, want %d bytes", len(got), len(largePayload))
	}

	// Overwriting with a smaller payload must clean up stale chunk keys.
	if err := backend.Set(key, []byte("short-token")); err != nil {
		t.Fatalf("Set small overwrite failed: %v", err)
	}
	if len(base.store) != 1 {
		t.Fatalf("expected stale chunks to be deleted after small overwrite, remaining keys=%d", len(base.store))
	}
	gotSmall, err := backend.Get(key)
	if err != nil || string(gotSmall) != "short-token" {
		t.Fatalf("Get after overwrite mismatch: got=%q err=%v", string(gotSmall), err)
	}

	// Write large again, then Delete must remove both header and all chunk keys.
	if err := backend.Set(key, largePayload); err != nil {
		t.Fatalf("Set large again failed: %v", err)
	}
	if err := backend.Delete(key); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	if len(base.store) != 0 {
		t.Fatalf("expected all entries removed after Delete, remaining=%d", len(base.store))
	}
}
