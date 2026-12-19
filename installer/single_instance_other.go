//go:build !windows

package main

func acquireSingleInstance(_ string) (func(), bool) {
	return func() {}, true
}

func acquireSingleInstanceWithHandoff(_ string, _ bool) (func(), bool) {
	return func() {}, true
}
