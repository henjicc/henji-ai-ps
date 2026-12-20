import { describe, expect, it } from "vitest";
import { buildMentionSuggestions } from "./suggestions";
import type { PromptLayerSuggestionItem, PromptReferenceItem } from "./types";

const LAYERS: PromptLayerSuggestionItem[] = [
  { layerId: 10, name: "Snipaste_2022-11-08_14-25-32", depth: 0 },
  { layerId: 2, name: "背景", depth: 0 },
];

describe("buildMentionSuggestions", () => {
  it("excludes Photoshop layers that are already added as reference images", () => {
    const refs: PromptReferenceItem[] = [
      {
        resourceId: "__canvas_selection__",
        label: "图1",
        meta: "当前画布",
        kind: "canvas",
      },
      {
        resourceId: "ref_1",
        label: "图2",
        meta: "Snipaste_2022-11-08_14-25-32",
        sourceLayerId: 10,
        kind: "image",
      },
    ];

    const entries = buildMentionSuggestions({
      query: "",
      references: refs,
      layers: LAYERS,
      canImportLayers: true,
    });

    expect(
      entries.map((e) =>
        e.kind === "reference"
          ? `ref:${e.item.label}`
          : e.kind === "attach-canvas"
            ? `attach:${e.action.label}`
            : `layer:${e.layer.layerId}`,
      ),
    ).toEqual(["ref:图1", "ref:图2", "layer:2"]);
  });

  it("still matches imported layers via reference meta when searching by layer name", () => {
    const refs: PromptReferenceItem[] = [
      {
        resourceId: "ref_1",
        label: "图2",
        meta: "Snipaste_2022-11-08_14-25-32",
        sourceLayerId: 10,
        kind: "image",
      },
    ];

    const entries = buildMentionSuggestions({
      query: "snipaste",
      references: refs,
      layers: LAYERS,
      canImportLayers: true,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "reference",
      item: { resourceId: "ref_1", label: "图2" },
    });
  });

  it("restores a layer to the Photoshop layer list once removed from references", () => {
    const refs: PromptReferenceItem[] = [
      {
        resourceId: "__canvas_selection__",
        label: "图1",
        meta: "当前画布",
        kind: "canvas",
      },
    ];

    const entries = buildMentionSuggestions({
      query: "",
      references: refs,
      layers: LAYERS,
      canImportLayers: true,
    });

    expect(
      entries
        .filter((e) => e.kind === "layer")
        .map((e) => (e.kind === "layer" ? e.layer.layerId : -1)),
    ).toEqual([10, 2]);
  });

  it("hides unadded Photoshop layers when canImportLayers is false", () => {
    const refs: PromptReferenceItem[] = [
      { resourceId: "ref_1", label: "图1", kind: "image" },
    ];

    const entries = buildMentionSuggestions({
      query: "",
      references: refs,
      layers: LAYERS,
      canImportLayers: false,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("reference");
  });

  it("prepends attachCanvasAction at the top and filters it by query", () => {
    const refs: PromptReferenceItem[] = [
      { resourceId: "ref_1", label: "图1", kind: "image" },
    ];
    const action = { label: "当前选区", meta: "@图1" };

    const allEntries = buildMentionSuggestions({
      query: "",
      references: refs,
      layers: LAYERS,
      canImportLayers: false,
      attachCanvasAction: action,
    });
    expect(allEntries.map((e) => e.kind)).toEqual([
      "attach-canvas",
      "reference",
    ]);

    const filteredByLabel = buildMentionSuggestions({
      query: "选区",
      references: refs,
      layers: LAYERS,
      canImportLayers: false,
      attachCanvasAction: action,
    });
    expect(filteredByLabel).toEqual([{ kind: "attach-canvas", action }]);

    const filteredMiss = buildMentionSuggestions({
      query: "nomatch",
      references: refs,
      layers: LAYERS,
      canImportLayers: false,
      attachCanvasAction: action,
    });
    expect(filteredMiss).toEqual([]);
  });
});
