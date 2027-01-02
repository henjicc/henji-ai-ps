//go:build !windows && !darwin

package main

func claimInstance() claimResult          { return claimResult{Claimed: true} }
func releaseInstance()                    {}
func watchInstanceWake(func(ack func()))  {}
func watchInstanceClose(func())           {}
