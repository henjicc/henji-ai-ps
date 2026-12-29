//go:build darwin

package companion

import "path/filepath"

func defaultSecretBackend(configDir string) SecretBackend {
	return newLocalCredentialVault(filepath.Join(configDir, localVaultFileName))
}
