import { describe, expect, it, vi } from "vitest";
import { taskErrorHint } from "../../features/task-center/task-error";
import {
  canBindTaskToCurrentDocument,
  createPendingKeyTracker,
  formatTaskTimestamp,
  shouldAutoLoadTaskAssets,
  thumbPlacementKey,
  toolPlacementKey,
} from "./taskTime";

describe("taskTime & TaskCenter view helpers", () => {
  it("formats timestamps compactly relative to the current calendar day and year", () => {
    const now = new Date(2026, 11, 19, 14, 30).getTime();
    const sameDay = new Date(2026, 11, 19, 4, 5).getTime();
    const sameYear = new Date(2026, 11, 13, 21, 5).getTime();
    const prevYear = new Date(2025, 3, 5, 11, 31).getTime();

    expect(formatTaskTimestamp(sameDay, now)).toBe("04:05");
    expect(formatTaskTimestamp(sameYear, now)).toBe("12-13 21:05");
    expect(formatTaskTimestamp(prevYear, now)).toBe("2025-04-05");
    expect(formatTaskTimestamp(0, now)).toBe("");
    expect(formatTaskTimestamp(Number.NaN, now)).toBe("");
  });

  it("hides bind-to-current action on failed/cancelled tasks without outputs or checkpoint", () => {
    expect(
      canBindTaskToCurrentDocument({
        canPlace: false,
        status: "failed",
        hasCheckpoint: false,
        resultUrls: [],
      }),
    ).toBe(false);
    expect(
      canBindTaskToCurrentDocument({
        canPlace: false,
        status: "completed",
        hasCheckpoint: false,
        resultUrls: ["https://example.com/a.png"],
      }),
    ).toBe(true);
    expect(
      canBindTaskToCurrentDocument({
        canPlace: false,
        status: "failed",
        hasCheckpoint: true,
        resultUrls: [],
      }),
    ).toBe(true);
    expect(
      canBindTaskToCurrentDocument({
        canPlace: true,
        status: "completed",
        hasCheckpoint: false,
        resultUrls: ["https://example.com/a.png"],
      }),
    ).toBe(false);
  });

  it("auto-hydrates deferred completed tasks that have results and skips non-deferred or empty tasks", () => {
    expect(
      shouldAutoLoadTaskAssets({
        deferredHistory: true,
        status: "completed",
        resultUrls: [""],
      }),
    ).toBe(true);
    expect(
      shouldAutoLoadTaskAssets({
        deferredHistory: false,
        status: "completed",
        resultUrls: ["data:image/png;base64,AAA"],
      }),
    ).toBe(false);
    expect(
      shouldAutoLoadTaskAssets({
        deferredHistory: true,
        status: "failed",
        resultUrls: [],
      }),
    ).toBe(false);
    expect(
      shouldAutoLoadTaskAssets({
        deferredHistory: true,
        thumbnailsReady: true,
        status: "completed",
        resultUrls: ["http://127.0.0.1:9999/local-asset?file=a.bin&maxEdge=256"],
      }),
    ).toBe(false);
  });

  it("returns specific recovery hints only for actionable failure classes", () => {
    expect(taskErrorHint("HTTP 401 unauthorized")).toBe("task_hint_credentials");
    expect(taskErrorHint("429 too many requests")).toBe("task_hint_rate_limit");
    expect(taskErrorHint("Request timed out")).toBe("task_hint_network");
    expect(taskErrorHint("无法读取当前选区，已取消生成")).toBeNull();
  });

  it("tracks in-flight placement keys, deduplicates double clicks, and clears on settle or error", async () => {
    const tracker = createPendingKeyTracker();
    const events: Array<string[]> = [];
    const unsubscribe = tracker.subscribe(() => {
      events.push([...tracker.getSnapshot()]);
    });

    const thumbKey = thumbPlacementKey("task-1", 0);
    const toolKey = toolPlacementKey("task-1", "spread-artboards");
    let resolveThumb!: () => void;
    const thumbWork = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveThumb = resolve;
        }),
    );

    expect(tracker.run(thumbKey, thumbWork)).toBe(true);
    // Duplicate click on the same key while in flight must be ignored.
    expect(tracker.run(thumbKey, thumbWork)).toBe(false);
    expect(tracker.getSnapshot().has(thumbKey)).toBe(true);

    // Independent keys can run concurrently and still clear on rejection.
    const onError = vi.fn();
    expect(
      tracker.run(
        toolKey,
        () => Promise.reject(new Error("ps disconnected")),
        onError,
      ),
    ).toBe(true);
    expect(tracker.getSnapshot().has(toolKey)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(tracker.getSnapshot().has(toolKey)).toBe(false);
    expect(tracker.getSnapshot().has(thumbKey)).toBe(true);

    resolveThumb();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tracker.getSnapshot().size).toBe(0);
    expect(thumbWork).toHaveBeenCalledTimes(1);
    expect(events.length).toBe(4);

    unsubscribe();
  });
});
