package main

import "fmt"

const (
	// Win32 PE machine constants returned by IsWow64Process2's pNativeMachine.
	imageFileMachineI386  uint16 = 0x014C
	imageFileMachineAMD64 uint16 = 0x8664
	imageFileMachineARM64 uint16 = 0xAA64

	// Win32 SYSTEM_INFO.wProcessorArchitecture values returned by GetNativeSystemInfo.
	processorArchIntel uint16 = 0
	processorArchAMD64 uint16 = 9
	processorArchARM64 uint16 = 12
)

// selectNativeArch maps a Windows PE machine code (from IsWow64Process2 or
// normalized from GetNativeSystemInfo) to the embedded installer target arch.
// It deliberately never consults runtime.GOARCH or PROCESSOR_ARCHITECTURE
// because x64 binaries running under Prism emulation on ARM64 Windows report amd64.
func selectNativeArch(nativeMachine uint16) (string, error) {
	switch nativeMachine {
	case imageFileMachineARM64:
		return "arm64", nil
	case imageFileMachineAMD64:
		return "amd64", nil
	case imageFileMachineI386:
		return "", fmt.Errorf("不支持 32 位 Windows 系统（架构码 0x%04X），请使用 64 位 Windows 10/11（x64 或 ARM64）", nativeMachine)
	default:
		return "", fmt.Errorf("不支持当前 Windows 系统架构（架构码 0x%04X），仅支持 64 位 Windows（x64 / ARM64）", nativeMachine)
	}
}

func processorArchToMachine(wProcessorArchitecture uint16) uint16 {
	switch wProcessorArchitecture {
	case processorArchARM64:
		return imageFileMachineARM64
	case processorArchAMD64:
		return imageFileMachineAMD64
	case processorArchIntel:
		return imageFileMachineI386
	default:
		return 0
	}
}
