//go:build !windows

package main

func claimInstance() bool        { return true }
func watchInstanceWake(func()) {}
