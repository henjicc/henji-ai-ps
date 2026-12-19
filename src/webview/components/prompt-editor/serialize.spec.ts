import { describe, expect, it } from "vitest";
import {
  plainTextToTiptapDoc,
  serializePromptForModel,
  serializePromptWithMentions,
} from "./serialize";
import type { PromptReferenceItem } from "./types";

describe("prompt-editor serializer", () => {
  it("serializes inline media references with smart boundary spacing and live reordered labels", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "把" },
            {
              type: "mediaReference",
              attrs: { resourceId: "canvas", fallbackLabel: "图1", kind: "canvas" },
            },
            { type: "text", text: "里的衣服换成" },
            {
              type: "mediaReference",
              attrs: { resourceId: "ref_b", fallbackLabel: "图3", kind: "image" },
            },
            { type: "text", text: "，保留光影" },
          ],
        },
      ],
    };

    // Simulate user dragging ref_b from slot 3 into slot 2:
    const labelMap: Record<string, string> = {
      canvas: "图1",
      ref_b: "图2",
    };

    const result = serializePromptForModel(
      doc,
      (id, fallback) => labelMap[id] ?? fallback,
    );
    expect(result).toBe("把 图1 里的衣服换成 图2，保留光影");
  });

  it("falls back to stored label when a referenced image was deleted", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Use " },
            {
              type: "mediaReference",
              attrs: { resourceId: "deleted_id", fallbackLabel: "Image 2", kind: "image" },
            },
            { type: "text", text: " style." },
          ],
        },
      ],
    };

    expect(serializePromptForModel(doc, (_id, fallback) => fallback)).toBe(
      "Use Image 2 style.",
    );
  });

  it("parses plain text with @labels back into structured mediaReference nodes", () => {
    const refs: PromptReferenceItem[] = [
      { resourceId: "canvas", label: "图1", kind: "canvas" },
      { resourceId: "ref_1", label: "图2", kind: "image" },
    ];
    const doc = plainTextToTiptapDoc("把@图1换成@图2\n保持构图", refs);
    expect(doc.content).toHaveLength(2);
    expect(doc.content?.[0].content).toEqual([
      { type: "text", text: "把" },
      {
        type: "mediaReference",
        attrs: { resourceId: "canvas", fallbackLabel: "图1", kind: "canvas" },
      },
      { type: "text", text: "换成" },
      {
        type: "mediaReference",
        attrs: { resourceId: "ref_1", fallbackLabel: "图2", kind: "image" },
      },
    ]);
    expect(doc.content?.[1].content).toEqual([
      { type: "text", text: "保持构图" },
    ]);
  });

  it("preserves @label mention tokens for prompt optimization and round-trips cleanly", () => {
    const refs: PromptReferenceItem[] = [
      { resourceId: "canvas", label: "图1", kind: "canvas" },
      { resourceId: "ref_1", label: "图2", kind: "image" },
    ];
    const originalDoc = plainTextToTiptapDoc(
      "把 @图1 的夹克换成 @图2 的大衣",
      refs,
    );
    const withMentions = serializePromptWithMentions(
      originalDoc,
      (id, fallback) => refs.find((r) => r.resourceId === id)?.label ?? fallback,
    );
    expect(withMentions).toBe("把 @图1 的夹克换成 @图2 的大衣");

    const restoredDoc = plainTextToTiptapDoc(withMentions, refs);
    expect(
      serializePromptForModel(
        restoredDoc,
        (id, fallback) =>
          refs.find((r) => r.resourceId === id)?.label ?? fallback,
      ),
    ).toBe("把 图1 的夹克换成 图2 的大衣");
  });
});
