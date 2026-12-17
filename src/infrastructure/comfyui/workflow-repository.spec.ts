import { describe, expect, it } from "vitest";

import { analyzeComfyApiPrompt } from "./graph-analyzer";
import {
  COMFY_WORKFLOWS_BACKUP_NAME,
  COMFY_WORKFLOWS_FILE_NAME,
  ComfyWorkflowRepository,
  createMemoryWorkflowFileStorage,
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
