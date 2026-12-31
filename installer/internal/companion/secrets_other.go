//go:build !darwin

package companion

import "github.com/egoist/mygo"

func defaultSecretBackend(_ string) SecretBackend {
	return newChunkedSecretBackend(
		mygoSecretBackend{svc: mygo.Secrets.Service(secretServiceName)},
		defaultSecretEntryLimit,
		defaultSecretChunkSize,
	)
}
