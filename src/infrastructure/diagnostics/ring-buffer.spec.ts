import { beforeEach, describe, expect, it } from "vitest";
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
});
