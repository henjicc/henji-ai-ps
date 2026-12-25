import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "./task-store";

class MemoryEntry {
  isFile = false;
  isFolder = false;

  constructor(
    readonly name: string,
    protected readonly parent: MemoryFolder | null,
  ) {}

  async delete(): Promise<number> {
    this.parent?.entries.delete(this.name);
    return 0;
  }
  async getMetadata() {
    return {
      size:
        this instanceof MemoryFile
          ? typeof this.content === "string"
            ? this.content.length
            : this.content.byteLength
          : 0,
    };
  }
}

class MemoryFile extends MemoryEntry {
  override isFile = true;
  content: string | ArrayBuffer = "";

  async read(): Promise<string | ArrayBuffer> {
    return this.content;
  }

  async write(data: string | ArrayBuffer): Promise<number> {
    this.content =
      typeof data === "string" ? data : data.slice(0, data.byteLength);
    return typeof data === "string" ? data.length : data.byteLength;
  }
}

class MemoryFolder extends MemoryEntry {
  override isFolder = true;
  entries = new Map<string, MemoryEntry>();

  async getEntries(): Promise<MemoryEntry[]> {
    return [...this.entries.values()];
  }

  async getEntry(name: string): Promise<MemoryEntry> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error("missing entry");
    return entry;
  }

  async createFile(name: string): Promise<MemoryFile> {
    const existing = this.entries.get(name);
    if (existing instanceof MemoryFile) return existing;
    const file = new MemoryFile(name, this);
    this.entries.set(name, file);
    return file;
  }

  async createFolder(name: string): Promise<MemoryFolder> {
    const existing = this.entries.get(name);
    if (existing instanceof MemoryFolder) return existing;
    const folder = new MemoryFolder(name, this);
    this.entries.set(name, folder);
    return folder;
  }
}

const runtime = vi.hoisted(() => ({
  enabled: true,
  retentionHours: 24,
}));
const dataFolder = new MemoryFolder("data", null);

vi.mock("../globals", () => ({
  uxp: {
    storage: {
      localFileSystem: {
        getDataFolder: () => Promise.resolve(dataFolder),
      },
      formats: { binary: Symbol("binary"), utf8: Symbol("utf8") },
    },
  },
}));

vi.mock("../infrastructure/storage", () => ({
  getTaskHistoryPersistenceEnabled: () => runtime.enabled,
  getTaskHistoryRetentionHours: () => runtime.retentionHours,
  getTaskHistoryCacheLimitMb: () => 1024,
}));

import {
  clearPersistedTaskHistory,
  HISTORY_FOLDER_NAME,
  loadPersistedTaskHistory,
  loadDeferredHistoryAssets,
  persistTaskCheckpointImmediately,
  persistTaskHistoryImmediately,
  scheduleTaskHistoryPersistence,
  selectPersistableTaskHistory,
} from "./task-persistence";
import { useHistoryHealth } from "./history-health";
import { encodePng, uint8ArrayToDataUrl } from "../infrastructure/comfyui/png-encoder";

function makeTask(taskId: string, patch: Partial<Task> = {}): Task {
  return {
    taskId,
    documentId: 1,
    documentName: "Document.psd",
    tabType: "create",
    attachCanvas: true,
    modelId: "model",
    prompt: "prompt",
    status: "completed",
    progress: 100,
    estimatedSeconds: 60,
    createdAt: Date.now(),
    completedAt: Date.now(),
    errorMessage: "",
    resultUrls: ["https://example.com/result.png"],
    selectionBounds: {
      left: 0,
      top: 0,
      right: 2,
      bottom: 2,
      width: 2,
      height: 2,
    },
    feather: 0,
    maskMode: "selection",
    lastPlacedLayerId: 99,
    currentSelectedUrl: "https://example.com/result.png",
    hasPendingPlacement: false,
    isOpen: true,
    eraseStencilLayerId: null,
    registrationReference: {
      width: 2,
      height: 2,
      components: 3,
      data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
      validMask: new Uint8Array([255, 255, 0, 255]),
    },
    registrationQuality: "extreme",
    registrationStatus: "applied",
    registrationResult: null,
    lastPlacementSettingsKey: "settings",
    ...patch,
  };
}

describe("task history persistence", () => {
  beforeEach(() => {
    dataFolder.entries.clear();
    runtime.enabled = true;
    runtime.retentionHours = 24;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
        ),
      ),
    );
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:restored-result");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("retains running tasks as well as terminal tasks within the retention window", () => {
    const now = Date.now();
    const tasks = {
      recent: makeTask("recent", { completedAt: now - 30 * 60 * 1000 }),
      expired: makeTask("expired", { completedAt: now - 2 * 60 * 60 * 1000 }),
      running: makeTask("running", { status: "running", completedAt: null }),
    };

    expect(Object.keys(selectPersistableTaskHistory(tasks, 1, now))).toEqual([
      "recent",
      "running",
    ]);
  });

  it("restores cached images and registration pixels after a restart", async () => {
    const task = makeTask("task-1");
    await persistTaskHistoryImmediately({ [task.taskId]: task });

    const restored = await loadPersistedTaskHistory();
    expect(restored[task.taskId].resultUrls).toEqual(["blob:restored-result"]);
    expect(restored[task.taskId].registrationReference?.data).toEqual(
      task.registrationReference?.data,
    );
    expect(restored[task.taskId].registrationReference?.validMask).toEqual(
      task.registrationReference?.validMask,
    );
    expect(restored[task.taskId].lastPlacedLayerId).toBeNull();

    await clearPersistedTaskHistory();
    expect(dataFolder.entries.size).toBe(0);
  });

  it("restores interrupted work with a polling checkpoint stored outside the index", async () => {
    const checkpoint = {
      sdkModelId: "kie-z-image",
      taskId: "remote-1",
      params: {
        prompt: "hello",
        uploadedFilePaths: ["data:image/png;base64,AQID"],
      },
    };
    await persistTaskHistoryImmediately({
      running: makeTask("running", {
        status: "running",
        completedAt: null,
        checkpoint,
      }),
    });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const index = (await folder.getEntry("history.json")) as MemoryFile;
    expect(index.content).not.toContain("uploadedFilePaths");
    const restored = await loadPersistedTaskHistory();
    expect(restored.running.checkpoint).toEqual(checkpoint);
    expect(restored.running.interrupted).toBe(true);
    expect(restored.running.status).toBe("failed");
    await clearPersistedTaskHistory();
  });

  it("drops writes scheduled while history restoration is still loading", async () => {
    const task = makeTask("task-race");
    await persistTaskHistoryImmediately({ [task.taskId]: task });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    const originalIndex = indexFile.content as string;
    let releaseRead: ((value: string) => void) | undefined;
    vi.spyOn(indexFile, "read").mockReturnValueOnce(
      new Promise<string>((resolve) => {
        releaseRead = resolve;
      }),
    );
    vi.useFakeTimers();

    const loading = loadPersistedTaskHistory();
    scheduleTaskHistoryPersistence({});
    releaseRead?.(originalIndex);
    await loading;
    await vi.advanceTimersByTimeAsync(301);

    const history = JSON.parse(indexFile.content as string) as {
      tasks: Array<{ task: { taskId: string } }>;
    };
    expect(history.tasks.map((entry) => entry.task.taskId)).toEqual([
      "task-race",
    ]);
    vi.useRealTimers();
    await clearPersistedTaskHistory();
  });

  it("fails closed on a corrupt index and preserves its files", async () => {
    const task = makeTask("task-corrupt");
    await persistTaskHistoryImmediately({ [task.taskId]: task });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    indexFile.content = "{not valid json";
    const backupFile = folder.entries.get("history.backup.json");
    if (backupFile instanceof MemoryFile) backupFile.content = "{corrupt backup";
    const namesBefore = [...folder.entries.keys()].sort();

    await expect(loadPersistedTaskHistory()).rejects.toThrow();
    await persistTaskHistoryImmediately({});

    expect(indexFile.content).toBe("{not valid json");
    expect([...folder.entries.keys()].sort()).toEqual(namesBefore);
    await clearPersistedTaskHistory();
  });

  it("reports deletion failures instead of claiming that history was cleared", async () => {
    const task = makeTask("task-delete-failure");
    await persistTaskHistoryImmediately({ [task.taskId]: task });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    vi.spyOn(indexFile, "delete").mockRejectedValueOnce(
      new Error("delete denied"),
    );

    await expect(clearPersistedTaskHistory()).rejects.toThrow("delete denied");
    expect(dataFolder.entries.get(HISTORY_FOLDER_NAME)).toBe(folder);
    expect(folder.entries.get("history.json")).toBe(indexFile);

    await clearPersistedTaskHistory();
  });

  it("recovers the last valid index and its assets after a torn write", async () => {
    const old = makeTask("previous");
    await persistTaskHistoryImmediately({ previous: old });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const index = (await folder.getEntry("history.json")) as MemoryFile;
    vi.spyOn(index, "write").mockImplementationOnce(async () => {
      index.content = "{torn";
      throw new Error("disk interrupted");
    });
    await expect(
      persistTaskHistoryImmediately({ latest: makeTask("latest") }),
    ).rejects.toThrow("disk interrupted");
    const restored = await loadPersistedTaskHistory();
    expect(restored.previous.resultUrls).toEqual(["blob:restored-result"]);
    expect(restored.latest).toBeUndefined();
    await clearPersistedTaskHistory();
  });

  it("isolates unreadable result and reference files from other tasks", async () => {
    await persistTaskHistoryImmediately({ a: makeTask("a"), b: makeTask("b") });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const image = (await folder.getEntry("a_result_0.bin")) as MemoryFile;
    const frame = (await folder.getEntry("a_reference.bin")) as MemoryFile;
    vi.spyOn(image, "read").mockRejectedValue(new Error("unreadable"));
    vi.spyOn(frame, "read").mockRejectedValue(new Error("unreadable"));
    const restored = await loadPersistedTaskHistory();
    expect(restored.a.resultUrls).toEqual(["https://example.com/result.png"]);
    expect(restored.a.registrationReference).toBeNull();
    expect(restored.b.resultUrls).toEqual(["blob:restored-result"]);
    await clearPersistedTaskHistory();
  });

  it("defers binary reads at startup and preserves assets through another save", async () => {
    await persistTaskHistoryImmediately({ lazy: makeTask("lazy") });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const image = (await folder.getEntry("lazy_result_0.bin")) as MemoryFile;
    const frame = (await folder.getEntry("lazy_reference.bin")) as MemoryFile;
    const imageRead = vi.spyOn(image, "read");
    const frameRead = vi.spyOn(frame, "read");
    const restored = await loadPersistedTaskHistory({ lazyAssets: true });
    expect(restored.lazy.deferredHistory).toBe(true);
    expect(imageRead).not.toHaveBeenCalled();
    expect(frameRead).not.toHaveBeenCalled();
    await persistTaskHistoryImmediately(restored);
    const loaded = await loadDeferredHistoryAssets("lazy");
    expect(loaded.resultUrls).toEqual(["blob:restored-result"]);
    expect(loaded.registrationReference?.width).toBe(2);
    expect(imageRead).toHaveBeenCalledOnce();
    expect(frameRead).toHaveBeenCalledOnce();
    await clearPersistedTaskHistory();
  });

  it("keeps tool placement metadata after lazy restoration", async () => {
    const toolResult = {
      kind: "upscale" as const,
      source: { documentId: 1, name: "Source", width: 100, height: 100 },
      name: "Upscale",
      destination: "new-document" as const,
    };
    await persistTaskHistoryImmediately({
      tool: makeTask("tool", { tabType: "upscale", toolResult }),
    });
    const restored = await loadPersistedTaskHistory({ lazyAssets: true });
    expect(restored.tool.toolResult).toEqual(toolResult);
    expect((await loadDeferredHistoryAssets("tool")).resultUrls).toEqual([
      "blob:restored-result",
    ]);
    await clearPersistedTaskHistory();
  });

  it("retains existing results when the result cache is full", async () => {
    await persistTaskHistoryImmediately({ old: makeTask("old") });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const oldImage = (await folder.getEntry("old_result_0.bin")) as MemoryFile;
    vi.spyOn(oldImage, "getMetadata").mockResolvedValue({
      size: 1024 * 1024 * 1024,
    });
    vi.mocked(fetch).mockClear();
    await persistTaskHistoryImmediately({
      old: makeTask("old"),
      next: makeTask("next", { registrationReference: null }),
    });
    expect(fetch).not.toHaveBeenCalled();
    const restored = await loadPersistedTaskHistory();
    expect(restored.old.resultUrls).toEqual(["blob:restored-result"]);
    expect(restored.next.resultUrls).toEqual([
      "https://example.com/result.png",
    ]);
    await clearPersistedTaskHistory();
  });

  it("restores interrupted tasks without checkpoints as failed/interrupted without auto-resubmitting", async () => {
    await persistTaskHistoryImmediately({
      noCp: makeTask("noCp", {
        status: "running",
        completedAt: null,
        resultUrls: [],
        checkpoint: undefined,
      }),
    });
    const restored = await loadPersistedTaskHistory();
    expect(restored.noCp.status).toBe("failed");
    expect(restored.noCp.interrupted).toBe(true);
    expect(restored.noCp.checkpoint).toBeUndefined();
    await clearPersistedTaskHistory();
  });

  it("persists checkpoint providerId and credentialFingerprint outside history.json and isolates corrupt checkpoints", async () => {
    await persistTaskHistoryImmediately({
      withFp: makeTask("withFp", {
        status: "running",
        completedAt: null,
        resultUrls: [],
        checkpoint: {
          sdkModelId: "kie-z-image",
          taskId: "remote-fp-1",
          params: { prompt: "p" },
          providerId: "kie",
          credentialFingerprint: "sha256:0123456789abcdef0123456789abcdef",
        },
      }),
      pendingImport: makeTask("pendingImport", {
        status: "completed",
        hasPendingPlacement: true,
        lastPlacedLayerId: null,
      }),
    });

    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const rawIndex = String(
      await ((await folder.getEntry("history.json")) as MemoryFile).read(),
    );
    expect(rawIndex).not.toContain("remote-fp-1");
    expect(rawIndex).not.toContain("sha256:0123456789abcdef");

    const restored = await loadPersistedTaskHistory();
    expect(restored.withFp.checkpoint).toEqual({
      sdkModelId: "kie-z-image",
      taskId: "remote-fp-1",
      params: { prompt: "p" },
      providerId: "kie",
      credentialFingerprint: "sha256:0123456789abcdef0123456789abcdef",
    });
    expect(restored.pendingImport.hasPendingPlacement).toBe(true);
    expect(restored.pendingImport.resultUrls).toEqual(["blob:restored-result"]);

    // Corrupt checkpoint file must be isolated without dropping the task or sibling tasks
    const cpFile = (await folder.getEntry("withFp_checkpoint.json")) as MemoryFile;
    await cpFile.write("{corrupt");
    const recovered = await loadPersistedTaskHistory();
    expect(recovered.withFp.checkpoint).toBeUndefined();
    expect(recovered.pendingImport.status).toBe("completed");
    await clearPersistedTaskHistory();
  });

  it("commits new task checkpoint immediately while an old result download is blocked, and drops stale download after restart or clear (3.1)", async () => {
    let releaseOldDownload: ((response: Response) => void) | undefined;
    const blockedFetch = vi.fn((url: string) => {
      if (url === "https://example.com/slow-old.png") {
        return new Promise<Response>((resolve) => {
          releaseOldDownload = resolve;
        });
      }
      return Promise.resolve(
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );
    });
    vi.stubGlobal("fetch", blockedFetch);

    const oldTask = makeTask("old-slow", {
      resultUrls: ["https://example.com/slow-old.png"],
      currentSelectedUrl: "https://example.com/slow-old.png",
      registrationReference: null,
    });
    // Start non-blocking persist for oldTask; its remote image fetch is now hung.
    await persistTaskHistoryImmediately(
      { [oldTask.taskId]: oldTask },
      { waitForAssets: false },
    );
    expect(releaseOldDownload).toBeTypeOf("function");

    // While oldTask's download is STILL blocked, commit a newly accepted running task checkpoint.
    const newTask = makeTask("new-pending", {
      status: "running",
      completedAt: null,
      resultUrls: [],
      currentSelectedUrl: null,
      registrationReference: null,
      checkpoint: {
        sdkModelId: "kie-z-image",
        taskId: "kie-accepted-99",
        params: {},
        providerId: "kie",
      },
    });
    await persistTaskCheckpointImmediately({
      [oldTask.taskId]: oldTask,
      [newTask.taskId]: newTask,
    });

    // Simulate restart BEFORE releasing the blocked old download!
    const restored = await loadPersistedTaskHistory({ lazyAssets: true });
    expect(restored["new-pending"]).toBeDefined();
    expect(restored["new-pending"].checkpoint).toEqual({
      sdkModelId: "kie-z-image",
      taskId: "kie-accepted-99",
      params: {},
      providerId: "kie",
    });
    expect(restored["old-slow"].resultUrls).toEqual([
      "https://example.com/slow-old.png",
    ]);

    // Now clear history and release the stale old download: it must NOT resurrect old-slow.
    await clearPersistedTaskHistory();
    releaseOldDownload?.(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(dataFolder.entries.size).toBe(0);
  });

  it("prevents a late background download from overwriting a newer result URL for the same task slot (3.1)", async () => {
    let releaseV1: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url === "https://example.com/v1.png") {
          return new Promise<Response>((resolve) => {
            releaseV1 = resolve;
          });
        }
        return Promise.resolve(
          new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x02]), {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
        );
      }),
    );

    const v1Task = makeTask("slot-task", {
      resultUrls: ["https://example.com/v1.png"],
      currentSelectedUrl: "https://example.com/v1.png",
      registrationReference: null,
    });
    await persistTaskHistoryImmediately(
      { [v1Task.taskId]: v1Task },
      { waitForAssets: false },
    );

    // Replace result URL with v2 and commit before v1 finishes downloading.
    const v2Task = makeTask("slot-task", {
      resultUrls: ["https://example.com/v2.png"],
      currentSelectedUrl: "https://example.com/v2.png",
      registrationReference: null,
    });
    await persistTaskHistoryImmediately({ [v2Task.taskId]: v2Task });

    // Now release stale v1 download.
    releaseV1?.(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const rawIndex = JSON.parse(
      String(
        await ((await folder.getEntry("history.json")) as MemoryFile).read(),
      ),
    ) as { tasks: Array<{ results: Array<{ originalUrl: string }> }> };
    expect(rawIndex.tasks[0].results[0].originalUrl).toBe(
      "https://example.com/v2.png",
    );
    await clearPersistedTaskHistory();
  });

  it("handles inline data URLs without remote fetch and never claims unwritten assets are cached when full (3.1)", async () => {
    vi.mocked(fetch).mockClear();
    const inlineTask = makeTask("inline-1", {
      resultUrls: ["data:image/png;base64,iVBORw0KGgo="],
      currentSelectedUrl: "data:image/png;base64,iVBORw0KGgo=",
      registrationReference: null,
    });
    await persistTaskHistoryImmediately({ [inlineTask.taskId]: inlineTask });
    expect(fetch).not.toHaveBeenCalled();

    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const savedFile = (await folder.getEntry("inline-1_result_0.bin")) as MemoryFile;
    vi.spyOn(savedFile, "getMetadata").mockResolvedValue({
      size: 1024 * 1024 * 1024,
    });

    const overflowInline = makeTask("inline-2", {
      resultUrls: ["data:image/png;base64,iVBORw0KGgo="],
      currentSelectedUrl: "data:image/png;base64,iVBORw0KGgo=",
      registrationReference: null,
    });
    await persistTaskHistoryImmediately({
      [inlineTask.taskId]: inlineTask,
      [overflowInline.taskId]: overflowInline,
    });

    expect(useHistoryHealth.getState().issue).toBe("partial");
    const indexJson = JSON.parse(
      String(
        await ((await folder.getEntry("history.json")) as MemoryFile).read(),
      ),
    ) as {
      tasks: Array<{
        task: { taskId: string };
        results: Array<{ fileName?: string }>;
      }>;
    };
    const overflowEntry = indexJson.tasks.find(
      (entry) => entry.task.taskId === "inline-2",
    );
    expect(overflowEntry?.results[0]?.fileName).toBeUndefined();
    await clearPersistedTaskHistory();
  });

  it("safely cleans up unrecognized legacy v1 and v2 dev history folders without crashing (3.1)", async () => {
    const legacyV1 = await dataFolder.createFolder("task-history-v1");
    const oldFile1 = await legacyV1.createFile("history.json");
    await oldFile1.write(JSON.stringify({ version: 1, tasks: [] }));

    const legacyV2 = await dataFolder.createFolder("task-history-v2");
    const oldFile2 = await legacyV2.createFile("history.json");
    await oldFile2.write(JSON.stringify({ version: 2, tasks: [] }));

    const restored = await loadPersistedTaskHistory();
    expect(restored).toEqual({});
    expect(dataFolder.entries.has("task-history-v1")).toBe(false);
    expect(dataFolder.entries.has("task-history-v2")).toBe(false);
    await clearPersistedTaskHistory();
  });

  it("treats an empty PluginData directory as healthy empty history without depending on getEntry error strings", async () => {
    useHistoryHealth.setState({ issue: "restore" });
    const getEntrySpy = vi
      .spyOn(dataFolder, "getEntry")
      .mockRejectedValue(new Error("系统找不到指定的文件。"));

    const restored = await loadPersistedTaskHistory();

    expect(restored).toEqual({});
    expect(useHistoryHealth.getState().issue).toBeNull();
    expect(getEntrySpy).not.toHaveBeenCalled();
  });

  it("distinguishes transient read errors from missing files and refuses to overwrite with empty history (3.1)", async () => {
    const task = makeTask("io-guard");
    await persistTaskHistoryImmediately({ [task.taskId]: task });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    const original = indexFile.content as string;
    vi.spyOn(indexFile, "read").mockRejectedValueOnce(new Error("EACCES busy"));
    const backupFile = folder.entries.get("history.backup.json");
    if (backupFile instanceof MemoryFile) {
      vi.spyOn(backupFile, "read").mockRejectedValueOnce(
        new Error("EACCES busy"),
      );
    }

    await expect(loadPersistedTaskHistory()).rejects.toThrow();
    expect(useHistoryHealth.getState().issue).toBe("restore");
    await persistTaskHistoryImmediately({});
    expect(indexFile.content).toBe(original);
    await clearPersistedTaskHistory();
  });

  it("persists eraseMask as an independent asset outside history.json/checkpoint and preserves it after checkpoint cleanup (3.3)", async () => {
    const eraseMask = {
      width: 2,
      height: 2,
      bounds: { left: 4, top: 8, width: 2, height: 2 },
      documentWidth: 100,
      documentHeight: 80,
      expandPixels: 4,
      data: new Uint8Array([0, 64, 192, 255]),
    };
    const runningErase = makeTask("erase-1", {
      tabType: "erase",
      status: "running",
      completedAt: null,
      resultUrls: [],
      currentSelectedUrl: null,
      registrationReference: null,
      eraseStencilLayerId: 77,
      eraseMask,
      checkpoint: {
        sdkModelId: "fal-bria-eraser",
        taskId: "https://queue.fal.run/fal-ai/bria/eraser/requests/req-9/status",
        params: {},
        providerId: "fal",
      },
    });
    await persistTaskCheckpointImmediately({ [runningErase.taskId]: runningErase });

    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const rawIndex = String(
      await ((await folder.getEntry("history.json")) as MemoryFile).read(),
    );
    const rawCheckpoint = String(
      await (
        (await folder.getEntry("erase-1_checkpoint.json")) as MemoryFile
      ).read(),
    );
    expect(folder.entries.has("erase-1_erase_mask.bin")).toBe(true);
    const parsedIndex = JSON.parse(rawIndex) as {
      tasks: Array<{ eraseMask?: Record<string, unknown> }>;
    };
    expect(parsedIndex.tasks[0]?.eraseMask).toEqual({
      width: 2,
      height: 2,
      bounds: { left: 4, top: 8, width: 2, height: 2 },
      documentWidth: 100,
      documentHeight: 80,
      expandPixels: 4,
      dataFileName: "erase-1_erase_mask.bin",
    });
    expect(parsedIndex.tasks[0]?.eraseMask).not.toHaveProperty("data");
    expect(rawCheckpoint).not.toContain("erase_mask");

    // Lazy restore defers reading the mask file until loadDeferredHistoryAssets.
    const maskFile = (await folder.getEntry(
      "erase-1_erase_mask.bin",
    )) as MemoryFile;
    const maskReadSpy = vi.spyOn(maskFile, "read");
    const lazyRestored = await loadPersistedTaskHistory({ lazyAssets: true });
    expect(lazyRestored["erase-1"].eraseStencilLayerId).toBeNull();
    expect(lazyRestored["erase-1"].eraseMask).toBeNull();
    expect(lazyRestored["erase-1"].checkpoint?.taskId).toContain("req-9");
    expect(maskReadSpy).not.toHaveBeenCalled();

    const loaded = await loadDeferredHistoryAssets("erase-1");
    expect(maskReadSpy).toHaveBeenCalledOnce();
    expect(loaded.eraseMask).toEqual(eraseMask);

    // Completing the task clears checkpoint while keeping erase_mask.bin intact.
    const completedErase = makeTask("erase-1", {
      tabType: "erase",
      status: "completed",
      resultUrls: ["https://example.com/erased.png"],
      currentSelectedUrl: "https://example.com/erased.png",
      registrationReference: null,
      eraseStencilLayerId: null,
      eraseMask: loaded.eraseMask,
      checkpoint: undefined,
    });
    await persistTaskHistoryImmediately({
      [completedErase.taskId]: completedErase,
    });
    // One more commit flushes previous backup reference to checkpoint.
    await persistTaskHistoryImmediately({
      [completedErase.taskId]: completedErase,
    });
    expect(folder.entries.has("erase-1_checkpoint.json")).toBe(false);
    expect(folder.entries.has("erase-1_erase_mask.bin")).toBe(true);

    const restoredCompleted = await loadPersistedTaskHistory();
    expect(restoredCompleted["erase-1"].eraseMask).toEqual(eraseMask);
    expect(restoredCompleted["erase-1"].resultUrls).toEqual([
      "blob:restored-result",
    ]);

    // Corrupting the mask file isolates only eraseMask while preserving resultUrls (still savable) and sibling tasks.
    const liveMaskFile = (await folder.getEntry(
      "erase-1_erase_mask.bin",
    )) as MemoryFile;
    await liveMaskFile.write(new Uint8Array([1]).buffer);
    const afterCorrupt = await loadPersistedTaskHistory();
    expect(afterCorrupt["erase-1"].eraseMask).toBeNull();
    expect(afterCorrupt["erase-1"].resultUrls).toEqual([
      "blob:restored-result",
    ]);
    expect(useHistoryHealth.getState().issue).toBe("partial");
    await clearPersistedTaskHistory();
  });

  it("never claims an unwritten eraseMask was persisted when cache is full (3.3)", async () => {
    await persistTaskHistoryImmediately({
      existing: makeTask("existing", { registrationReference: null }),
    });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const savedImage = (await folder.getEntry(
      "existing_result_0.bin",
    )) as MemoryFile;
    vi.spyOn(savedImage, "getMetadata").mockResolvedValue({
      size: 1024 * 1024 * 1024,
    });

    const fullErase = makeTask("erase-full", {
      tabType: "erase",
      registrationReference: null,
      eraseMask: {
        width: 2,
        height: 2,
        bounds: { left: 0, top: 0, width: 2, height: 2 },
        documentWidth: 100,
        documentHeight: 100,
        expandPixels: 4,
        data: new Uint8Array([255, 255, 255, 255]),
      },
    });
    await persistTaskHistoryImmediately({
      existing: makeTask("existing", { registrationReference: null }),
      [fullErase.taskId]: fullErase,
    });

    expect(useHistoryHealth.getState().issue).toBe("partial");
    const restored = await loadPersistedTaskHistory();
    expect(restored["erase-full"].eraseMask).toBeNull();
    expect(restored["erase-full"].resultUrls).toEqual([
      "https://example.com/result.png",
    ]);
    await clearPersistedTaskHistory();
  });

  it("persists and restores ComfyUI checkpoint engine and comfyui-outputs toolResult cleanly", async () => {
    const comfyCheckpoint = {
      engine: "comfyui" as const,
      sdkModelId: "comfyui:inpaint-v1",
      taskId: "prompt-uuid-123",
      params: {
        baseUrl: "http://127.0.0.1:8188",
        clientId: "henjicc_client_1",
        workflowId: "inpaint-v1",
        outputs: [{ nodeId: "9", role: "edit_result" }],
      },
      providerId: "comfyui",
      credentialFingerprint: "fp-123",
    };

    const comfyToolResult = {
      kind: "comfyui-outputs" as const,
      workflowId: "inpaint-v1",
      workflowName: "Inpaint V1",
      source: { documentId: 1, width: 1024, height: 1024 },
      cropPlan: {
        documentWidth: 1024,
        documentHeight: 1024,
        selectionBounds: {
          left: 100,
          top: 100,
          right: 400,
          bottom: 400,
          width: 300,
          height: 300,
        },
        cropBounds: {
          left: 0,
          top: 0,
          right: 512,
          bottom: 512,
          width: 512,
          height: 512,
        },
        modelInputSize: { width: 512, height: 512 },
        featherRadius: 12,
        maskExpandPixels: 0,
      },
      outputs: [
        {
          nodeId: "9",
          resultIndex: 0,
          role: "edit_result" as const,
          layerName: "Inpaint",
          remoteFile: {
            filename: "out_0001.png",
            subfolder: "",
            type: "temp" as const,
          },
        },
      ],
    };

    await persistTaskHistoryImmediately({
      comfyRunning: makeTask("comfyRunning", {
        status: "running",
        completedAt: null,
        resultUrls: [],
        registrationReference: null,
        checkpoint: comfyCheckpoint,
      }),
      comfyDone: makeTask("comfyDone", {
        status: "completed",
        registrationReference: null,
        toolResult: comfyToolResult,
      }),
    });

    const restored = await loadPersistedTaskHistory();
    expect(restored.comfyRunning.checkpoint).toEqual(comfyCheckpoint);
    expect(restored.comfyRunning.interrupted).toBe(true);
    expect(restored.comfyDone.toolResult).toEqual(comfyToolResult);

    // Invalid checkpoint.engine must be rejected rather than silently coerced.
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const cpFile = (await folder.getEntry(
      "comfyRunning_checkpoint.json",
    )) as MemoryFile;
    cpFile.content = JSON.stringify({
      ...comfyCheckpoint,
      engine: "invalid-engine",
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restoredWithBadEngine = await loadPersistedTaskHistory();
    expect(restoredWithBadEngine.comfyRunning.checkpoint).toBeUndefined();
    expect(useHistoryHealth.getState().issue).toBe("partial");
    warnSpy.mockRestore();

    await clearPersistedTaskHistory();
  });

  it("prefers magic-byte MIME over mislabeled Content-Type and falls back to originalUrl when a cached .bin is all-zeroes", async () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(jpegBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      ),
    );
    const task = makeTask("mislabeled-task", {
      resultUrls: ["https://result.example/mislabeled.png"],
      currentSelectedUrl: "https://result.example/mislabeled.png",
      registrationReference: null,
    });
    await persistTaskHistoryImmediately({ [task.taskId]: task });

    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    const saved = JSON.parse(String(indexFile.content));
    expect(saved.tasks[0].results[0].mimeType).toBe("image/jpeg");

    // Simulate a poisoned all-zero cached `.bin` written before the stream fix:
    // restoring must invalidate the poisoned asset and fall back to originalUrl.
    const binFile = (await folder.getEntry(
      "mislabeled-task_result_0.bin",
    )) as MemoryFile;
    binFile.content = new ArrayBuffer(64);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restored = await loadPersistedTaskHistory();
    expect(restored[task.taskId].resultUrls).toEqual([
      "https://result.example/mislabeled.png",
    ]);
    warnSpy.mockRestore();

    await clearPersistedTaskHistory();
  });

  it("persists selectionMask and referenceImages as independent .bin assets without leaking base64 into history.json, lazily hydrates them, and cleans them up on GC", async () => {
    const refPngBytes = encodePng(
      new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]),
      2,
      2,
      3,
    );
    const refDataUrl = uint8ArrayToDataUrl(refPngBytes, "image/png");
    const selMaskData = new Uint8Array([0, 64, 192, 255]);
    const selBounds = {
      left: 10,
      top: 20,
      right: 12,
      bottom: 22,
      width: 2,
      height: 2,
    };

    const task = makeTask("restore-assets-task", {
      registrationReference: null,
      hadUserSelection: true,
      originalSelectionBounds: selBounds,
      includeFullCanvasRef: true,
      followSelection: false,
      selectionMask: {
        width: 2,
        height: 2,
        bounds: selBounds,
        data: selMaskData,
      },
      referenceImages: [
        {
          url: refDataUrl,
          name: "Layer Ref",
          layerId: 12,
          artboardId: 3,
          artboardDocumentId: 1,
        },
      ],
    });

    await persistTaskHistoryImmediately({ [task.taskId]: task });

    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    const indexText = String(indexFile.content);
    // Must never embed base64 reference data inside history.json
    expect(indexText).not.toContain("data:image/png;base64");
    expect(folder.entries.has("restore-assets-task_sel_mask.bin")).toBe(true);
    expect(folder.entries.has("restore-assets-task_ref_0.bin")).toBe(true);

    // Lazy startup restore keeps heavy selectionMask & referenceImages deferred
    const lazyRestored = await loadPersistedTaskHistory({ lazyAssets: true });
    expect(lazyRestored[task.taskId].attachCanvas).toBe(true);
    expect(lazyRestored[task.taskId].hadUserSelection).toBe(true);
    expect(lazyRestored[task.taskId].includeFullCanvasRef).toBe(true);
    expect(lazyRestored[task.taskId].followSelection).toBe(false);
    expect(lazyRestored[task.taskId].originalSelectionBounds).toEqual(selBounds);
    expect(lazyRestored[task.taskId].selectionMask).toBeNull();
    expect(lazyRestored[task.taskId].referenceImages).toBeUndefined();

    // Deferred hydration restores exact selectionMask bytes and referenceImages metadata
    const hydrated = await loadDeferredHistoryAssets(task.taskId);
    expect(hydrated.selectionMask?.data).toEqual(selMaskData);
    expect(hydrated.selectionMask?.bounds).toEqual(selBounds);
    expect(hydrated.referenceImages).toEqual([
      {
        url: "blob:restored-result",
        name: "Layer Ref",
        layerId: 12,
        artboardId: 3,
        artboardDocumentId: 1,
      },
    ]);

    // Clearing the task triggers GC after backup rotation, removing both .bin assets
    await persistTaskHistoryImmediately({});
    await persistTaskHistoryImmediately({});
    expect(folder.entries.has("restore-assets-task_sel_mask.bin")).toBe(false);
    expect(folder.entries.has("restore-assets-task_ref_0.bin")).toBe(false);

    await clearPersistedTaskHistory();
  });

  it("persists and restores targetCount and failedSubtasks while ignoring missing/invalid legacy values and omitting runtime autoPlacedFirst", async () => {
    const batchTask = makeTask("batch-persist", {
      registrationReference: null,
      targetCount: 6,
      failedSubtasks: 2,
      autoPlacedFirst: true,
    });
    const legacyTask = makeTask("legacy-no-batch", {
      registrationReference: null,
    });

    await persistTaskHistoryImmediately({
      [batchTask.taskId]: batchTask,
      [legacyTask.taskId]: legacyTask,
    });

    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    const rawText = String(indexFile.content);
    expect(rawText).not.toContain("autoPlacedFirst");

    const restored = await loadPersistedTaskHistory();
    expect(restored["batch-persist"].targetCount).toBe(6);
    expect(restored["batch-persist"].failedSubtasks).toBe(2);
    expect(restored["batch-persist"].autoPlacedFirst).toBe(false);
    expect(restored["legacy-no-batch"].targetCount).toBeUndefined();
    expect(restored["legacy-no-batch"].failedSubtasks).toBeUndefined();

    // Corrupt batch numeric fields in history.json are safely ignored rather than failing restore.
    const parsed = JSON.parse(rawText) as {
      tasks: Array<{ task: Record<string, unknown> }>;
    };
    const batchEntry = parsed.tasks.find(
      (entry) => entry.task.taskId === "batch-persist",
    );
    if (batchEntry) {
      batchEntry.task.targetCount = -3;
      batchEntry.task.failedSubtasks = "bad";
    }
    indexFile.content = JSON.stringify(parsed);

    const sanitized = await loadPersistedTaskHistory();
    expect(sanitized["batch-persist"].targetCount).toBeUndefined();
    expect(sanitized["batch-persist"].failedSubtasks).toBeUndefined();

    await clearPersistedTaskHistory();
  });

  it("self-heals layer-decomposition cache files whose actual dimensions diverge from declared stack metadata", async () => {
    const png1x1 = encodePng(new Uint8Array([255, 0, 0, 255]), 1, 1, 4);
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(png1x1.slice().buffer, {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
        ),
      ),
    );
    const task = makeTask("decomp-self-heal", {
      tabType: "layer-decomposition",
      registrationReference: null,
      resultUrls: [
        "https://example.com/layer-0.png",
        "https://example.com/layer-1.png",
      ],
      toolResult: {
        kind: "layer-decomposition",
        source: {
          documentId: 1,
          width: 1280,
          height: 1460,
          inputWidth: 1280,
          inputHeight: 1460,
        },
        stack: {
          version: 1,
          kind: "layer-stack",
          primary: {
            version: 1,
            sourceOutputIndex: 0,
            zIndex: 0,
            role: "base",
            name: "底图",
            url: "https://example.com/layer-0.png",
            width: 1,
            height: 1,
            format: "png",
          },
          outputs: [
            {
              version: 1,
              sourceOutputIndex: 0,
              zIndex: 0,
              role: "base",
              name: "底图",
              url: "https://example.com/layer-0.png",
              width: 1,
              height: 1,
              format: "png",
            },
            {
              version: 1,
              sourceOutputIndex: 1,
              zIndex: 1,
              role: "content",
              name: "前景",
              url: "https://example.com/layer-1.png",
              width: 240,
              height: 320,
              format: "png",
            },
          ],
          metadata: {
            colorSpace: "srgb",
            alphaMode: "straight",
            compositeOperation: "source-over",
            order: "bottom-to-top",
          },
        },
      },
    });

    await persistTaskHistoryImmediately({ [task.taskId]: task });
    const folder = (await dataFolder.getEntry(
      HISTORY_FOLDER_NAME,
    )) as MemoryFolder;
    expect(folder.entries.has("decomp-self-heal_result_0.bin")).toBe(true);
    expect(folder.entries.has("decomp-self-heal_result_1.bin")).toBe(true);

    // Lazy restore followed by deferred hydration detects that result_1.bin is 1x1 != 240x320,
    // deletes the corrupt cache file, and falls back to the real remote URL.
    await loadPersistedTaskHistory({ lazyAssets: true });
    const hydrated = await loadDeferredHistoryAssets(task.taskId);
    expect(hydrated.repaired).toBe(true);
    expect(hydrated.resultUrls[0]).toBe("blob:restored-result");
    expect(hydrated.resultUrls[1]).toBe("https://example.com/layer-1.png");
    expect(folder.entries.has("decomp-self-heal_result_0.bin")).toBe(true);
    expect(folder.entries.has("decomp-self-heal_result_1.bin")).toBe(false);

    await clearPersistedTaskHistory();
  });
});
