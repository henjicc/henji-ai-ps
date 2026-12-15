export interface DocumentIdentity {
  documentPath?: string;
  documentWidth?: number;
  documentHeight?: number;
}

export interface DocumentTargetSnapshot {
  documentId: number;
  width?: number;
  height?: number;
}

export function normalizeDocumentTarget(
  target?: number | DocumentTargetSnapshot,
): DocumentTargetSnapshot | undefined {
  if (typeof target === "number") {
    return { documentId: target };
  }
  return target;
}

export function assertDocumentMatchesSnapshot<
  T extends { id: number; width: number; height: number },
>(
  doc: T | null | undefined,
  target?: DocumentTargetSnapshot,
  options?: {
    closedMessage?: string;
    resizedMessage?: string;
  },
): T {
  const closedMessage = options?.closedMessage ?? "Target document is not open";
  const resizedMessage =
    options?.resizedMessage ?? "Target document dimensions changed";
  if (!doc) {
    throw new Error(closedMessage);
  }
  if (
    target?.width !== undefined &&
    target?.height !== undefined &&
    (doc.width !== target.width || doc.height !== target.height)
  ) {
    throw new Error(resizedMessage);
  }
  return doc;
}

/** Unsaved documents have no persistent identity; their numeric IDs are session-local. */
export function readDocumentIdentity(
  document:
    | {
        readonly path?: string;
        readonly width?: number;
        readonly height?: number;
      }
    | undefined,
): DocumentIdentity {
  if (!document) return {};
  let documentPath: string | undefined;
  try {
    documentPath = document.path || undefined;
  } catch {
    /* Photoshop may throw when reading the path of an unsaved document. */
  }
  return {
    documentPath,
    documentWidth: document.width,
    documentHeight: document.height,
  };
}
