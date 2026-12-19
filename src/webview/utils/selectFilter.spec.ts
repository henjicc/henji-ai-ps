import { describe, expect, it } from "vitest";
import {
  collectOptionGroups,
  filterSelectOptions,
  packGroupPillsToRows,
  reconcileGroupFilterOnValueChange,
  resolveEffectiveGroupKey,
  type SelectFilterOption,
} from "./selectFilter";

const OPTIONS: SelectFilterOption[] = [
  { value: "apimart-gpt", label: "GPT Image 2.6", group: "APIMart", groupKey: "apimart" },
  { value: "kie-nb3", label: "Nano Banana 3", group: "KIE", groupKey: "kie" },
  { value: "bailian-qwen", label: "Qwen Image 3.0", group: "阿里云百炼", groupKey: "bailian" },
  { value: "bailian-wan", label: "Wan 2.7", group: "阿里云百炼", groupKey: "bailian" },
  { value: "fal-flux", label: "Flux 2 Pro", group: "fal", groupKey: "fal" },
];

describe("selectFilter", () => {
  it("deduplicates groups by canonical groupKey in stable order", () => {
    expect(collectOptionGroups(OPTIONS)).toEqual([
      { key: "apimart", label: "APIMart" },
      { key: "kie", label: "KIE" },
      { key: "bailian", label: "阿里云百炼" },
      { key: "fal", label: "fal" },
    ]);
  });

  it("preserves active group when still available and falls back to All when removed", () => {
    const groups = collectOptionGroups(OPTIONS);
    expect(resolveEffectiveGroupKey("fal", groups)).toBe("fal");
    expect(resolveEffectiveGroupKey("", groups)).toBe("");
    expect(resolveEffectiveGroupKey("grsai", groups)).toBe("");
  });

  it("keeps chosen group when selecting within it, and follows external value changes outside it", () => {
    const falModel = OPTIONS[4];
    const kieModel = OPTIONS[1];
    // Selecting within active group keeps the same filter
    expect(reconcileGroupFilterOnValueChange("fal", falModel)).toBe("fal");
    // Selecting while on All ("") stays on All ("")
    expect(reconcileGroupFilterOnValueChange("", falModel)).toBe("");
    // External switch from fal -> kie aligns filter to kie so selected item stays visible
    expect(reconcileGroupFilterOnValueChange("fal", kieModel)).toBe("kie");
  });

  it("filters by both active group and search query", () => {
    expect(filterSelectOptions(OPTIONS, "bailian", "").map((o) => o.value)).toEqual([
      "bailian-qwen",
      "bailian-wan",
    ]);
    expect(filterSelectOptions(OPTIONS, "bailian", "wan").map((o) => o.value)).toEqual([
      "bailian-wan",
    ]);
    expect(filterSelectOptions(OPTIONS, "", "flux").map((o) => o.value)).toEqual([
      "fal-flux",
    ]);
  });

  it("packs group filter pills to fill trailing row gaps while preserving order when items fit", () => {
    const pills = [
      { key: "apimart", width: 58 },
      { key: "kie", width: 34 },
      { key: "volcengine", width: 58 },
      { key: "bailian", width: 69 },
      { key: "fal", width: 28 },
      { key: "grsai", width: 42 },
      { key: "comfyui", width: 58 },
    ];

    // Wide enough for bailian on row 1 -> keeps 100% canonical order
    expect(packGroupPillsToRows(38, pills, 280, 4)).toEqual([
      "apimart",
      "kie",
      "volcengine",
      "bailian",
      "fal",
      "grsai",
      "comfyui",
    ]);

    // Narrower row where bailian (69px) misses the 64px tail gap -> pulls fal (28px) into row 1
    expect(packGroupPillsToRows(38, pills, 264, 4)).toEqual([
      "apimart",
      "kie",
      "volcengine",
      "fal",
      "bailian",
      "grsai",
      "comfyui",
    ]);

    // Single oversized pill terminates cleanly without infinite loop
    expect(
      packGroupPillsToRows(
        40,
        [
          { key: "huge", width: 200 },
          { key: "tiny", width: 30 },
        ],
        100,
        4,
      ),
    ).toEqual(["tiny", "huge"]);
  });
});
