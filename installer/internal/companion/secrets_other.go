//go:build !darwin

package companion

import "github.com/egoist/mygo"

func defaultSecretBackend(_ string) SecretBackend {
	return mygoSecretBackend{svc: mygo.Secrets.Service(secretServiceName)}
}
