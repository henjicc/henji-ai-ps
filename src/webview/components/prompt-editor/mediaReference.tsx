import { useSyncExternalStore } from "react";
import { Node, mergeAttributes } from "@tiptap/core";
import {
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from "@tiptap/react";
import Suggestion, { type SuggestionOptions } from "@tiptap/suggestion";
import { Crop, Image as ImageIcon } from "lucide-react";
import type { PromptReferenceRegistry } from "./registry";
import type { PromptSuggestionEntry } from "./types";

/**
 * Zero-width space outside the non-editable chip wrapper so Chromium anchors
 * the adjacent text caret to normal line height instead of stretching it.
 */
const CARET_ANCHOR = "\u200B";

interface MediaReferenceOptions {
  registry: PromptReferenceRegistry;
  suggestion: Omit<
    SuggestionOptions<PromptSuggestionEntry, PromptSuggestionEntry>,
    "editor"
  >;
}

function MediaReferenceNodeView({ node, extension, selected }: NodeViewProps) {
  const { registry } = extension.options as MediaReferenceOptions;
  useSyncExternalStore(registry.subscribe, registry.getSnapshot);

  const resourceId =
    typeof node.attrs.resourceId === "string" ? node.attrs.resourceId : "";
  const fallbackLabel =
    typeof node.attrs.fallbackLabel === "string"
      ? node.attrs.fallbackLabel
      : "?";
  const kind = node.attrs.kind === "canvas" ? "canvas" : "image";

  const resolved = registry.resolve(resourceId);
  const label = resolved?.label ?? fallbackLabel;
  const isMissing = !resolved;

  return (
    <>
      <NodeViewWrapper
        as="span"
        className={`ps-prompt-chip${selected ? " selected" : ""}${isMissing ? " missing" : ""}`}
        data-prompt-media-reference=""
        data-reference-id={resourceId}
        data-reference-state={isMissing ? "missing" : "resolved"}
        title={resolved?.meta ? `${label} · ${resolved.meta}` : label}
        onClick={(e: React.MouseEvent) => {
          if (resolved?.thumbnailSrc && registry.previewReference) {
            e.preventDefault();
            e.stopPropagation();
            registry.previewReference(resourceId);
          }
        }}
      >
        {resolved?.thumbnailSrc ? (
          <img
            src={resolved.thumbnailSrc}
            alt=""
            className="ps-prompt-chip-thumb"
            draggable={false}
          />
        ) : (
          <span className="ps-prompt-chip-icon">
            {kind === "canvas" ? <Crop size={11} /> : <ImageIcon size={11} />}
          </span>
        )}
        <span className="ps-prompt-chip-label">@{label}</span>
      </NodeViewWrapper>
      {CARET_ANCHOR}
    </>
  );
}

export const MediaReferenceExtension = Node.create<MediaReferenceOptions>({
  name: "mediaReference",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return {
      registry: null as unknown as PromptReferenceRegistry,
      suggestion: {
        char: "@",
        allowedPrefixes: null,
        allowSpaces: false,
      },
    };
  },

  addAttributes() {
    return {
      resourceId: { default: "" },
      fallbackLabel: { default: "" },
      kind: { default: "image" },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-prompt-media-reference]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes({ "data-prompt-media-reference": "" }, HTMLAttributes),
      `@${HTMLAttributes.fallbackLabel || ""}`,
    ];
  },

  renderText({ node }) {
    const resolved = this.options.registry?.resolve(
      String(node.attrs.resourceId || ""),
    );
    return `@${resolved?.label ?? node.attrs.fallbackLabel ?? ""}`;
  },

  addNodeView() {
    return ReactNodeViewRenderer(MediaReferenceNodeView);
  },

  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        ...this.options.suggestion,
      }),
    ];
  },
});
