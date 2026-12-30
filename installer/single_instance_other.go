//go:build !windows && !darwin

package main

import "time"

func acquireSingleInstance(_ string) (func(), bool) {
	return func() {}, true
}

func acquireSingleInstanceWithHandoff(_ string, _ bool) (func(), bool) {
	return func() {}, true
}

func acquireSetupSingleInstance(_ string) (func(), bool) {
	return func() {}, true
}

func RequestRunningAppClose(_ string, _ time.Duration) bool {
	return true
}

func RequestCompanionClose(_ time.Duration) bool {
	return true
}

func handoffExternalHJPS(_, _ string) {}

func startExternalHJPSListener(_ func(path string)) func() {
	return func() {}
}
