package main

import "os"

func main() {
	os.Exit(runUniversalSetup(os.Args[1:]))
}
