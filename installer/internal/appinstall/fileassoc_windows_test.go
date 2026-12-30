//go:build windows

package appinstall

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows/registry"
)

func TestHJPSFileAssociationRoundTrip(t *testing.T) {
	testBase := fmt.Sprintf(`Software\HenjiAI-PS-UnitTest-%d\Classes`, time.Now().UnixNano())
	t.Cleanup(func() {
		deleteRegistryTree(registry.CURRENT_USER, strings.TrimSuffix(testBase, `\Classes`))
	})

	exePath := `C:\Users\tester\AppData\Local\HenjiAI-PS\HenjiAI-PS.exe`
	if err := registerHJPSFileAssociationAt(registry.CURRENT_USER, testBase, exePath); err != nil {
		t.Fatalf("registerHJPSFileAssociationAt: %v", err)
	}

	checkDefault := func(rel, want string) {
		t.Helper()
		k, err := registry.OpenKey(registry.CURRENT_USER, testBase+`\`+rel, registry.QUERY_VALUE)
		if err != nil {
			t.Fatalf("open %s: %v", rel, err)
		}
		defer k.Close()
		got, _, err := k.GetStringValue("")
		if err != nil {
			t.Fatalf("read %s default: %v", rel, err)
		}
		if got != want {
			t.Fatalf("%s default = %q, want %q", rel, got, want)
		}
	}

	checkDefault(`.hjps`, hjpsProgID)
	checkDefault(hjpsProgID, hjpsFriendlyType)
	checkDefault(hjpsProgID+`\DefaultIcon`, fmt.Sprintf(`"%s",1`, exePath))
	checkDefault(hjpsProgID+`\shell\open\command`, fmt.Sprintf(`"%s" --install-ext "%%1"`, exePath))

	if err := unregisterHJPSFileAssociationAt(registry.CURRENT_USER, testBase); err != nil {
		t.Fatalf("unregisterHJPSFileAssociationAt: %v", err)
	}
	if _, err := registry.OpenKey(registry.CURRENT_USER, testBase+`\.hjps`, registry.QUERY_VALUE); err == nil {
		t.Fatal("expected .hjps key deleted after unregister")
	}
	if _, err := registry.OpenKey(registry.CURRENT_USER, testBase+`\`+hjpsProgID, registry.QUERY_VALUE); err == nil {
		t.Fatal("expected ProgID key deleted after unregister")
	}
}
