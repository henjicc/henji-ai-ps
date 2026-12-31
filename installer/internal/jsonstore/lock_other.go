//go:build !windows && !unix

package jsonstore

import (
	"context"
	"time"
)

func acquireOSLock(ctx context.Context, _ string, _ time.Time) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return func() {}, nil
}
