//go:build !windows

package main

func acquireSingleInstance(_ string) (func(), bool) {
	return func() {}, true
}
