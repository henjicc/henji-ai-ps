import { app, fs } from "../photoshop/host";
import {
  quickSaveArtboards,
  quickSaveDocument,
  type ArtboardExportScope,
  type SaveFormat,
} from "../photoshop/commands/save";
import { queryArtboardContext } from "../photoshop/queries/artboards";
import { t } from "../i18n";
import type {
  Tool,
  ToolExecuteParams,
  ToolResult,
  SaveTarget,
} from "../core/types/tool";

/* eslint-disable @typescript-eslint/no-explicit-any */

function buildFilename(docName: string, naming: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const timeStr =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  if (naming === "doc_name") return docName;
  if (naming === "timestamp") return timeStr;
  return `${docName}_${timeStr}`;
}

export const quickSaveTool: Tool = {
  id: "quick-save",
  get name() {
    return t("tool_quick_save_name");
  },
  get description() {
    return t("tool_quick_save_desc");
  },
  hideRunButton: true,

  get parameters() {
    return [
      {
        id: "format",
        type: "select" as const,
        label: t("label_format"),
        options: [
          { value: "jpg", label: "JPEG" },
          { value: "png", label: "PNG" },
          { value: "webp", label: "WebP" },
        ],
        default: "jpg",
      },
      {
        id: "quality",
        type: "slider" as const,
        label: `${t("label_quality")} (1-12)`,
        min: 1,
        max: 12,
        step: 1,
        default: 10,
      },
      {
        id: "naming",
        type: "select" as const,
        label: t("label_file_naming"),
        options: [
          { value: "doc_name", label: t("option_doc_name") },
          { value: "doc_time", label: t("option_doc_time") },
          { value: "timestamp", label: t("option_timestamp") },
        ],
        default: "doc_time",
      },
      {
        id: "targets",
        type: "save_target_list" as const,
        label: t("label_save_targets"),
        default: [],
      },
    ];
  },

  async execute(params: ToolExecuteParams): Promise<ToolResult> {
    const doc = app.activeDocument;
    if (!doc) {
      throw new Error(t("error_no_doc"));
    }
    const targetDocumentId = doc.id;
    const docName = (doc.name as string).replace(/\.[^/.]+$/, "");

    let targetEntry: any;
    if (params._actionTarget) {
      try {
        targetEntry = await fs.getEntryForPersistentToken(
          (params._actionTarget as SaveTarget).token,
        );
      } catch {
        throw new Error(t("error_invalid_target"));
      }
    } else {
      const targets = (params.targets as SaveTarget[]) || [];
      if (targets.length === 0) {
        throw new Error(t("error_no_target"));
      }
      try {
        targetEntry = await fs.getEntryForPersistentToken(targets[0].token);
      } catch {
        throw new Error(t("error_invalid_target"));
      }
    }

    if (!targetEntry || !targetEntry.isFolder) {
      throw new Error(t("error_invalid_target"));
    }

    const naming = (params.naming as string) || "doc_time";
    const filename = buildFilename(docName, naming);
    const format = (params.format as SaveFormat) || "jpg";
    const quality = Number(params.quality ?? 10);
    const requestedScope = params.artboardScope as ArtboardExportScope | undefined;

    const artboardCtx = await queryArtboardContext(targetDocumentId).catch(
      () => ({ isArtboardDocument: false, artboards: [], activeArtboard: null }),
    );
    if (artboardCtx.isArtboardDocument && artboardCtx.artboards.length > 0) {
      const scope: ArtboardExportScope =
        requestedScope === "all" ? "all" : "active";
      const written = await quickSaveArtboards(
        targetEntry,
        scope,
        format,
        quality,
        naming,
        filename,
        targetDocumentId,
        artboardCtx,
      );
      if (written.length > 1) {
        return {
          success: true,
          message: t("msg_saved_artboards", {
            count: written.length,
            folder: targetEntry.name,
          }),
        };
      }
      return {
        success: true,
        message: t("msg_saved", {
          path: `${targetEntry.name}/${written[0] ?? `${filename}.${format}`}`,
        }),
      };
    }

    await quickSaveDocument(
      targetEntry,
      filename,
      format,
      quality,
      targetDocumentId,
    );

    return {
      success: true,
      message: t("msg_saved", {
        path: `${targetEntry.name}/${filename}.${format}`,
      }),
    };
  },
};
