import { describe, expect, it } from "vitest";
import {
  TASK_TRACE_HEAD_EVENTS,
  TASK_TRACE_MAX_EVENTS,
  appendBoundedTraceEvent,
  buildPlacementFailureTraceOptions,
  extractSafeTaskParams,
  extractTaskErrorPatch,
  normalizePersistedDiagnostics,
  sanitizeDiagnosticText,
  type TaskDiagnosticRecord,
} from "./task-diagnostic";

describe("task-diagnostic", () => {
  it("redacts keys, bearer tokens, local paths, signed URLs, and base64 payloads", () => {
    const raw = [
      "Authorization: Bearer sk-secret-token-1234567890abcdef",
      "api_key=AIzaSyDummyKeyValue123456789012345",
      "path C:\\Users\\alice\\Desktop\\client-photo.psd and /Users/alice/Documents/work.png",
      "signed https://cdn.example.com/out/img.png?X-Amz-Signature=deadbeef123456&Expires=1900000000",
      "inline data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk",
    ].join("\n");

    const sanitized = sanitizeDiagnosticText(raw, 2000, true);
    expect(sanitized).not.toContain("sk-secret-token-1234567890abcdef");
    expect(sanitized).not.toContain("AIzaSyDummyKeyValue123456789012345");
    expect(sanitized).not.toContain("alice");
    expect(sanitized).not.toContain("client-photo.psd");
    expect(sanitized).not.toContain("deadbeef123456");
    expect(sanitized).not.toContain("iVBORw0KGgoAAAANSUhEUg");
    expect(sanitized).toContain("<redacted-signed-url>");
    expect(sanitized).toContain("<redacted-data-url>");
    expect(sanitized).toContain("<redacted-path>");
  });

  it("extracts only non-sensitive parameters and strips prompts, URLs, secrets, and paths", () => {
    const safe = extractSafeTaskParams({
      resolution: "2K",
      steps: 28,
      prompt: "secret user prompt text",
      negativePrompt: "secret negative prompt",
      apiKey: "sk-1234567890abcdef",
      imageUrl: "https://cdn.example.com/a.png?sig=abc",
      documentName: "confidential.psd",
      modelParams: {
        cfgScale: 7.5,
        seed: 42,
        selectionImage: "data:image/png;base64,AAAA",
      },
      expansion: { top: 0, right: 256, bottom: 0, left: 256 },
    });

    expect(safe).toEqual({
      resolution: "2K",
      steps: 28,
      cfgScale: 7.5,
      seed: 42,
      "expansion.top": 0,
      "expansion.right": 256,
      "expansion.bottom": 0,
      "expansion.left": 256,
    });
    expect(JSON.stringify(safe)).not.toContain("secret user prompt");
    expect(JSON.stringify(safe)).not.toContain("confidential.psd");
    expect(JSON.stringify(safe)).not.toContain("sk-1234567890");
  });

  it("bounds event count by keeping head and latest events and deduplicates repeated stage ticks", () => {
    let rec: TaskDiagnosticRecord | undefined;

    // Repeated polling ticks with same stage+detail should collapse to one event.
    for (let i = 0; i < 5; i++) {
      rec = appendBoundedTraceEvent(
        rec,
        { ts: 1000 + i * 100, stage: "polling", detail: "async" },
        { dedupeSameStage: true },
      );
    }
    expect(rec?.events).toHaveLength(1);
    expect(rec?.totalEvents).toBe(1);

    // Exceeding TASK_TRACE_MAX_EVENTS keeps first HEAD events and newest TAIL events.
    rec = undefined;
    const total = TASK_TRACE_MAX_EVENTS + 20;
    for (let i = 0; i < total; i++) {
      rec = appendBoundedTraceEvent(rec, {
        ts: 2000 + i * 10,
        stage: i === 0 ? "created" : "executing",
        detail: `step_${i}`,
      });
    }

    expect(rec?.events).toHaveLength(TASK_TRACE_MAX_EVENTS);
    expect(rec?.totalEvents).toBe(total);
    expect(rec?.droppedEvents).toBe(20);
    expect(rec?.events[0]?.detail).toBe("step_0");
    expect(rec?.events[TASK_TRACE_HEAD_EVENTS - 1]?.detail).toBe(
      `step_${TASK_TRACE_HEAD_EVENTS - 1}`,
    );
    expect(rec?.events[TASK_TRACE_MAX_EVENTS - 1]?.detail).toBe(
      `step_${total - 1}`,
    );
  });

  it("handles legacy history without diagnostics and restores valid persisted diagnostics", () => {
    expect(normalizePersistedDiagnostics(undefined)).toBeUndefined();
    expect(normalizePersistedDiagnostics(null)).toBeUndefined();
    expect(normalizePersistedDiagnostics("corrupt")).toBeUndefined();

    const restored = normalizePersistedDiagnostics({
      providerId: "comfyui",
      comfyPromptId: "prompt-xyz",
      comfyErrorNodeName: "KSampler Main",
      comfyErrorNodeType: "KSampler",
      httpStatus: 500,
      totalEvents: 2,
      droppedEvents: 0,
      events: [
        { ts: 1000, stage: "created", detail: "create" },
        { ts: 1200, stage: "invalid_stage_ignored" },
        { ts: 1500, stage: "fail", detail: "execution_error" },
      ],
    });

    expect(restored).toBeDefined();
    expect(restored?.comfyPromptId).toBe("prompt-xyz");
    expect(restored?.comfyErrorNodeName).toBe("KSampler Main");
    expect(restored?.comfyErrorNodeType).toBe("KSampler");
    expect(restored?.events.map((e) => e.stage)).toEqual(["created", "fail"]);
  });

  it("extracts HTTP status, ComfyUI node error, and sanitized stack from error objects", () => {
    const err = Object.assign(
      new Error(
        "Request failed HTTP 429 with key=sk-secret999999999999 and https://img.example.com/a.png?token=tok123",
      ),
      {
        code: "execution_error",
        status: 429,
        nodeId: "14",
        nodeName: "Main KSampler",
        nodeType: "KSampler",
      },
    );
    const patch = extractTaskErrorPatch(err);
    expect(patch.httpStatus).toBe(429);
    expect(patch.errorCode).toBe("execution_error");
    expect(patch.comfyErrorNodeId).toBe("14");
    expect(patch.comfyErrorNodeName).toBe("Main KSampler");
    expect(patch.comfyErrorNodeType).toBe("KSampler");
    expect(patch.errorDetail).not.toContain("sk-secret999999999999");
    expect(patch.errorDetail).not.toContain("tok123");
    expect(patch.errorStack).toBeTruthy();
  });

  it("records sanitized placement failure details and clears stale error on subsequent success", () => {
    const err = new Error(
      "置入失败: 未连接 Photoshop path=C:\\Users\\alice\\work\\secret.psd token=tok_1234567890",
    );
    const failOpts = buildPlacementFailureTraceOptions("auto", err, 18);
    let rec = appendBoundedTraceEvent(
      undefined,
      { ts: 1000, stage: "place", detail: "auto:start" },
    );
    rec = appendBoundedTraceEvent(
      rec,
      {
        ts: 1018,
        stage: "place",
        detail: failOpts.detail,
        durationMs: failOpts.durationMs,
        meta: failOpts.meta,
      },
      { patch: failOpts.patch },
    );

    expect(rec.lastPlacementStatus).toBe("failed");
    expect(rec.lastPlacementAction).toBe("auto");
    expect(rec.lastPlacementError).toContain("未连接 Photoshop");
    expect(rec.lastPlacementError).not.toContain("alice");
    expect(rec.lastPlacementError).not.toContain("tok_1234567890");
    expect(rec.lastPlacementStack).toBeTruthy();

    const restored = normalizePersistedDiagnostics(rec);
    expect(restored?.lastPlacementStatus).toBe("failed");
    expect(restored?.lastPlacementError).toContain("未连接 Photoshop");

    rec = appendBoundedTraceEvent(
      rec,
      { ts: 2000, stage: "place", detail: "manual:ok", durationMs: 42 },
      {
        patch: {
          lastPlacementStatus: "succeeded",
          lastPlacementAction: "manual",
          lastPlacementAt: 2000,
        },
      },
    );
    expect(rec.lastPlacementStatus).toBe("succeeded");
    expect(rec.lastPlacementError).toBeUndefined();
    expect(rec.lastPlacementStack).toBeUndefined();
    expect(rec.events.map((e) => e.detail)).toEqual([
      "auto:start",
      "auto:failed",
      "manual:ok",
    ]);
  });
});
