import { beforeEach, describe, expect, it, vi } from "vitest";

const { localItems } = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
}));

vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      localStorage: {
        getItem: (key: string) => localItems.get(key) ?? null,
        setItem: (key: string, value: string) => localItems.set(key, value),
        removeItem: (key: string) => localItems.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(async () => null),
        setItem: vi.fn(async () => undefined),
        removeItem: vi.fn(async () => undefined),
      },
    },
  },
  os: {},
}));

import {
  classifyComfyEndpointKind,
  configureComfyUiRuntimeForTests,
  getLastComfyTelemetrySnapshot,
  resetComfyUiRuntimeForTests,
} from "../comfyui/runtime";
import { saveComfyUiConfig } from "../storage";
import {
  clearDiagnostics,
  DIAGNOSTIC_RING_CAPACITY,
  formatDiagnosticReport,
  getDiagnosticCount,
  getDiagnosticEntries,
  recordDiagnostic,
} from "./ring-buffer";

describe("diagnostic ring buffer", () => {
  beforeEach(() => {
    clearDiagnostics();
    localItems.clear();
    resetComfyUiRuntimeForTests();
  });

  it("retains only the latest 100 events in chronological order", () => {
    for (let i = 0; i < DIAGNOSTIC_RING_CAPACITY + 30; i += 1) {
      recordDiagnostic("align", `step_${i}`, { index: i });
    }

    expect(getDiagnosticCount()).toBe(DIAGNOSTIC_RING_CAPACITY);
    const entries = getDiagnosticEntries();
    expect(entries).toHaveLength(DIAGNOSTIC_RING_CAPACITY);
    expect(entries[0].event).toBe("step_30");
    expect(entries[0].detail?.index).toBe(30);
    expect(entries[entries.length - 1].event).toBe("step_129");
    expect(entries[entries.length - 1].detail?.index).toBe(129);
  });

  it("redacts API keys, tokens, prompts, document names, base64 payloads, URL queries, and OS paths", () => {
    const fakeKey = `sk-${"a1b2c3d4e5f6g7h8i9j0"}`;
    const fakeDataUri = `data:image/png;base64,${"A".repeat(120)}`;
    const fakeRawB64 = "B".repeat(96);
    const winPath = "C:\\Users\\demo\\Documents\\My Project\\client.psd";
    const uncPath = "\\\\fileserver\\design\\secret.psd";
    const macPath = "/Users/demo/Desktop/Private Work/layer.png";
    const linuxPath = "/home/test/workspace/image.jpg";
    const fileUri = "file:///Users/demo/output.png";

    recordDiagnostic("place", "error_case", {
      prompt: "sensitive user prompt text",
      documentName: "ClientSecret.psd",
      apiKey: fakeKey,
      token: "tok_super_secret_123456",
      authorization: "Bearer top-secret-bearer-token",
      filePath: winPath,
      base64: fakeRawB64,
      message: `Failed ${winPath} and ${macPath} and ${linuxPath}`,
      uncErr: `Cannot open ${uncPath}`,
      uriErr: `Invalid ${fileUri}`,
      inlineAuth: `Authorization: Bearer my-live-token-999 api_key=abc123456 ${fakeKey}`,
      signedUrl: "https://cdn.example.com/assets/out.png?token=secret&sig=123",
      dataUri: fakeDataUri,
      rawPayload: fakeRawB64,
      longNote: "x".repeat(240),
      safeMetric: 12.34,
    });

    const report = formatDiagnosticReport({
      pluginVersion: "0.9.3",
      psVersion: "26.2.0",
      uxpVersion: "8.0.1",
      platform: "win32",
      arch: "arm64",
      settings: {
        autoAlignment: true,
        colorCorrection: true,
        editMaskMode: "selection",
        adjustRatio: false,
      },
      document: {
        open: true,
        width: 1920,
        height: 1080,
        mode: "RGBColorMode",
        bitsPerChannel: 8,
        isArtboard: true,
        artboardCount: 2,
      },
    });

    expect(report).toContain("pluginVersion: 0.9.3");
    expect(report).toContain("psVersion: 26.2.0");
    expect(report).toContain("uxpVersion: 8.0.1");
    expect(report).toContain("platform: win32/arm64");
    expect(report).toContain(
      "settings: autoAlignment=true colorCorrection=true editMaskMode=selection adjustRatio=false",
    );
    expect(report).toContain(
      "document: 1920x1080 mode=RGBColorMode bits=8 artboard=true artboards=2",
    );
    expect(report).toContain("events: 1");

    // Zero sensitive values may appear anywhere in the formatted report.
    expect(report).not.toContain("sensitive user prompt text");
    expect(report).not.toContain("ClientSecret.psd");
    expect(report).not.toContain(fakeKey);
    expect(report).not.toContain("tok_super_secret_123456");
    expect(report).not.toContain("top-secret-bearer-token");
    expect(report).not.toContain("my-live-token-999");
    expect(report).not.toContain("abc123456");
    expect(report).not.toContain("sig=123");
    expect(report).not.toContain("A".repeat(32));
    expect(report).not.toContain("B".repeat(32));
    expect(report).not.toContain("Users\\demo");
    expect(report).not.toContain("/Users/demo");
    expect(report).not.toContain("/home/test");
    expect(report).not.toContain("fileserver");
    expect(report).not.toContain("client.psd");
    expect(report).not.toContain("layer.png");

    // Verify redaction markers and field truncation.
    const [entry] = getDiagnosticEntries();
    expect(entry.detail?.prompt).toBe("[REDACTED]");
    expect(entry.detail?.documentName).toBe("[REDACTED]");
    expect(entry.detail?.apiKey).toBe("[REDACTED]");
    expect(entry.detail?.message).toBe(
      "Failed [PATH_REDACTED] and [PATH_REDACTED] and [PATH_REDACTED]",
    );
    expect(entry.detail?.uncErr).toBe("Cannot open [PATH_REDACTED]");
    expect(entry.detail?.uriErr).toBe("Invalid [PATH_REDACTED]");
    expect(entry.detail?.signedUrl).toBe(
      "https://cdn.example.com/assets/out.png?[REDACTED]",
    );
    expect(String(entry.detail?.longNote).length).toBeLessThanOrEqual(160);
    expect(entry.detail?.safeMetric).toBe(12.34);
  });

  it("attaches sanitized ComfyUI telemetry snapshot without leaking baseUrl, IP, paths, or tokens", () => {
    const GIB = 1024 ** 3;
    expect(classifyComfyEndpointKind("http://127.0.0.1:8188")).toBe("loopback");
    expect(classifyComfyEndpointKind("http://localhost:8188")).toBe("loopback");
    expect(classifyComfyEndpointKind("http://192.168.10.20:8188")).toBe("lan");
    expect(classifyComfyEndpointKind("http://10.0.0.5:8188")).toBe("lan");
    expect(classifyComfyEndpointKind("https://gpu.example.com/comfy")).toBe(
      "remote",
    );

    const lanUrl = "http://192.168.10.20:8188";
    saveComfyUiConfig({ enabled: true, baseUrl: lanUrl });
    const capturedMs = Date.parse("2026-01-15T12:00:00.000Z");
    configureComfyUiRuntimeForTests({
      capabilities: {
        baseUrl: lanUrl,
        caps: {
          bridgeAvailable: true,
          protocolVersion: 1,
          nodeVersion: "0.5.0",
          comfyuiVersion: "0.3.18",
          rawBlobTransfer: true,
          workflowSync: true,
          preflight: true,
          rawOutputTransfer: true,
          svgOutput: true,
          jobsApi: true,
          telemetry: true,
        },
      },
      telemetry: {
        baseUrl: lanUrl,
        at: capturedMs,
        data: {
          gpuName: "Test Unified GPU",
          gpuUtil: 47,
          vramUsedBytes: 20 * GIB,
          vramTotalBytes: 32 * GIB,
          vramDedicatedUsedBytes: 20 * GIB,
          vramDedicatedTotalBytes: 32 * GIB,
          vramSharedUsedBytes: 1.5 * GIB,
          vramSharedTotalBytes: 15.3 * GIB,
          ramUsedBytes: 20.2 * GIB,
          ramTotalBytes: 30.7 * GIB,
          physicalRamTotalBytes: 64 * GIB,
          unifiedMemory: true,
          telemetrySource: "dxgi+pdh",
        },
      },
    });

    const snapshot = getLastComfyTelemetrySnapshot(capturedMs + 420);
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.endpointKind).toBe("lan");
    expect(snapshot.capturedAt).toBe("2026-01-15T12:00:00.000Z");
    expect(snapshot.ageMs).toBe(420);
    expect(JSON.stringify(snapshot)).not.toContain("192.168.10.20");
    expect(JSON.stringify(snapshot)).not.toContain("8188");
    expect("baseUrl" in snapshot).toBe(false);

    const report = formatDiagnosticReport({
      pluginVersion: "0.9.3",
      psVersion: "26.2.0",
      uxpVersion: "8.0.1",
      platform: "win32",
      arch: "arm64",
      settings: {
        autoAlignment: true,
        colorCorrection: true,
        editMaskMode: "selection",
      },
      comfyui: snapshot,
    });

    expect(report).toContain(
      "comfyui: enabled=true endpoint=lan bridge=true proto=1 node=0.5.0 comfy=0.3.18 telemetry=true",
    );
    expect(report).toContain(
      'comfyTelemetry: gpu="Test Unified GPU" src=dxgi+pdh unified=true gpuUtil=47% vram=20.0/32.0GiB vramDed=20.0/32.0GiB vramShr=1.5/15.3GiB ram=20.2/30.7GiB physRam=64.0GiB ageMs=420',
    );
    expect(report).not.toContain("192.168.10.20");
    expect(report).not.toContain("8188");

    // Adversarial meta input: invalid endpointKind, injected URL/path/token must never leak.
    const fakeKey = `sk-${"a1b2c3d4e5f6g7h8i9j0"}`;
    const adversarialReport = formatDiagnosticReport({
      pluginVersion: "0.9.3",
      settings: {
        autoAlignment: true,
        colorCorrection: true,
        editMaskMode: "selection",
      },
      comfyui: {
        enabled: true,
        endpointKind: "http://10.1.2.3:9999" as unknown as "lan",
        telemetry: {
          gpuName:
            `GPU C:\\Users\\demo\\secret.txt https://10.1.2.3:9999/api?token=secret123 ${fakeKey}`,
        },
        ...({ baseUrl: "http://10.1.2.3:9999", token: "tok_secret_999" } as Record<
          string,
          unknown
        >),
      },
    });
    expect(adversarialReport).toContain("comfyui: enabled=true endpoint=unknown");
    expect(adversarialReport).not.toContain("10.1.2.3");
    expect(adversarialReport).not.toContain("secret.txt");
    expect(adversarialReport).not.toContain("secret123");
    expect(adversarialReport).not.toContain("tok_secret_999");
    expect(adversarialReport).not.toContain(fakeKey);

    // Enabled without telemetry renders unavailable; disabled omits comfyTelemetry.
    const unavailableReport = formatDiagnosticReport({
      pluginVersion: "0.9.3",
      settings: {
        autoAlignment: false,
        colorCorrection: false,
        editMaskMode: "none",
      },
      comfyui: { enabled: true, endpointKind: "loopback" },
    });
    expect(unavailableReport).toContain("comfyTelemetry: unavailable");

    const disabledReport = formatDiagnosticReport({
      pluginVersion: "0.9.3",
      settings: {
        autoAlignment: false,
        colorCorrection: false,
        editMaskMode: "none",
      },
      comfyui: { enabled: false, endpointKind: "loopback" },
    });
    expect(disabledReport).toContain("comfyui: enabled=false endpoint=loopback");
    expect(disabledReport).not.toContain("comfyTelemetry:");
  });
});
