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
}));

import {
  clearPersistedTaskHistory,
  loadPersistedTaskHistory,
  persistTaskHistoryImmediately,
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
    photometricAdjustmentLayerIds: [100],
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

  it("keeps only terminal tasks within the configured retention window", () => {
    const now = Date.now();
    const tasks = {
      recent: makeTask("recent", { completedAt: now - 30 * 60 * 1000 }),
      expired: makeTask("expired", { completedAt: now - 2 * 60 * 60 * 1000 }),
      running: makeTask("running", { status: "running", completedAt: null }),
    };

    expect(Object.keys(selectPersistableTaskHistory(tasks, 1, now))).toEqual([
      "recent",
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
    expect(restored[task.taskId].photometricAdjustmentLayerIds).toEqual([]);

    await clearPersistedTaskHistory();
    expect(dataFolder.entries.size).toBe(0);
  });
});
