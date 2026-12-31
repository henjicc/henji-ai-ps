import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const files = new Map<string, string | ArrayBuffer>();
  const localStore = new Map<string, string>();
  const state = {
    uxpVersion: "desktop-companion",
    failWrite: false,
  };

  function makeEntry(name: string) {
    return {
      name,
      isFile: true,
      isFolder: false,
      getMetadata: async () => {
        const val = files.get(name);
        if (typeof val === "string") return { size: val.length };
        if (val instanceof ArrayBuffer) return { size: val.byteLength };
        return { size: 0 };
      },
      read: async () => {
        const val = files.get(name);
        if (val === undefined) throw new Error("NotFoundError");
        return val;
      },
      write: async (data: string | ArrayBuffer) => {
        if (state.failWrite) {
          throw new Error("Simulated disk full");
        }
        files.set(name, data);
        return typeof data === "string" ? data.length : data.byteLength;
      },
      delete: async () => {
        files.delete(name);
        return 0;
      },
    };
  }

  const historyFolder = {
    name: "task-history-v3",
    isFile: false,
    isFolder: true,
    getMetadata: async () => ({ size: 0 }),
    getEntries: async () => [...files.keys()].map((k) => makeEntry(k)),
    getEntry: async (name: string) => {
      if (!files.has(name)) throw new Error("NotFoundError");
      return makeEntry(name);
    },
    createFile: async (name: string) => {
      if (state.failWrite) {
        throw new Error("Simulated disk full");
      }
      if (!files.has(name)) files.set(name, "");
      return makeEntry(name);
    },
    createFolder: async () => historyFolder,
    delete: async () => {
      files.clear();
      return 0;
    },
  };

  const dataFolder = {
    name: "data",
    isFile: false,
    isFolder: true,
    getMetadata: async () => ({ size: 0 }),
    getEntries: async () => [historyFolder],
    getEntry: async () => historyFolder,
    createFile: async (name: string) => makeEntry(name),
    createFolder: async () => historyFolder,
    delete: async () => 0,
  };

  return { files, localStore, state, dataFolder };
});

vi.mock("../../globals", () => ({
  os: { platform: () => "win32", arch: () => "x64" },
  photoshop: {},
  uxp: {
    host: { version: "27.0.0" },
    versions: {
      get uxp() {
        return hoisted.state.uxpVersion;
      },
    },
    shell: { openExternal: vi.fn() },
    storage: {
      localStorage: {
        getItem: (key: string) => hoisted.localStore.get(key) ?? null,
        setItem: (key: string, value: string) =>
          hoisted.localStore.set(key, value),
        removeItem: (key: string) => hoisted.localStore.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(async () => null),
        setItem: vi.fn(async () => undefined),
        removeItem: vi.fn(async () => undefined),
      },
      localFileSystem: {
        getDataFolder: vi.fn(async () => hoisted.dataFolder),
      },
      formats: { binary: Symbol("binary"), utf8: Symbol("utf8") },
    },
  },
}));

vi.mock("../../photoshop/host", () => ({
  app: { documents: [], activeDocument: null },
  core: { executeAsModal: vi.fn(async (cb: () => Promise<void>) => cb()) },
  action: {
    batchPlay: vi.fn(async () => [{}]),
    addNotificationListener: vi.fn(),
    removeNotificationListener: vi.fn(),
  },
  constants: {},
  imaging: {},
  fs: {},
  formats: {},
}));

import { setNativeHistoryAssetMode } from "../../companion/net-proxy";
import { parseDataUrlHeader } from "../../core/media/data-url";
import { isSvgDataUrl, isSvgUrlHint } from "../../core/media/svg-sanitize";
import {
  clearPersistedTaskHistory,
  persistTaskHistoryImmediately,
} from "../../store/task-persistence";
import {
  beginTaskPlacement,
  endTaskPlacement,
  TASK_STATUS_COMPLETED,
  useTaskStore,
  type Task,
} from "../../store/task-store";
import type { HostToWebViewMessage } from "../protocol";
import { connectedWebViews, type UxpWebViewElement } from "./connection";
import {
  COMPANION_INLINE_DATA_URL_MAX_CHARS,
  serializeTask,
} from "./serializers";
import * as snapshotMod from "./snapshot";

function makeMinimalPngBase64(minPayloadBytes: number): string {
  // Valid 1x1 PNG + ancillary chunk padded to desired byte length.
  const basePng = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10,
    0, 0, 0, 13, 73, 72, 68, 82,
    0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
    0, 0, 0, 13, 73, 68, 65, 84,
    120, 156, 99, 248, 207, 192, 240, 31, 0, 5, 0, 1, 255, 137, 153, 61, 29,
    0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ]);
  const iendOff = basePng.length - 12;
  const padLen = Math.max(0, minPayloadBytes - basePng.length);
  const full = new Uint8Array(basePng.length + (padLen > 0 ? 12 + padLen : 0));
  full.set(basePng.subarray(0, iendOff), 0);
  if (padLen > 0) {
    full[iendOff] = (padLen >>> 24) & 255;
    full[iendOff + 1] = (padLen >>> 16) & 255;
    full[iendOff + 2] = (padLen >>> 8) & 255;
    full[iendOff + 3] = padLen & 255;
    full[iendOff + 4] = 116; // 't'
    full[iendOff + 5] = 101; // 'e'
    full[iendOff + 6] = 83; // 'S'
    full[iendOff + 7] = 116; // 't'
    full.set(basePng.subarray(iendOff), iendOff + 12 + padLen);
  } else {
    full.set(basePng.subarray(iendOff), iendOff);
  }
  return `data:image/png;base64,${Buffer.from(full).toString("base64")}`;
}

function makeTask(taskId: string, resultUrls: string[]): Task {
  return {
    taskId,
    documentId: 1,
    documentName: "doc.psd",
    tabType: "create",
    modelId: "comfyui:minimax-h3",
    prompt: "test prompt",
    status: TASK_STATUS_COMPLETED,
    progress: 100,
    estimatedSeconds: 60,
    createdAt: Date.now(),
    completedAt: Date.now(),
    errorMessage: "",
    resultUrls,
    selectionBounds: null,
    feather: 0,
    maskMode: "auto",
    lastPlacedLayerId: null,
    currentSelectedUrl: resultUrls[0] ?? null,
    hasPendingPlacement: false,
    isOpen: true,
    eraseStencilLayerId: null,
    registrationReference: null,
    registrationQuality: "precise",
    registrationStatus: null,
    registrationResult: null,
    lastPlacementSettingsKey: null,
  };
}

describe("large data URL serialization, dehydration, and snapshot self-healing", () => {
  const createdBlobs = new Map<string, Blob>();
  let nextBlobId = 1;
  let origCreateObjectURL: typeof URL.createObjectURL;
  let origRevokeObjectURL: typeof URL.revokeObjectURL;

  beforeEach(async () => {
    vi.useRealTimers();
    hoisted.files.clear();
    hoisted.localStore.clear();
    hoisted.state.uxpVersion = "desktop-companion";
    hoisted.state.failWrite = false;
    setNativeHistoryAssetMode(true);
    connectedWebViews.clear();
    useTaskStore.setState({ tasks: {}, sessions: {}, activeDocumentId: 1 });
    await clearPersistedTaskHistory();

    createdBlobs.clear();
    nextBlobId = 1;
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      const id = `blob:test/${nextBlobId++}`;
      createdBlobs.set(id, blob);
      return id;
    }) as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn((url: string) => {
      createdBlobs.delete(url);
    });
  });

  afterEach(() => {
    connectedWebViews.clear();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("never calls new URL() on data: URLs while keeping non-data URL detection intact", () => {
    const RealURL = globalThis.URL;
    const constructed: string[] = [];
    class SpyURL extends RealURL {
      constructor(url: string | URL, base?: string | URL) {
        constructed.push(String(url));
        super(url, base);
      }
    }
    vi.stubGlobal("URL", SpyURL);
    try {
      const bigPng = makeMinimalPngBase64(COMPANION_INLINE_DATA_URL_MAX_CHARS);
      const svgData = "data:image/svg+xml;base64,PHN2Zy8+";

      expect(parseDataUrlHeader(bigPng)?.mimeType).toBe("image/png");
      expect(isSvgDataUrl(bigPng)).toBe(false);
      expect(isSvgUrlHint(bigPng)).toBe(false);
      expect(isSvgDataUrl(svgData)).toBe(true);
      expect(isSvgUrlHint(svgData)).toBe(true);
      expect(constructed).toEqual([]);

      expect(isSvgUrlHint("https://example.com/assets/icon.svg?v=1")).toBe(
        true,
      );
      expect(isSvgUrlHint("https://example.com/assets/photo.png")).toBe(false);
      expect(constructed.length).toBe(2);
    } finally {
      vi.stubGlobal("URL", RealURL);
    }
  });

  it("withholds unpersisted large data URLs, switches to history asset URLs on persist, and dehydrates store", async () => {
    const bigDataUrl = makeMinimalPngBase64(
      COMPANION_INLINE_DATA_URL_MAX_CHARS + 4096,
    );
    const smallDataUrl = makeMinimalPngBase64(128);
    const bigTask = makeTask("t-big", [bigDataUrl]);
    const smallTask = makeTask("t-small", [smallDataUrl]);
    useTaskStore.setState({
      tasks: { "t-big": bigTask, "t-small": smallTask },
    });

    // Small inline data URL remains inline; unpersisted large data URL is omitted.
    const smallSerialized = await serializeTask(smallTask);
    expect(smallSerialized.resultUrls).toEqual([smallDataUrl]);

    const pendingSerialized = await serializeTask(bigTask);
    expect(pendingSerialized.resultUrls).toEqual([""]);
    expect(pendingSerialized.fullResultUrls).toEqual([""]);
    expect(pendingSerialized.resultIsSvg).toEqual([false]);

    // Persist to disk: store dehydrates the large payload and snapshot switches to henji-asset://history/.
    await persistTaskHistoryImmediately(useTaskStore.getState().tasks, {
      waitForAssets: true,
    });
    const dehydrated = useTaskStore.getState().tasks["t-big"];
    expect(dehydrated.deferredHistory).toBe(true);
    expect(dehydrated.resultUrls).toEqual([""]);

    const persistedSerialized = await serializeTask(dehydrated);
    expect(persistedSerialized.resultUrls[0]).toMatch(
      /^henji-asset:\/\/history\/t-big_result_0\.bin\?maxEdge=256$/,
    );
    expect(persistedSerialized.fullResultUrls?.[0]).toBe(
      "henji-asset://history/t-big_result_0.bin",
    );
    expect(persistedSerialized.thumbnailsReady).toBe(true);
    expect(persistedSerialized.currentSelectedIndex).toBe(0);

    // Small task stays inline (not dehydrated unnecessarily).
    expect(useTaskStore.getState().tasks["t-small"].deferredHistory).toBeFalsy();
  });

  it("defers dehydration while a placement is active and falls back to a blob URL when persistence fails", async () => {
    const bigDataUrl = makeMinimalPngBase64(
      COMPANION_INLINE_DATA_URL_MAX_CHARS + 4096,
    );
    const activeTask = makeTask("t-placing", [bigDataUrl]);
    useTaskStore.setState({ tasks: { "t-placing": activeTask } });

    beginTaskPlacement("t-placing");
    await persistTaskHistoryImmediately(useTaskStore.getState().tasks, {
      waitForAssets: true,
    });
    // Must not wipe resultUrls while placement is still reading the task.
    expect(useTaskStore.getState().tasks["t-placing"].deferredHistory).toBeFalsy();
    expect(useTaskStore.getState().tasks["t-placing"].resultUrls[0]).toBe(
      bigDataUrl,
    );
    endTaskPlacement("t-placing");

    // Persistence failure fallback: expose zero-base64 blob URL instead of multi-MB data URL.
    hoisted.state.failWrite = true;
    const failTask = makeTask("t-fail", [bigDataUrl]);
    useTaskStore.setState({ tasks: { "t-fail": failTask } });
    await persistTaskHistoryImmediately(useTaskStore.getState().tasks, {
      waitForAssets: true,
    }).catch(() => undefined);

    const fallbackSerialized = await serializeTask(failTask);
    expect(fallbackSerialized.resultUrls[0]).toMatch(/^blob:test\//);
    expect(fallbackSerialized.fullResultUrls?.[0]).toBe(
      fallbackSerialized.resultUrls[0],
    );
    expect(createdBlobs.size).toBe(1);

    // Clearing the task revokes the fallback blob URL.
    useTaskStore.getState().clearTask("t-fail");
    expect(createdBlobs.size).toBe(0);
  });

  it("self-heals snapshot broadcasts after postMessage failure without looping infinitely", async () => {
    vi.useFakeTimers();
    let failCount = 1;
    const received: HostToWebViewMessage[] = [];
    const mockWebView = {
      postMessage: vi.fn((msg: unknown) => {
        const typed = msg as HostToWebViewMessage;
        if (typed.kind === "snapshot" && failCount > 0) {
          failCount -= 1;
          throw new Error("Simulated OOM in JSON.stringify");
        }
        received.push(typed);
      }),
    } as unknown as UxpWebViewElement;
    connectedWebViews.set("ai-gen-panel", mockWebView);

    snapshotMod.scheduleSnapshotBroadcast();
    // Initial 24ms debounce fails once inside postMessage.
    await vi.advanceTimersByTimeAsync(30);
    expect(received.filter((m) => m.kind === "snapshot").length).toBe(0);

    // Automatic bounded retry (250ms) succeeds and delivers the latest snapshot.
    await vi.advanceTimersByTimeAsync(300);
    expect(received.filter((m) => m.kind === "snapshot").length).toBe(1);

    // Persistent failures stop after 3 bounded retries (1 initial + 3 retries = 4 total calls).
    failCount = 99;
    (mockWebView.postMessage as ReturnType<typeof vi.fn>).mockClear();
    snapshotMod.scheduleSnapshotBroadcast();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(
      (mockWebView.postMessage as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(4);
  });
});
