//go:build !windows && !darwin

package main

func claimInstance() bool      { return true }
func watchInstanceWake(func()) {}
