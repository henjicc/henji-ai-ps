package companion

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo"
)

type memSecrets struct {
	data map[string][]byte
}

func (m *memSecrets) Get(key string) ([]byte, error) {
	v, ok := m.data[key]
	if !ok {
		return nil, mygo.ErrSecretNotFound
	}
	return append([]byte(nil), v...), nil
}

func (m *memSecrets) Set(key string, value []byte) error {
	m.data[key] = append([]byte(nil), value...)
	return nil
}

func (m *memSecrets) Delete(key string) error {
	if _, ok := m.data[key]; !ok {
		return mygo.ErrSecretNotFound
	}
	delete(m.data, key)
	return nil
}

func TestHostServicePrefsSecretsAndSandboxFS(t *testing.T) {
	root := t.TempDir()
	sec := &memSecrets{data: map[string][]byte{}}
	svc, err := NewHostService(Options{
		ConfigDir:          filepath.Join(root, "cfg"),
		DataDir:            filepath.Join(root, "cfg", "data"),
		TempDir:            filepath.Join(root, "tmp"),
		SharedInstallerDir: filepath.Join(root, "HenjiAI-PS-Installer"),
		HomeDir:            root,
		Secrets:            sec,
		EmitStatus:         func(BridgeStatus) {},
		EmitPsEvent:        func(PsEventPayload) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Cleanup()

	// 1. Prefs persist across restarts.
	if err := svc.PrefSet("ui_language", "zh"); err != nil {
		t.Fatal(err)
	}
	svc2, err := NewHostService(Options{
		ConfigDir:          filepath.Join(root, "cfg"),
		DataDir:            filepath.Join(root, "cfg", "data"),
		TempDir:            filepath.Join(root, "tmp2"),
		SharedInstallerDir: filepath.Join(root, "HenjiAI-PS-Installer"),
		HomeDir:            root,
		Secrets:            sec,
		EmitStatus:         func(BridgeStatus) {},
		EmitPsEvent:        func(PsEventPayload) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc2.Cleanup()
	if got := svc2.Init().Prefs["ui_language"]; got != "zh" {
		t.Fatalf("persisted pref = %q, want zh", got)
	}

	// 2. Secrets never write values to disk and support Clear.
	secretVal := base64.StdEncoding.EncodeToString([]byte("sk-super-secret"))
	if err := svc.SecretSet("api_key_kie", secretVal); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.SecretGet("api_key_kie"); err != nil || got != secretVal {
		t.Fatalf("SecretGet = %q, %v", got, err)
	}
	keyIndexRaw, err := os.ReadFile(filepath.Join(root, "cfg", "secret-keys.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(keyIndexRaw), "sk-super-secret") {
		t.Fatal("secret value leaked into secret-keys.json")
	}
	if err := svc.SecretClear(); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.SecretGet("api_key_kie"); err != nil || got != "" {
		t.Fatalf("after clear SecretGet = %q, %v", got, err)
	}

	// 3. Sandbox FS allows DataDir and blocks escape outside sandbox.
	fileInfo, err := svc.FsCreateFile(svc.dataDir, "hello.txt", true)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.FsWriteText(fileInfo.NativePath, "world", false); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.FsReadText(fileInfo.NativePath); err != nil || got != "world" {
		t.Fatalf("FsReadText = %q, %v", got, err)
	}
	outside := filepath.Join(root, "outside.txt")
	_ = os.WriteFile(outside, []byte("secret"), 0o600)
	if _, err := svc.FsReadText(outside); err == nil {
		t.Fatal("expected sandbox error reading outside file")
	}
	if err := svc.FsDelete(svc.dataDir); err == nil {
		t.Fatal("expected refusal deleting sandbox root")
	}

	// 4. OpenExternal rejects non-https URLs.
	if err := svc.OpenExternal("file:///C:/Windows/win.ini"); err == nil {
		t.Fatal("expected OpenExternal to reject file:// url")
	}
	if err := svc.OpenExternal("javascript:alert(1)"); err == nil {
		t.Fatal("expected OpenExternal to reject javascript: url")
	}
}
