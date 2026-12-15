import { Plus, Layers, X } from "lucide-react";
import { app, fs, formats } from "../../photoshop/host";
import { arrayBufferToBase64 } from "../../shared/utils";
import { t } from "../../i18n";
import { UXPIcon } from "../../shared/components/UXPIcon";
import {
  getActiveLayersInStackOrder,
  quickExportLayersToPngBase64,
} from "../../photoshop/queries/layer_export";

/* eslint-disable @typescript-eslint/no-explicit-any */

const MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
  tiff: "image/tiff",
  tif: "image/tiff",
  gif: "image/gif",
};

interface Props {
  images: string[];
  maxImages: number;
  onChange: (images: string[]) => void;
}

/**
 * Reference image strip: add from file(s) or from the active layer, remove.
 * (Drag-to-reorder from the original is deferred; order follows insertion.)
 */
export const ReferenceImages = ({ images, maxImages, onChange }: Props) => {
  const canAdd = images.length < maxImages;
  const overLimit = images.length > maxImages;

  const addFromFiles = async () => {
    if (!canAdd) {
      await app.showAlert(`${t("label_ref_images")}: ${maxImages}`);
      return;
    }
    const remaining = maxImages - images.length;
    const picked = await fs.getFileForOpening({ allowMultiple: true });
    if (!picked) return;
    const arr = Array.isArray(picked) ? picked : [picked];
    const toProcess = arr.slice(0, remaining);

    const next: string[] = [...images];
    for (const file of toProcess) {
      try {
        const data: any = await (file as any).read({ format: formats.binary });
        const raw = data.binary_data || data;
        const base64 = arrayBufferToBase64(raw);
        const ext = (file as any).name.split(".").pop()?.toLowerCase() || "png";
        const mime = MIME_TYPES[ext] || "image/png";
        next.push(`data:${mime};base64,` + base64);
      } catch (e) {
        console.error(`[RefImage] read failed: ${(file as any).name}`, e);
      }
    }
    onChange(next);
  };

  const addFromLayer = async () => {
    if (!canAdd) return;
    const sourceDoc = app.activeDocument;
    if (!sourceDoc) {
      await app.showAlert(t("error_no_doc"));
      return;
    }
    const targetDoc = {
      documentId: sourceDoc.id,
      width: sourceDoc.width,
      height: sourceDoc.height,
    };
    let layerInfos = await getActiveLayersInStackOrder(targetDoc.documentId);
    if (!layerInfos || layerInfos.length === 0) {
      await app.showAlert(t("error_no_layers_selected"));
      return;
    }
    // Original simplifies to the first selected layer.
    layerInfos = layerInfos.slice(0, 1);

    let exported: (string | null)[] = [];
    try {
      exported = await quickExportLayersToPngBase64(
        layerInfos.map((l) => l.id),
        targetDoc,
      );
    } catch (e) {
      console.error("[RefImage] layer export failed:", e);
    }

    const next = [...images];
    const remaining = maxImages - images.length;
    for (const b64 of exported) {
      if (b64 && next.length - images.length < remaining) next.push(b64);
    }
    if (next.length === images.length) {
      await app.showAlert(t("error_export_layer_failed"));
      return;
    }
    onChange(next);
  };

  const remove = (index: number) => {
    onChange(images.filter((_, i) => i !== index));
  };

  return (
    <div>
      <sp-label
        style={overLimit ? { color: "var(--uxp-host-text-color-danger, #ff6b6b)" } : undefined}
      >
        {t("label_ref_images")}
        {maxImages > 0 && images.length > 0
          ? ` (${images.length}/${maxImages})`
          : ""}
      </sp-label>
      {overLimit && (
        <sp-body
          size="XS"
          style={{
            color: "var(--uxp-host-text-color-danger, #ff6b6b)",
            display: "block",
            marginBottom: "4px",
          }}
        >
          {t("error_too_many_ref_images", {
            count: images.length,
            max: maxImages,
          })}
        </sp-body>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
        {images.map((url, i) => (
          <div
            key={i}
            style={{ position: "relative", width: "56px", height: "56px" }}
          >
            <img
              src={url}
              style={{
                width: "56px",
                height: "56px",
                objectFit: "cover",
                borderRadius: "4px",
              }}
            />
            <span
              onClick={() => remove(i)}
              style={{
                position: "absolute",
                top: "-6px",
                right: "-6px",
                cursor: "pointer",
                background: "var(--uxp-host-background-color)",
                borderRadius: "50%",
                display: "inline-flex",
              }}
            >
              <UXPIcon icon={X} size={14} />
            </span>
          </div>
        ))}
        {canAdd && (
          <>
            <sp-action-button
              className="ref-add-btn"
              onClick={addFromFiles}
              title={t("label_ref_images")}
            >
              <UXPIcon icon={Plus} size={20} />
            </sp-action-button>
            <sp-action-button
              className="ref-add-btn"
              onClick={addFromLayer}
              title={t("label_ref_images")}
            >
              <UXPIcon icon={Layers} size={20} />
            </sp-action-button>
          </>
        )}
      </div>
    </div>
  );
};
