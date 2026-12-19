import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { Crop, Plus, Trash2, X } from "lucide-react";
import { t } from "../../i18n";
import { isSvgUrlHint } from "../../core/media/svg-sanitize";
import { rpc, showToast } from "../../webview-bridge/client";
import type { ReferenceImageItem } from "./prompt-editor/types";
import { PsButton, PsLightbox, PsTooltip } from "./ui";

export interface PinnedFirstSlot {
  id: string;
  thumbnailSrc?: string;
  title: string;
  badge: string;
  /** Optional lazy HD loader invoked when opening the lightbox on this slot. */
  loadHdPreview?: () => Promise<string | null>;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i;
let refIdCounter = 0;

export function createRefImageId(): string {
  return `ref_${++refIdCounter}_${Date.now().toString(36)}`;
}

function isSvgFile(file: File): boolean {
  return (
    file.type.toLowerCase() === "image/svg+xml" || /\.svg$/i.test(file.name)
  );
}

function isImageFile(file: File): boolean {
  if (isSvgFile(file)) return false;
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
  indexOffset = 0,
  pinnedFirst,
  active = true,
  previewId,
  onPreviewIdChange,
  onChange,
}: {
  images: ReferenceImageItem[];
  maxImages: number;
  /** 1 in Edit mode (canvas selection occupies Image 1), 0 in Generate mode. */
  indexOffset?: number;
  /** Optional non-deletable Slot 1 tile (active canvas / selection in Edit mode). */
  pinnedFirst?: PinnedFirstSlot | null;
  active?: boolean;
  previewId?: string | null;
  onPreviewIdChange?: (id: string | null) => void;
  onChange: (images: ReferenceImageItem[]) => void;
}) {
  const [fileDragOver, setFileDragOver] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [localPreviewId, setLocalPreviewId] = useState<string | null>(null);
  const [pinnedHdSrc, setPinnedHdSrc] = useState<string | null>(null);
  const [loadingPinnedHd, setLoadingPinnedHd] = useState(false);

  const canAdd = images.length < maxImages;
  const overLimit = images.length > maxImages;

  const hasPinnedPreview = Boolean(pinnedFirst?.thumbnailSrc);
  const activePreviewId = previewId !== undefined ? previewId : localPreviewId;

  const gallery = useMemo(() => {
    const entries: Array<{ id: string; url: string; refIndex: number | null }> =
      [];
    if (pinnedFirst?.thumbnailSrc) {
      entries.push({
        id: pinnedFirst.id,
        url: pinnedHdSrc || pinnedFirst.thumbnailSrc,
        refIndex: null,
      });
    }
    images.forEach((item, idx) => {
      entries.push({ id: item.id, url: item.url, refIndex: idx });
    });
    return entries;
  }, [images, pinnedFirst?.id, pinnedFirst?.thumbnailSrc, pinnedHdSrc]);

  const resolvedGalleryIndex =
    activePreviewId != null
      ? (() => {
          const idx = gallery.findIndex((entry) => entry.id === activePreviewId);
          return idx >= 0 ? idx : null;
        })()
      : null;

  const setActivePreviewId = useCallback(
    (nextId: string | null) => {
      if (onPreviewIdChange) {
        onPreviewIdChange(nextId);
      } else {
        setLocalPreviewId(nextId);
      }
    },
    [onPreviewIdChange],
  );

  // Clear cached HD canvas image whenever canvas thumbnail changes or lightbox closes.
  useEffect(() => {
    setPinnedHdSrc(null);
  }, [pinnedFirst?.thumbnailSrc]);

  const viewingPinned =
    hasPinnedPreview &&
    resolvedGalleryIndex !== null &&
    gallery[resolvedGalleryIndex]?.id === pinnedFirst?.id;

  const loadHdPreviewRef = useRef(pinnedFirst?.loadHdPreview);
  loadHdPreviewRef.current = pinnedFirst?.loadHdPreview;

  useEffect(() => {
    const loader = loadHdPreviewRef.current;
    if (!viewingPinned || pinnedHdSrc || !loader) return;
    let cancelled = false;
    setLoadingPinnedHd(true);
    void loader()
      .then((hd) => {
        if (!cancelled && hd) setPinnedHdSrc(hd);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingPinnedHd(false);
      });
    return () => {
      cancelled = true;
    };
  }, [viewingPinned, pinnedHdSrc, pinnedFirst?.thumbnailSrc]);

  const appendImageFiles = useCallback(
    async (files: File[]) => {
      const hasSvg = files.some(isSvgFile);
      const imageFiles = files.filter(isImageFile);
      if (hasSvg) {
        showToast(t("toast_svg_ref_not_supported"), "error");
      }
      if (imageFiles.length === 0) return;
      const remaining = Math.max(0, maxImages - images.length);
      if (remaining <= 0) {
        showToast(t("ref_limit_reached", { max: maxImages }), "error");
        return;
      }
      const picked = imageFiles.slice(0, remaining);
      let skippedSvgUrl = false;
      const loaded = await Promise.all(
        picked.map(async (file): Promise<ReferenceImageItem | null> => {
          const url = await readFileAsDataUrl(file);
          if (!url) return null;
          if (isSvgUrlHint(url)) {
            skippedSvgUrl = true;
            return null;
          }
          return {
            id: createRefImageId(),
            url,
            name: file.name || undefined,
          };
        }),
      );
      if (skippedSvgUrl && !hasSvg) {
        showToast(t("toast_svg_ref_not_supported"), "error");
      }
      const valid = loaded.filter(
        (item): item is ReferenceImageItem => item !== null,
      );
      if (valid.length > 0) {
        onChange([...images, ...valid].slice(0, maxImages));
        showToast(t("toast_ref_added", { count: valid.length }), "success");
      }
    },
    [images, maxImages, onChange],
  );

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
      const items: ReferenceImageItem[] = added.map((url) => ({
        id: createRefImageId(),
        url,
      }));
      onChange([...images, ...items].slice(0, maxImages));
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
    if (
      from === to ||
      from < 0 ||
      to < 0 ||
      from >= images.length ||
      to >= images.length
    ) {
      return;
    }
    const next = [...images];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChange(next);
  };

  const removeAt = (index: number) => {
    const removedId = images[index]?.id;
    const next = images.filter((_, i) => i !== index);
    onChange(next);
    if (removedId && activePreviewId === removedId) {
      if (next.length > 0) {
        const nextIdx = Math.min(index, next.length - 1);
        setActivePreviewId(next[nextIdx].id);
      } else if (hasPinnedPreview && pinnedFirst) {
        setActivePreviewId(pinnedFirst.id);
      } else {
        setActivePreviewId(null);
      }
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
        {pinnedFirst && (
          <div
            className="ps-ref-item pinned"
            onClick={() => {
              if (pinnedFirst.thumbnailSrc) setActivePreviewId(pinnedFirst.id);
            }}
          >
            {pinnedFirst.thumbnailSrc ? (
              <img
                src={pinnedFirst.thumbnailSrc}
                alt=""
                className="ps-ref-thumb"
                draggable={false}
              />
            ) : (
              <div className="ps-ref-item-placeholder">
                <Crop size={16} />
              </div>
            )}
            <span className="ps-ref-index">{pinnedFirst.badge}</span>
          </div>
        )}
        {images.map((item, index) => {
          const displayNum = index + 1 + indexOffset;
          return (
            <div
              className={`ps-ref-item${dragIndex === index ? " dragging" : ""}${dropIndex === index && dragIndex !== index ? " drop-target" : ""}`}
              key={item.id}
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
              onClick={() => setActivePreviewId(item.id)}
            >
              <img
                src={item.url}
                alt=""
                className="ps-ref-thumb"
                draggable={false}
              />
              {(images.length > 1 || indexOffset > 0) && (
                <span className="ps-ref-index">{displayNum}</span>
              )}
              <button
                type="button"
                className="ps-ref-remove"
                onClick={(e) => {
                  e.stopPropagation();
                  removeAt(index);
                }}
                aria-label={t("btn_delete")}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}
        {canAdd && (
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
        )}
      </div>

      {resolvedGalleryIndex !== null && (
        <PsLightbox
          images={gallery.map((entry) => entry.url)}
          index={resolvedGalleryIndex}
          loading={viewingPinned && loadingPinnedHd}
          onIndexChange={(nextIdx) => {
            setActivePreviewId(gallery[nextIdx]?.id ?? null);
          }}
          onClose={() => setActivePreviewId(null)}
          renderActions={(galleryIdx) => {
            const refIdx = gallery[galleryIdx]?.refIndex;
            if (refIdx === null || refIdx === undefined) return null;
            return (
              <PsButton
                variant="secondary"
                size="sm"
                onClick={() => removeAt(refIdx)}
              >
                <Trash2 size={12} />
                {t("btn_delete")}
              </PsButton>
            );
          }}
        />
      )}
    </div>
  );
}
