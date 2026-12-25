import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import { Crop, Plus, Trash2, X } from "lucide-react";
import { t } from "../../i18n";
import { isSvgUrlHint } from "../../core/media/svg-sanitize";
import { optimizeReferenceBlobToDataUrl } from "../../shared/utils/reference-image-resize";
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
  /** Optional remove/detach callback; omitted for edit-only models where Slot 1 is locked. */
  onRemove?: () => void;
  /** Accessible label for the detach button. */
  removeLabel?: string;
}

export interface LeadingRefAction {
  label: string;
  tooltip: string;
  onClick: () => void;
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

export function ReferenceImagesView({
  images,
  maxImages,
  indexOffset = 0,
  leadingAction,
  pinnedFirst,
  pinnedLast,
  headerAction,
  active = true,
  previewId,
  onPreviewIdChange,
  onChange,
}: {
  images: ReferenceImageItem[];
  maxImages: number;
  /** 1 when active canvas/selection occupies Image 1, 0 otherwise. */
  indexOffset?: number;
  /** Optional compact Slot 1 action tile shown when canvas/selection is detached. */
  leadingAction?: LeadingRefAction | null;
  /** Optional Slot 1 tile (active canvas / selection when attached). */
  pinnedFirst?: PinnedFirstSlot | null;
  /** Optional non-deletable trailing tile (e.g. red-box full-canvas context reference). */
  pinnedLast?: PinnedFirstSlot | null;
  /** Optional right-aligned header control (e.g. Full Canvas Ref toggle). */
  headerAction?: ReactNode;
  active?: boolean;
  previewId?: string | null;
  onPreviewIdChange?: (id: string | null) => void;
  onChange: (images: ReferenceImageItem[]) => void;
}) {
  const [fileDragOver, setFileDragOver] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [localPreviewId, setLocalPreviewId] = useState<string | null>(null);
  const [pinnedHdById, setPinnedHdById] = useState<Record<string, string>>({});
  const [loadingPinnedId, setLoadingPinnedId] = useState<string | null>(null);
  const imagesRef = useRef(images);
  imagesRef.current = images;

  const reservedTrailing = pinnedLast ? 1 : 0;
  const effectiveMaxUserImages = Math.max(0, maxImages - reservedTrailing);
  const totalRefCount = images.length + reservedTrailing;
  const canAdd = images.length < effectiveMaxUserImages;
  const overLimit = totalRefCount > maxImages;

  const hasPinnedPreview = Boolean(pinnedFirst?.thumbnailSrc);
  const activePreviewId = previewId !== undefined ? previewId : localPreviewId;

  const gallery = useMemo(() => {
    const entries: Array<{ id: string; url: string; refIndex: number | null }> =
      [];
    if (pinnedFirst?.thumbnailSrc) {
      entries.push({
        id: pinnedFirst.id,
        url: pinnedHdById[pinnedFirst.id] || pinnedFirst.thumbnailSrc,
        refIndex: null,
      });
    }
    images.forEach((item, idx) => {
      entries.push({ id: item.id, url: item.url, refIndex: idx });
    });
    if (pinnedLast?.thumbnailSrc) {
      entries.push({
        id: pinnedLast.id,
        url: pinnedHdById[pinnedLast.id] || pinnedLast.thumbnailSrc,
        refIndex: null,
      });
    }
    return entries;
  }, [
    images,
    pinnedFirst?.id,
    pinnedFirst?.thumbnailSrc,
    pinnedLast?.id,
    pinnedLast?.thumbnailSrc,
    pinnedHdById,
  ]);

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

  // Clear cached HD previews whenever their source canvas thumbnail changes.
  useEffect(() => {
    if (!pinnedFirst?.id) return;
    setPinnedHdById((prev) => {
      if (!(pinnedFirst.id in prev)) return prev;
      const next = { ...prev };
      delete next[pinnedFirst.id];
      return next;
    });
  }, [pinnedFirst?.id, pinnedFirst?.thumbnailSrc]);

  useEffect(() => {
    if (!pinnedLast?.id) return;
    setPinnedHdById((prev) => {
      if (!(pinnedLast.id in prev)) return prev;
      const next = { ...prev };
      delete next[pinnedLast.id];
      return next;
    });
  }, [pinnedLast?.id, pinnedLast?.thumbnailSrc]);

  const activePinnedSlot =
    resolvedGalleryIndex !== null
      ? (() => {
          const currentId = gallery[resolvedGalleryIndex]?.id;
          if (currentId && pinnedFirst && currentId === pinnedFirst.id) {
            return pinnedFirst;
          }
          if (currentId && pinnedLast && currentId === pinnedLast.id) {
            return pinnedLast;
          }
          return null;
        })()
      : null;

  const pinnedLoadersRef = useRef<
    Record<string, (() => Promise<string | null>) | undefined>
  >({});
  pinnedLoadersRef.current = {
    ...(pinnedFirst ? { [pinnedFirst.id]: pinnedFirst.loadHdPreview } : {}),
    ...(pinnedLast ? { [pinnedLast.id]: pinnedLast.loadHdPreview } : {}),
  };

  useEffect(() => {
    const slotId = activePinnedSlot?.id;
    const loader = slotId ? pinnedLoadersRef.current[slotId] : undefined;
    if (!slotId || pinnedHdById[slotId] || !loader) return;
    let cancelled = false;
    setLoadingPinnedId(slotId);
    void loader()
      .then((hd) => {
        if (!cancelled && hd) {
          setPinnedHdById((prev) => ({ ...prev, [slotId]: hd }));
        }
      })
      .catch(() => {})
      .finally(() => {
        setLoadingPinnedId((curr) => (curr === slotId ? null : curr));
      });
    return () => {
      cancelled = true;
    };
  }, [
    activePinnedSlot?.id,
    activePinnedSlot?.thumbnailSrc,
    pinnedHdById,
  ]);

  const appendImageFiles = useCallback(
    async (files: File[]) => {
      const hasSvg = files.some(isSvgFile);
      const imageFiles = files.filter(isImageFile);
      if (hasSvg) {
        showToast(t("toast_svg_ref_not_supported"), "error");
      }
      if (imageFiles.length === 0) return;
      if (maxImages <= 0) {
        showToast(t("toast_ref_not_supported"), "error");
        return;
      }
      const currentImages = imagesRef.current;
      const remaining = Math.max(0, effectiveMaxUserImages - currentImages.length);
      if (remaining <= 0) {
        showToast(t("ref_limit_reached", { max: maxImages }), "error");
        return;
      }
      const picked = imageFiles.slice(0, remaining);
      let skippedSvgUrl = false;
      try {
        const loaded = await Promise.all(
          picked.map(async (file): Promise<ReferenceImageItem | null> => {
            const url = await optimizeReferenceBlobToDataUrl(file);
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
          const latest = imagesRef.current;
          onChange([...latest, ...valid].slice(0, effectiveMaxUserImages));
          showToast(t("toast_ref_added", { count: valid.length }), "success");
        }
      } catch (error) {
        showToast(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      }
    },
    [effectiveMaxUserImages, maxImages, onChange],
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
    if (maxImages <= 0) {
      showToast(t("toast_ref_not_supported"), "error");
      return;
    }
    if (!canAdd) {
      showToast(t("ref_limit_reached", { max: maxImages }), "error");
      return;
    }
    try {
      const added = await rpc<string[]>("refImages.pickFiles", {
        remaining: Math.max(0, effectiveMaxUserImages - imagesRef.current.length),
      });
      if (added && added.length > 0) {
        const items: ReferenceImageItem[] = added.map((url) => ({
          id: createRefImageId(),
          url,
        }));
        onChange(
          [...imagesRef.current, ...items].slice(0, effectiveMaxUserImages),
        );
      }
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : String(error),
        "error",
      );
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
          {maxImages > 0 && totalRefCount > 0
            ? ` (${totalRefCount}/${maxImages})`
            : ""}
        </span>
        {headerAction}
      </div>
      {overLimit && (
        <div className="ps-feedback error">
          {t("error_too_many_ref_images", {
            count: totalRefCount,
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
        {!pinnedFirst && leadingAction && (
          <PsTooltip content={leadingAction.tooltip}>
            <button
              type="button"
              className="ps-ref-add ps-ref-attach-btn"
              aria-label={leadingAction.tooltip}
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                leadingAction.onClick();
              }}
            >
              <Plus size={15} className="ps-ref-add-icon" />
              <span className="ps-ref-add-label">{leadingAction.label}</span>
            </button>
          </PsTooltip>
        )}
        {pinnedFirst && (
          <PsTooltip content={pinnedFirst.title}>
            <div
              className="ps-ref-item pinned"
              aria-label={pinnedFirst.title}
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
              {pinnedFirst.onRemove && (
                <button
                  type="button"
                  className="ps-ref-remove"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (activePreviewId === pinnedFirst.id) {
                      setActivePreviewId(null);
                    }
                    pinnedFirst.onRemove?.();
                  }}
                  aria-label={pinnedFirst.removeLabel ?? t("btn_delete")}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          </PsTooltip>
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
        {pinnedLast && (
          <PsTooltip content={pinnedLast.title}>
            <div
              className="ps-ref-item pinned pinned-context"
              aria-label={pinnedLast.title}
              onClick={() => {
                if (pinnedLast.thumbnailSrc) setActivePreviewId(pinnedLast.id);
              }}
            >
              {pinnedLast.thumbnailSrc ? (
                <img
                  src={pinnedLast.thumbnailSrc}
                  alt=""
                  className="ps-ref-thumb"
                  draggable={false}
                />
              ) : (
                <div className="ps-ref-item-placeholder">
                  <Crop size={16} />
                </div>
              )}
              <span className="ps-ref-index">{pinnedLast.badge}</span>
            </div>
          </PsTooltip>
        )}
        {canAdd && (
          <PsTooltip content={t("ref_add_from_files")}>
            <button
              type="button"
              className="ps-ref-add"
              aria-label={t("ref_add_from_files")}
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                void addFromFiles();
              }}
            >
              <Plus size={15} className="ps-ref-add-icon" />
              <span className="ps-ref-add-label">{t("ref_btn_add_short")}</span>
            </button>
          </PsTooltip>
        )}
      </div>

      {resolvedGalleryIndex !== null && (
        <PsLightbox
          images={gallery.map((entry) => entry.url)}
          index={resolvedGalleryIndex}
          loading={Boolean(
            activePinnedSlot && loadingPinnedId === activePinnedSlot.id,
          )}
          onIndexChange={(nextIdx) => {
            setActivePreviewId(gallery[nextIdx]?.id ?? null);
          }}
          onClose={() => setActivePreviewId(null)}
          renderActions={(galleryIdx) => {
            const refIdx = gallery[galleryIdx]?.refIndex;
            if (refIdx === null || refIdx === undefined) return null;
            return (
              <PsButton
                variant="quiet"
                tooltip={t("btn_delete")}
                onClick={() => removeAt(refIdx)}
              >
                <Trash2 size={13} />
              </PsButton>
            );
          }}
        />
      )}
    </div>
  );
}
