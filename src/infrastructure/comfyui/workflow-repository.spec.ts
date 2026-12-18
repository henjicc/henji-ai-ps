import { afterEach, describe, expect, it, vi } from "vitest";

import { uxp } from "../../globals";
import { analyzeComfyApiPrompt } from "./graph-analyzer";
import {
  COMFY_WORKFLOWS_BACKUP_NAME,
  COMFY_WORKFLOWS_FILE_NAME,
  COMFY_WORKFLOWS_FOLDER_NAME,
  ComfyWorkflowRepository,
  createMemoryWorkflowFileStorage,
  createUxpWorkflowFileStorage,
} from "./workflow-repository";

function makePkg(id: string, name: string) {
  return analyzeComfyApiPrompt(
    {
      "1": { class_type: "CLIPTextEncode", inputs: { text: "hello" } },
      "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
    },
    { id, name, updatedAt: "2026-01-01T00:00:00.000Z" },
  );
}

describe("ComfyWorkflowRepository", () => {
  it("persists imported/synced workflows, writes backups atomically, and updates visibility", async () => {
    const storage = createMemoryWorkflowFileStorage();
    const repo = new ComfyWorkflowRepository({
      storage,
      now: () => "2026-01-02T00:00:00.000Z",
    });

    const pkg1 = makePkg("wf_local", "Local Workflow");
    const pkg2 = makePkg("wf_remote", "Remote Workflow");

    await repo.upsert(pkg1, { source: "imported" });
    await repo.upsert(pkg2, { source: "synced" });

    const files = storage.snapshotFiles();
    expect(files[COMFY_WORKFLOWS_FILE_NAME]).toBeDefined();
    expect(files[COMFY_WORKFLOWS_BACKUP_NAME]).toBeDefined();

    await repo.setVisibility("wf_local", { hidden: true, enabled: false });
    const loaded = await repo.get("wf_local");
    expect(loaded).toMatchObject({
      enabled: false,
      hidden: true,
      source: "imported",
    });

    // Pruning stale synced workflows MUST preserve user-imported workflows!
    const pkg3 = makePkg("wf_remote_new", "Remote New");
    const afterSync = await repo.upsertMany([pkg3], {
      source: "synced",
      pruneMissingSynced: true,
    });
    expect(afterSync.map((r) => r.pkg.id).sort()).toEqual([
      "wf_local",
      "wf_remote_new",
    ]);
  });

  it("recovers automatically from workflows.backup.json when primary workflows.json is corrupted", async () => {
    const pkg = makePkg("wf_safe", "Saved Safely");
    const storage = createMemoryWorkflowFileStorage({
      [COMFY_WORKFLOWS_FILE_NAME]: "{corrupt json",
      [COMFY_WORKFLOWS_BACKUP_NAME]: JSON.stringify({
        schemaVersion: 1,
        savedAt: "2026-01-01T00:00:00.000Z",
        records: [
          {
            pkg,
            enabled: true,
            hidden: false,
            source: "imported",
            importedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    });

    const repo = new ComfyWorkflowRepository({ storage });
    const result = await repo.load();
    expect(result.recoveredFromBackup).toBe(true);
    expect(result.records).toHaveLength(1);
    expect(result.records[0].pkg.id).toBe("wf_safe");
  });

  it("preserves valid user-imported workflows when another record is partially malformed", async () => {
    const validPkg = makePkg("wf_good", "Good Workflow");
    const storage = createMemoryWorkflowFileStorage({
      [COMFY_WORKFLOWS_FILE_NAME]: JSON.stringify({
        schemaVersion: 1,
        savedAt: "2026-01-01T00:00:00.000Z",
        records: [
          {
            pkg: validPkg,
            enabled: true,
            hidden: false,
            source: "imported",
            importedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            pkg: { schemaVersion: 1, id: "broken", name: "Broken", prompt: null },
            enabled: true,
            hidden: false,
            source: "synced",
            importedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    });

    const repo = new ComfyWorkflowRepository({ storage });
    const result = await repo.load();
    expect(result.records.map((r) => r.pkg.id)).toEqual(["wf_good"]);
    expect(result.skippedInvalidCount).toBe(1);
  });

  it("refuses to silently wipe corrupted primary store when no backup exists", async () => {
    const storage = createMemoryWorkflowFileStorage({
      [COMFY_WORKFLOWS_FILE_NAME]: "not-json",
    });
    const repo = new ComfyWorkflowRepository({ storage });
    await expect(repo.load()).rejects.toThrow(/corrupted/i);
  });
});

describe("createUxpWorkflowFileStorage", () => {
  const originalStorage = uxp.storage;

  afterEach(() => {
    uxp.storage = originalStorage;
  });

  it("enumerates entries on first launch without throwing UXP missing-entry errors and creates the folder on first write", async () => {
    const files = new Map<string, string>();
    let subFolderCreated = false;

    const subFolder = {
      name: COMFY_WORKFLOWS_FOLDER_NAME,
      isFile: false,
      isFolder: true,
      async getEntries() {
        return Array.from(files.keys()).map((name) => ({
          name,
          isFile: true,
          isFolder: false,
          async read() {
            return files.get(name) ?? "";
          },
          async write(data: string) {
            files.set(name, data);
            return data.length;
          },
        }));
      },
      async getEntry(name: string) {
        throw new Error(`Could not find an entry of 'plugin-data:/${COMFY_WORKFLOWS_FOLDER_NAME}/${name}'`);
      },
      async createFile(name: string) {
        return {
          name,
          isFile: true,
          isFolder: false,
          async read() {
            return files.get(name) ?? "";
          },
          async write(data: string) {
            files.set(name, data);
            return data.length;
          },
        };
      },
      async createFolder() {
        throw new Error("Unexpected nested folder creation");
      },
    };

    const getEntrySpy = vi.fn(async (name: string) => {
      throw new Error(`Could not find an entry of 'plugin-data:/${name}'`);
    });

    const dataFolder = {
      name: "plugin-data",
      isFile: false,
      isFolder: true,
      getEntry: getEntrySpy,
      async getEntries() {
        return subFolderCreated ? [subFolder] : [];
      },
      async createFolder(name: string) {
        expect(name).toBe(COMFY_WORKFLOWS_FOLDER_NAME);
        subFolderCreated = true;
        return subFolder;
      },
      async createFile() {
        throw new Error("Unexpected root file creation");
      },
    };

    uxp.storage = {
      localFileSystem: {
        async getDataFolder() {
          return dataFolder;
        },
      },
      formats: { utf8: Symbol("utf8") },
    } as unknown as typeof uxp.storage;

    const repo = new ComfyWorkflowRepository({
      storage: createUxpWorkflowFileStorage(),
      now: () => "2026-01-02T00:00:00.000Z",
    });

    // Fresh plugin-data folder should load cleanly as empty without calling getEntry().
    const initial = await repo.load();
    expect(initial.records).toEqual([]);
    expect(getEntrySpy).not.toHaveBeenCalled();

    // First upsert should auto-create the folder and persist workflows.json.
    await repo.upsert(makePkg("wf_first", "First Workflow"), { source: "imported" });
    expect(subFolderCreated).toBe(true);
    const reloaded = await repo.list();
    expect(reloaded.map((r) => r.pkg.id)).toEqual(["wf_first"]);
  });

  it("handles UXP 'Could not find an entry' and localized errors when falling back to getEntry()", async () => {
    const files = new Map<string, string>();
    let subFolderCreated = false;

    const subFolder = {
      name: COMFY_WORKFLOWS_FOLDER_NAME,
      isFile: false,
      isFolder: true,
      async getEntry(name: string) {
        if (!files.has(name)) {
          throw new Error("系统找不到指定的文件");
        }
        return {
          name,
          isFile: true,
          isFolder: false,
          async read() {
            return files.get(name) ?? "";
          },
          async write(data: string) {
            files.set(name, data);
            return data.length;
          },
        };
      },
      async createFile(name: string) {
        return {
          name,
          isFile: true,
          isFolder: false,
          async read() {
            return files.get(name) ?? "";
          },
          async write(data: string) {
            files.set(name, data);
            return data.length;
          },
        };
      },
      async createFolder() {
        throw new Error("Unexpected nested folder creation");
      },
    };

    const dataFolder = {
      name: "plugin-data",
      isFile: false,
      isFolder: true,
      async getEntry(name: string) {
        if (!subFolderCreated || name !== COMFY_WORKFLOWS_FOLDER_NAME) {
          throw new Error(`Could not find an entry of 'plugin-data:/${name}'`);
        }
        return subFolder;
      },
      async createFolder(name: string) {
        expect(name).toBe(COMFY_WORKFLOWS_FOLDER_NAME);
        subFolderCreated = true;
        return subFolder;
      },
      async createFile() {
        throw new Error("Unexpected root file creation");
      },
    };

    uxp.storage = {
      localFileSystem: {
        async getDataFolder() {
          return dataFolder;
        },
      },
      formats: { utf8: Symbol("utf8") },
    } as unknown as typeof uxp.storage;

    const repo = new ComfyWorkflowRepository({
      storage: createUxpWorkflowFileStorage(),
      now: () => "2026-01-02T00:00:00.000Z",
    });

    expect((await repo.load()).records).toEqual([]);
    await repo.upsert(makePkg("wf_fallback", "Fallback Workflow"), { source: "synced" });
    expect((await repo.list()).map((r) => r.pkg.id)).toEqual(["wf_fallback"]);
  });

  it("persists modelOverrides and preserves them across synced upsertMany updates", async () => {
    const storage = createMemoryWorkflowFileStorage();
    const repo = new ComfyWorkflowRepository({
      storage,
      now: () => "2026-01-03T00:00:00.000Z",
    });

    await repo.upsert(makePkg("wf_sync_1", "Krea2 Flow"), { source: "synced" });
    await repo.setModelOverrides("wf_sync_1", {
      "UNETLoader::unet_name::krea2_turbo_int8_convrot.safetensors":
        "krea2_turbo_fp8_e4m3fn.safetensors",
    });

    const updatedPkg = {
      ...makePkg("wf_sync_1", "Krea2 Flow v2"),
      revision: 2,
      contentHash: "hash_rev2",
    };
    const afterSync = await repo.upsertMany([updatedPkg], {
      source: "synced",
      pruneMissingSynced: true,
    });
    expect(afterSync[0].pkg.revision).toBe(2);
    expect(afterSync[0].modelOverrides).toEqual({
      "UNETLoader::unet_name::krea2_turbo_int8_convrot.safetensors":
        "krea2_turbo_fp8_e4m3fn.safetensors",
    });
  });
});
