export interface DocumentIdentity {
  documentPath?: string;
  documentWidth?: number;
  documentHeight?: number;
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
