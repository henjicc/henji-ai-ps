import { useCallback, useEffect, useState, type DragEvent } from "react";
import { Layers, Plus, Trash2, X } from "lucide-react";
import { t } from "../../i18n";
import { rpc, showToast } from "../../webview-bridge/client";
import { PsButton, PsLightbox, PsTooltip } from "./ui";

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i;

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_EXT_RE.test(file.name);
}

function readFileAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export function ReferenceImagesView({
  images,
  maxImages,
  active = true,
  onChange,
}: {
  images: string[];
  maxImages: number;
  active?: boolean;
  onChange: (images: string[]) => void;
}) {
  const [fileDragOver, setFileDragOver] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  const canAdd = images.length < maxImages;
  const overLimit = images.length > maxImages;

  const appendImageFiles = useCallback(
    async (files: File[]) => {
      const imageFiles = files.filter(isImageFile);
      if (imageFiles.length === 0) return;
      const remaining = Math.max(0, maxImages - images.length);
      if (remaining <= 0) {
        showToast(t("ref_limit_reached", { max: maxImages }), "error");
        return;
      }
      const loaded = (
        await Promise.all(imageFiles.slice(0, remaining).map(readFileAsDataUrl))
      ).filter((url): url is string => Boolean(url));
      if (loaded.length > 0) {
        onChange([...images, ...loaded].slice(0, maxImages));
        showToast(t("toast_ref_added", { count: loaded.length }), "success");
      }
    },
    [images, maxImages, onChange],
  );

  // Support Ctrl+V pasting screenshots/images while this tab is visible.
  // Only intercepts when clipboard actually contains image files; normal text
  // paste in inputs/textareas is untouched.
  useEffect(() => {
    if (!active) return;
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;
      const files: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length === 0) return;
      event.preventDefault();
      void appendImageFiles(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [active, appendImageFiles]);

  const addFromFiles = async () => {
    if (!canAdd) {
      showToast(t("ref_limit_reached", { max: maxImages }), "error");
      return;
    }
    const added = await rpc<string[]>("refImages.pickFiles", {
      remaining: maxImages - images.length,
    });
    if (added && added.length > 0) {
      onChange([...images, ...added].slice(0, maxImages));
    }
  };

  const addFromLayer = async () => {
    if (!canAdd) {
      showToast(t("ref_limit_reached", { max: maxImages }), "error");
      return;
    }
    const exported = await rpc<string | null>("refImages.addFromLayer");
    if (exported) {
      onChange([...images, exported].slice(0, maxImages));
    }
  };

  const handleGridDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (dragIndex !== null) return;
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!fileDragOver) setFileDragOver(true);
    }
  };

  const handleGridDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setFileDragOver(false);
    }
  };

  const handleGridDrop = (e: DragEvent<HTMLDivElement>) => {
    setFileDragOver(false);
    if (dragIndex !== null) return;
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    e.preventDefault();
    void appendImageFiles(files);
  };

  const reorderImages = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= images.length || to >= images.length) {
      return;
    }
    const next = [...images];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChange(next);
  };

  const removeAt = (index: number) => {
    const next = images.filter((_, i) => i !== index);
    onChange(next);
    if (previewIndex !== null) {
      if (next.length === 0) setPreviewIndex(null);
      else if (previewIndex >= next.length) setPreviewIndex(next.length - 1);
    }
  };

  return (
    <div className="ps-field">
      <div className="ps-field-header">
        <span className={`ps-label${overLimit ? " ps-label-danger" : ""}`}>
          {t("label_ref_images")}
          {maxImages > 0 && images.length > 0
            ? ` (${images.length}/${maxImages})`
            : ""}
        </span>
      </div>
      {overLimit && (
        <div className="ps-feedback error">
          {t("error_too_many_ref_images", {
            count: images.length,
            max: maxImages,
          })}
        </div>
      )}
      <div
        className={`ps-ref-grid${fileDragOver ? " drag-over" : ""}`}
        onDragOver={handleGridDragOver}
        onDragLeave={handleGridDragLeave}
        onDrop={handleGridDrop}
      >
        {images.map((url, index) => (
          <div
            className={`ps-ref-item${dragIndex === index ? " dragging" : ""}${dropIndex === index && dragIndex !== index ? " drop-target" : ""}`}
            key={`${index}_${url.slice(0, 24)}`}
            draggable
            onDragStart={(e) => {
              setDragIndex(index);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", String(index));
            }}
            onDragOver={(e) => {
              if (dragIndex === null) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (dropIndex !== index) setDropIndex(index);
            }}
            onDrop={(e) => {
              if (dragIndex === null) return;
              e.preventDefault();
              e.stopPropagation();
              reorderImages(dragIndex, index);
              setDragIndex(null);
              setDropIndex(null);
            }}
            onDragEnd={() => {
              setDragIndex(null);
              setDropIndex(null);
            }}
            onClick={() => setPreviewIndex(index)}
            title={t("ref_preview")}
          >
            <img src={url} alt="" className="ps-ref-thumb" draggable={false} />
            {images.length > 1 && (
              <span className="ps-ref-index">{index + 1}</span>
            )}
            <button
              type="button"
              className="ps-ref-remove"
              onClick={(e) => {
                e.stopPropagation();
                removeAt(index);
              }}
              title={t("btn_delete")}
            >
              <X size={11} />
            </button>
          </div>
        ))}
        {canAdd && (
          <>
            <PsTooltip content={t("ref_add_from_files")}>
              <button
                type="button"
                className="ps-ref-add"
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur();
                  void addFromFiles();
                }}
              >
                <Plus size={18} />
              </button>
            </PsTooltip>
            <PsTooltip content={t("ref_add_from_layer")}>
              <button
                type="button"
                className="ps-ref-add"
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur();
                  void addFromLayer();
                }}
              >
                <Layers size={18} />
              </button>
            </PsTooltip>
          </>
        )}
      </div>

      {previewIndex !== null && (
        <PsLightbox
          images={images}
          index={previewIndex}
          onIndexChange={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
          renderActions={(idx) => (
            <PsButton
              variant="secondary"
              size="sm"
              onClick={() => removeAt(idx)}
            >
              <Trash2 size={12} />
              {t("btn_delete")}
            </PsButton>
          )}
        />
      )}
    </div>
  );
}
