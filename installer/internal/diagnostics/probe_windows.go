//go:build windows

package diagnostics

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	dxgiAdapterFlagSoftware   = 2
	dxgiErrorNotFound         = 0x887A0002
	maxDXGIAdapters           = 32
	d3dFeatureLevel11_0       = 0xb000
	d3d12FeatureArchitecture  = 1
	d3d12FeatureArchitecture1 = 16
)

var (
	kernel32DLL                           = windows.NewLazySystemDLL("kernel32.dll")
	procGetPhysicallyInstalledSystemMem   = kernel32DLL.NewProc("GetPhysicallyInstalledSystemMemory")
	procGlobalMemoryStatusEx              = kernel32DLL.NewProc("GlobalMemoryStatusEx")
	dxgiDLL                               = windows.NewLazySystemDLL("dxgi.dll")
	procCreateDXGIFactory1                = dxgiDLL.NewProc("CreateDXGIFactory1")
	d3d12DLL                              = windows.NewLazySystemDLL("d3d12.dll")
	procD3D12CreateDevice                 = d3d12DLL.NewProc("D3D12CreateDevice")
	pdhDLL                                = windows.NewLazySystemDLL("pdh.dll")
	procPdhOpenQueryW                     = pdhDLL.NewProc("PdhOpenQueryW")
	procPdhAddEnglishCounterW             = pdhDLL.NewProc("PdhAddEnglishCounterW")
	procPdhCollectQueryData               = pdhDLL.NewProc("PdhCollectQueryData")
	procPdhCloseQuery                     = pdhDLL.NewProc("PdhCloseQuery")

	// {770aae78-f26f-4dba-a829-253c83d1b387}
	iidIDXGIFactory1 = windows.GUID{
		Data1: 0x770aae78,
		Data2: 0xf26f,
		Data3: 0x4dba,
		Data4: [8]byte{0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87},
	}

	// {189819f1-1db6-4b57-be54-1821339b85f7}
	iidID3D12Device = windows.GUID{
		Data1: 0x189819f1,
		Data2: 0x1db6,
		Data3: 0x4b57,
		Data4: [8]byte{0xbe, 0x54, 0x18, 0x21, 0x33, 0x9b, 0x85, 0xf7},
	}
)

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

type winLUID struct {
	LowPart  uint32
	HighPart int32
}

// Mirrors DXGI_ADAPTER_DESC1 on 64-bit Windows (amd64 & arm64).
type dxgiAdapterDesc1 struct {
	Description           [128]uint16
	VendorId              uint32
	DeviceId              uint32
	SubSysId              uint32
	Revision              uint32
	DedicatedVideoMemory  uintptr
	DedicatedSystemMemory uintptr
	SharedSystemMemory    uintptr
	AdapterLuid           winLUID
	Flags                 uint32
}

// Mirrors IDXGIFactory1Vtbl in Windows SDK dxgi.h.
type dxgiFactory1Vtbl struct {
	QueryInterface        uintptr
	AddRef                uintptr
	Release               uintptr
	SetPrivateData        uintptr
	SetPrivateDataIface   uintptr
	GetPrivateData        uintptr
	GetParent             uintptr
	EnumAdapters          uintptr
	MakeWindowAssociation uintptr
	GetWindowAssociation  uintptr
	CreateSwapChain       uintptr
	CreateSoftwareAdapter uintptr
	EnumAdapters1         uintptr
	IsCurrent             uintptr
}

type dxgiFactory1 struct {
	vtbl *dxgiFactory1Vtbl
}

// Mirrors IDXGIAdapter1Vtbl in Windows SDK dxgi.h.
type dxgiAdapter1Vtbl struct {
	QueryInterface        uintptr
	AddRef                uintptr
	Release               uintptr
	SetPrivateData        uintptr
	SetPrivateDataIface   uintptr
	GetPrivateData        uintptr
	GetParent             uintptr
	EnumOutputs           uintptr
	GetDesc               uintptr
	CheckInterfaceSupport uintptr
	GetDesc1              uintptr
}

type dxgiAdapter1 struct {
	vtbl *dxgiAdapter1Vtbl
}

// Mirrors ID3D12DeviceVtbl up to CheckFeatureSupport (index 13) in Windows SDK d3d12.h.
type d3d12DeviceVtbl struct {
	QueryInterface              uintptr
	AddRef                      uintptr
	Release                     uintptr
	GetPrivateData              uintptr
	SetPrivateData              uintptr
	SetPrivateDataIface         uintptr
	SetName                     uintptr
	GetNodeCount                uintptr
	CreateCommandQueue          uintptr
	CreateCommandAllocator      uintptr
	CreateGraphicsPipelineState uintptr
	CreateComputePipelineState  uintptr
	CreateCommandList           uintptr
	CheckFeatureSupport         uintptr
}

type d3d12Device struct {
	vtbl *d3d12DeviceVtbl
}

type d3d12FeatureDataArchitecture struct {
	NodeIndex         uint32
	TileBasedRenderer int32
	UMA               int32
	CacheCoherentUMA  int32
}

type d3d12FeatureDataArchitecture1 struct {
	NodeIndex         uint32
	TileBasedRenderer int32
	UMA               int32
	CacheCoherentUMA  int32
	IsolatedMMU       int32
}

func hrSucceeded(hr uintptr) bool {
	return int32(uint32(hr)) >= 0
}

func comRelease(obj unsafe.Pointer, releaseFn uintptr) {
	if obj != nil && releaseFn != 0 {
		_, _, _ = syscall.SyscallN(releaseFn, uintptr(obj))
	}
}

func probeHost(ctx context.Context) HostProbe {
	var out HostProbe

	if v := windows.RtlGetVersion(); v != nil && v.MajorVersion > 0 {
		out.WindowsBuild = fmt.Sprintf("%d.%d.%d", v.MajorVersion, v.MinorVersion, v.BuildNumber)
	}

	out.PhysicalRAMBytes = probePhysicalRAMBytes()
	out.OSRAMTotalBytes, out.OSRAMAvailBytes = probeOSMemoryBytes()
	if out.PhysicalRAMBytes > out.OSRAMTotalBytes && out.OSRAMTotalBytes > 0 {
		out.HWReservedBytes = out.PhysicalRAMBytes - out.OSRAMTotalBytes
	}

	if ctx.Err() == nil {
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			out.GPUs = probeDXGIAdapters(ctx, out.PhysicalRAMBytes, out.OSRAMTotalBytes, out.HWReservedBytes)
		}()
		go func() {
			defer wg.Done()
			out.NVMLAvailable = probeNVMLAvailable()
		}()
		go func() {
			defer wg.Done()
			out.PDHGPUAvailable = probePDHGPUAvailable()
		}()
		wg.Wait()
	}

	return out
}

func probePhysicalRAMBytes() uint64 {
	if procGetPhysicallyInstalledSystemMem.Find() != nil {
		return 0
	}
	var totalKB uint64
	r1, _, _ := procGetPhysicallyInstalledSystemMem.Call(uintptr(unsafe.Pointer(&totalKB)))
	if r1 == 0 || totalKB == 0 {
		return 0
	}
	return totalKB * 1024
}

func probeOSMemoryBytes() (totalBytes, availBytes uint64) {
	if procGlobalMemoryStatusEx.Find() != nil {
		return 0, 0
	}
	var ms memoryStatusEx
	ms.Length = uint32(unsafe.Sizeof(ms))
	r1, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&ms)))
	if r1 == 0 {
		return 0, 0
	}
	return ms.TotalPhys, ms.AvailPhys
}

func probeDXGIAdapters(ctx context.Context, physicalBytes, osTotalBytes, hwReservedBytes uint64) []GPUAdapter {
	if procCreateDXGIFactory1.Find() != nil {
		return nil
	}

	var factory *dxgiFactory1
	hr, _, _ := procCreateDXGIFactory1.Call(
		uintptr(unsafe.Pointer(&iidIDXGIFactory1)),
		uintptr(unsafe.Pointer(&factory)),
	)
	if !hrSucceeded(hr) || factory == nil || factory.vtbl == nil {
		return nil
	}
	defer comRelease(unsafe.Pointer(factory), factory.vtbl.Release)

	var adapters []GPUAdapter
	for i := uint32(0); i < maxDXGIAdapters; i++ {
		if ctx.Err() != nil {
			break
		}
		var adapter *dxgiAdapter1
		hrEnum, _, _ := syscall.SyscallN(
			factory.vtbl.EnumAdapters1,
			uintptr(unsafe.Pointer(factory)),
			uintptr(i),
			uintptr(unsafe.Pointer(&adapter)),
		)
		if uint32(hrEnum) == dxgiErrorNotFound || !hrSucceeded(hrEnum) || adapter == nil || adapter.vtbl == nil {
			break
		}
		if info, ok := inspectDXGIAdapter(adapter, physicalBytes, osTotalBytes, hwReservedBytes); ok {
			adapters = append(adapters, info)
		}
		comRelease(unsafe.Pointer(adapter), adapter.vtbl.Release)
	}
	return adapters
}

func inspectDXGIAdapter(adapter *dxgiAdapter1, physicalBytes, osTotalBytes, hwReservedBytes uint64) (GPUAdapter, bool) {
	var desc dxgiAdapterDesc1
	hr, _, _ := syscall.SyscallN(
		adapter.vtbl.GetDesc1,
		uintptr(unsafe.Pointer(adapter)),
		uintptr(unsafe.Pointer(&desc)),
	)
	if !hrSucceeded(hr) {
		return GPUAdapter{}, false
	}
	if desc.Flags&dxgiAdapterFlagSoftware != 0 {
		return GPUAdapter{}, false
	}

	info := GPUAdapter{
		Description:          strings.TrimSpace(windows.UTF16ToString(desc.Description[:])),
		VendorID:             desc.VendorId,
		DedicatedVideoBytes:  uint64(desc.DedicatedVideoMemory),
		DedicatedSystemBytes: uint64(desc.DedicatedSystemMemory),
		SharedSystemBytes:    uint64(desc.SharedSystemMemory),
		LUIDPresent:          desc.AdapterLuid.LowPart != 0 || desc.AdapterLuid.HighPart != 0,
	}

	if uma, coherent, ok := probeAdapterD3D12UMA(adapter); ok {
		info.UMA = uma
		info.CacheCoherentUMA = coherent
		info.UMAMethod = "d3d12"
	} else {
		info.UMA = inferUMAFromMemory(
			info.DedicatedVideoBytes,
			info.SharedSystemBytes,
			physicalBytes,
			osTotalBytes,
			hwReservedBytes,
		)
		info.UMAMethod = "heuristic"
	}

	return info, true
}

func probeAdapterD3D12UMA(adapter *dxgiAdapter1) (uma, cacheCoherent, ok bool) {
	if adapter == nil || procD3D12CreateDevice.Find() != nil {
		return false, false, false
	}

	var dev *d3d12Device
	hr, _, _ := procD3D12CreateDevice.Call(
		uintptr(unsafe.Pointer(adapter)),
		uintptr(d3dFeatureLevel11_0),
		uintptr(unsafe.Pointer(&iidID3D12Device)),
		uintptr(unsafe.Pointer(&dev)),
	)
	if !hrSucceeded(hr) || dev == nil || dev.vtbl == nil {
		return false, false, false
	}
	defer comRelease(unsafe.Pointer(dev), dev.vtbl.Release)

	var arch1 d3d12FeatureDataArchitecture1
	hr1, _, _ := syscall.SyscallN(
		dev.vtbl.CheckFeatureSupport,
		uintptr(unsafe.Pointer(dev)),
		uintptr(d3d12FeatureArchitecture1),
		uintptr(unsafe.Pointer(&arch1)),
		uintptr(unsafe.Sizeof(arch1)),
	)
	if hrSucceeded(hr1) {
		return arch1.UMA != 0, arch1.CacheCoherentUMA != 0, true
	}

	var arch0 d3d12FeatureDataArchitecture
	hr0, _, _ := syscall.SyscallN(
		dev.vtbl.CheckFeatureSupport,
		uintptr(unsafe.Pointer(dev)),
		uintptr(d3d12FeatureArchitecture),
		uintptr(unsafe.Pointer(&arch0)),
		uintptr(unsafe.Sizeof(arch0)),
	)
	if hrSucceeded(hr0) {
		return arch0.UMA != 0, arch0.CacheCoherentUMA != 0, true
	}

	return false, false, false
}

func probeNVMLAvailable() bool {
	h, err := windows.LoadLibraryEx("nvml.dll", 0, windows.LOAD_LIBRARY_SEARCH_SYSTEM32)
	if err != nil || h == 0 {
		return false
	}
	defer windows.FreeLibrary(h)
	addr, err := windows.GetProcAddress(h, "nvmlInit_v2")
	return err == nil && addr != 0
}

func probePDHGPUAvailable() bool {
	if procPdhOpenQueryW.Find() != nil ||
		procPdhAddEnglishCounterW.Find() != nil ||
		procPdhCollectQueryData.Find() != nil ||
		procPdhCloseQuery.Find() != nil {
		return false
	}

	var query uintptr
	st, _, _ := procPdhOpenQueryW.Call(0, 0, uintptr(unsafe.Pointer(&query)))
	if uint32(st) != 0 || query == 0 {
		return false
	}
	defer procPdhCloseQuery.Call(query)

	// Use English counter names so the probe succeeds regardless of Windows UI locale.
	counterPaths := []string{
		`\GPU Adapter Memory(*)\Dedicated Usage`,
		`\GPU Engine(*)\Utilization Percentage`,
	}
	for _, p := range counterPaths {
		utf16Path, err := windows.UTF16PtrFromString(p)
		if err != nil {
			continue
		}
		var counter uintptr
		stAdd, _, _ := procPdhAddEnglishCounterW.Call(
			query,
			uintptr(unsafe.Pointer(utf16Path)),
			0,
			uintptr(unsafe.Pointer(&counter)),
		)
		if uint32(stAdd) != 0 || counter == 0 {
			continue
		}
		stCollect, _, _ := procPdhCollectQueryData.Call(query)
		if uint32(stCollect) == 0 {
			return true
		}
	}
	return false
}
