import type { JSONContent } from "@tiptap/core";
import type { PromptReferenceItem } from "./types";

const LEFT_BOUNDARY = /[\s([{（【《“‘]$/;
const RIGHT_BOUNDARY = /^[\s,.;:!?，。；：！？、)\]}）】》”’]/;

function serializeNode(
  node: JSONContent,
  resolveLabel: (resourceId: string, fallback: string) => string,
  mentionPrefix = "",
): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mediaReference") {
    const resourceId =
      typeof node.attrs?.resourceId === "string" ? node.attrs.resourceId : "";
    const fallback =
      typeof node.attrs?.fallbackLabel === "string"
        ? node.attrs.fallbackLabel
        : "";
    const label = resolveLabel(resourceId, fallback);
    return label ? `${mentionPrefix}${label}` : "";
  }
  return "";
}

function serializeParagraph(
  nodes: readonly JSONContent[],
  resolveLabel: (resourceId: string, fallback: string) => string,
  mentionPrefix = "",
): string {
  let output = "";
  nodes.forEach((node, index) => {
    const text = serializeNode(node, resolveLabel, mentionPrefix);
    if (node.type !== "mediaReference") {
      output += text;
      return;
    }
    if (!text) return;
    if (output && !LEFT_BOUNDARY.test(output)) {
      output += " ";
    }
    output += text;
    const nextNode = nodes[index + 1];
    const nextText = nextNode
      ? serializeNode(nextNode, resolveLabel, mentionPrefix)
      : "";
    if (nextText && !RIGHT_BOUNDARY.test(nextText)) {
      output += " ";
    }
  });
  return output;
}

/**
 * Serialize a Tiptap JSON document into clean model-facing prompt text,
 * resolving every inline `@` media reference to its latest ordered label.
 */
export function serializePromptForModel(
  doc: JSONContent | null | undefined,
  resolveLabel: (resourceId: string, fallback: string) => string,
): string {
  if (!doc || !Array.isArray(doc.content)) return "";
  return doc.content
    .map((block) =>
      Array.isArray(block.content)
        ? serializeParagraph(block.content, resolveLabel, "")
        : "",
    )
    .join("\n");
}

/**
 * Serialize a Tiptap JSON document while preserving `@label` mention tokens
 * so round-tripping through prompt optimization or undo restores inline chips.
 */
export function serializePromptWithMentions(
  doc: JSONContent | null | undefined,
  resolveLabel: (resourceId: string, fallback: string) => string,
): string {
  if (!doc || !Array.isArray(doc.content)) return "";
  return doc.content
    .map((block) =>
      Array.isArray(block.content)
        ? serializeParagraph(block.content, resolveLabel, "@")
        : "",
    )
    .join("\n");
}

/**
 * Build a Tiptap JSON document from plain text (e.g. when applying parameters
 * from Task Center), restoring `@label` tokens when matching known references.
 */
export function plainTextToTiptapDoc(
  text: string,
  references: readonly PromptReferenceItem[] = [],
): JSONContent {
  const lines = text.split(/\r?\n/);
  const sortedRefs = [...references].sort(
    (a, b) => b.label.length - a.label.length,
  );

  const parseLine = (line: string): JSONContent[] => {
    if (!line) return [];
    if (sortedRefs.length === 0) {
      return [{ type: "text", text: line }];
    }
    const escaped = sortedRefs.map((ref) =>
      ref.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    const pattern = new RegExp(`@(${escaped.join("|")})`, "g");
    const nodes: JSONContent[] = [];
    let cursor = 0;
    for (const match of line.matchAll(pattern)) {
      const start = match.index ?? 0;
      const label = match[1];
      const ref = sortedRefs.find((r) => r.label === label);
      if (!ref) continue;
      if (start > cursor) {
        nodes.push({ type: "text", text: line.slice(cursor, start) });
      }
      nodes.push({
        type: "mediaReference",
        attrs: {
          resourceId: ref.resourceId,
          fallbackLabel: ref.label,
          kind: ref.kind,
        },
      });
      cursor = start + match[0].length;
    }
    if (cursor < line.length) {
      nodes.push({ type: "text", text: line.slice(cursor) });
    }
    return nodes;
  };

  return {
    type: "doc",
    content: lines.map((line) => {
      const content = parseLine(line);
      return content.length > 0
        ? { type: "paragraph", content }
        : { type: "paragraph" };
    }),
  };
}
