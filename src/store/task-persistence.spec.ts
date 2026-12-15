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
  loadPersistedTaskHistory,
  loadDeferredHistoryAssets,
  persistTaskHistoryImmediately,
  scheduleTaskHistoryPersistence,
  selectPersistableTaskHistory,
} from "./task-persistence";

function makeTask(taskId: string, patch: Partial<Task> = {}): Task {
  return {
    taskId,
    documentId: 1,
    documentName: "Document.psd",
    tabType: "edit",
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
      "task-history-v1",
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
      "task-history-v1",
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
      "task-history-v1",
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    indexFile.content = "{not valid json";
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
      "task-history-v1",
    )) as MemoryFolder;
    const indexFile = (await folder.getEntry("history.json")) as MemoryFile;
    vi.spyOn(indexFile, "delete").mockRejectedValueOnce(
      new Error("delete denied"),
    );

    await expect(clearPersistedTaskHistory()).rejects.toThrow("delete denied");
    expect(dataFolder.entries.get("task-history-v1")).toBe(folder);
    expect(folder.entries.get("history.json")).toBe(indexFile);

    await clearPersistedTaskHistory();
  });

  it("recovers the last valid index and its assets after a torn write", async () => {
    const old = makeTask("previous");
    await persistTaskHistoryImmediately({ previous: old });
    const folder = (await dataFolder.getEntry(
      "task-history-v1",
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
      "task-history-v1",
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
      "task-history-v1",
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
      "task-history-v1",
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
      "task-history-v1",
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
});
