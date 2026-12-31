//go:build !windows && !unix

package jsonstore

import "time"

func acquireOSLock(_ string, _ time.Time) (func(), error) {
	return func() {}, nil
}
