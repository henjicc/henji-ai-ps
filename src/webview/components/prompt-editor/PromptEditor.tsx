import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import Document from "@tiptap/extension-document";
import HardBreak from "@tiptap/extension-hard-break";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import { EditorContent, useEditor } from "@tiptap/react";
import type { Range } from "@tiptap/core";
import {
  Crop,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  RotateCcw,
  Square,
  WandSparkles,
} from "lucide-react";
import { t } from "../../../i18n";
import { PsSpinner } from "../ui";
import { MediaReferenceExtension } from "./mediaReference";
import { PromptReferenceRegistry } from "./registry";
import {
  plainTextToTiptapDoc,
  serializePromptForModel,
  serializePromptWithMentions,
} from "./serialize";
import { buildMentionSuggestions } from "./suggestions";
import type {
  PromptAttachCanvasAction,
  PromptLayerSuggestionItem,
  PromptReferenceItem,
  PromptSuggestionEntry,
} from "./types";

interface SuggestionPopupState {
  open: boolean;
  items: PromptSuggestionEntry[];
  selectedIndex: number;
  loading: boolean;
  clientRect: (() => DOMRect | null) | null;
  selectItem: (entry: PromptSuggestionEntry) => void;
}

const INITIAL_POPUP: SuggestionPopupState = {
  open: false,
  items: [],
  selectedIndex: 0,
  loading: false,
  clientRect: null,
  selectItem: () => {},
};

function suggestionEntryKey(entry: PromptSuggestionEntry): string {
  if (entry.kind === "attach-canvas") return "attach-canvas";
  if (entry.kind === "reference") return `ref:${entry.item.resourceId}`;
  if (entry.kind === "artboard") return `artboard:${entry.layer.layerId}`;
  return `layer:${entry.layer.layerId}`;
}

function mergeKnownLayerThumbnails(
  incoming: readonly PromptLayerSuggestionItem[],
  previous: readonly PromptLayerSuggestionItem[],
): PromptLayerSuggestionItem[] {
  if (previous.length === 0) return [...incoming];
  const prevThumbById = new Map<number, string>();
  for (const item of previous) {
    if (item.thumbnailSrc) prevThumbById.set(item.layerId, item.thumbnailSrc);
  }
  if (prevThumbById.size === 0) return [...incoming];
  return incoming.map((item) =>
    item.thumbnailSrc
      ? item
      : {
          ...item,
          thumbnailSrc: prevThumbById.get(item.layerId),
        },
  );
}

function SuggestionPopup({ state }: { state: SuggestionPopupState }) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({});
  const { open, clientRect, items } = state;

  useLayoutEffect(() => {
    if (!open || !clientRect) return;
    const rect = clientRect();
    if (!rect) return;

    const menuWidth = Math.min(260, Math.max(180, window.innerWidth - 16));
    const margin = 8;
    const left = Math.max(
      margin,
      Math.min(window.innerWidth - menuWidth - margin, rect.left),
    );
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUpward = spaceBelow < 160 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(
      110,
      Math.min(240, openUpward ? spaceAbove : spaceBelow),
    );

    setStyle({
      left,
      width: menuWidth,
      maxHeight,
      ...(openUpward
        ? { bottom: window.innerHeight - rect.top + 4 }
        : { top: rect.bottom + 4 }),
    });
  }, [open, clientRect, items.length]);

  useEffect(() => {
    if (!open || !menuRef.current) return;
    const activeEl = menuRef.current.querySelector('[aria-selected="true"]');
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [open, state.selectedIndex]);

  if (!state.open) return null;

  const attachItems = state.items.filter(
    (e): e is Extract<PromptSuggestionEntry, { kind: "attach-canvas" }> =>
      e.kind === "attach-canvas",
  );
  const refItems = state.items.filter(
    (e): e is Extract<PromptSuggestionEntry, { kind: "reference" }> =>
      e.kind === "reference",
  );
  const artboardItems = state.items.filter(
    (e): e is Extract<PromptSuggestionEntry, { kind: "artboard" }> =>
      e.kind === "artboard",
  );
  const layerItems = state.items.filter(
    (e): e is Extract<PromptSuggestionEntry, { kind: "layer" }> =>
      e.kind === "layer",
  );

  let flatIdx = -1;

  return createPortal(
    <div
      ref={menuRef}
      className="ps-mention-menu"
      role="listbox"
      style={style}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="ps-select-list">
        {state.items.length === 0 ? (
          <div className="ps-select-empty">
            {state.loading
              ? t("prompt_mention_loading")
              : t("prompt_mention_empty")}
          </div>
        ) : (
          <>
            {(attachItems.length > 0 || refItems.length > 0) && (
              <div>
                <div className="ps-select-group-label">
                  {t("prompt_mention_group_refs")}
                </div>
                {attachItems.map((entry) => {
                  flatIdx += 1;
                  const idx = flatIdx;
                  const active = idx === state.selectedIndex;
                  const { action } = entry;
                  return (
                    <button
                      key="attach-canvas"
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`ps-mention-option${active ? " active" : ""}`}
                      onClick={() => state.selectItem(entry)}
                    >
                      {action.thumbnailSrc ? (
                        <img
                          src={action.thumbnailSrc}
                          alt=""
                          className="ps-mention-thumb"
                          draggable={false}
                        />
                      ) : (
                        <span className="ps-mention-icon">
                          <Crop size={13} />
                        </span>
                      )}
                      <span className="ps-mention-label">{action.label}</span>
                      {action.meta && (
                        <span className="ps-mention-meta">{action.meta}</span>
                      )}
                    </button>
                  );
                })}
                {refItems.map((entry) => {
                  flatIdx += 1;
                  const idx = flatIdx;
                  const active = idx === state.selectedIndex;
                  const { item } = entry;
                  return (
                    <button
                      key={`ref:${item.resourceId}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`ps-mention-option${active ? " active" : ""}`}
                      onClick={() => state.selectItem(entry)}
                    >
                      {item.thumbnailSrc ? (
                        <img
                          src={item.thumbnailSrc}
                          alt=""
                          className="ps-mention-thumb"
                          draggable={false}
                        />
                      ) : (
                        <span className="ps-mention-icon">
                          {item.kind === "canvas" ? (
                            <Crop size={13} />
                          ) : (
                            <ImageIcon size={13} />
                          )}
                        </span>
                      )}
                      <span className="ps-mention-label">@{item.label}</span>
                      {item.meta && (
                        <span className="ps-mention-meta">{item.meta}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {artboardItems.length > 0 && (
              <div>
                <div className="ps-select-group-label">
                  {t("prompt_mention_group_artboards")}
                </div>
                {artboardItems.map((entry) => {
                  flatIdx += 1;
                  const idx = flatIdx;
                  const active = idx === state.selectedIndex;
                  const { layer } = entry;
                  const dimMeta =
                    layer.artboardWidth && layer.artboardHeight
                      ? `${layer.artboardWidth}×${layer.artboardHeight}`
                      : undefined;
                  const metaText = layer.isActiveArtboard
                    ? t("artboard_current_badge")
                    : dimMeta;
                  return (
                    <button
                      key={`artboard:${layer.layerId}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`ps-mention-option${active ? " active" : ""}`}
                      onClick={() => state.selectItem(entry)}
                    >
                      {layer.thumbnailSrc ? (
                        <img
                          src={layer.thumbnailSrc}
                          alt=""
                          className="ps-mention-thumb"
                          draggable={false}
                        />
                      ) : (
                        <span className="ps-mention-icon">
                          <LayoutGrid size={13} />
                        </span>
                      )}
                      <span className="ps-mention-label">{layer.name}</span>
                      {metaText && (
                        <span className="ps-mention-meta">{metaText}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {layerItems.length > 0 && (
              <div>
                <div className="ps-select-group-label">
                  {t("prompt_mention_group_layers")}
                </div>
                {layerItems.map((entry) => {
                  flatIdx += 1;
                  const idx = flatIdx;
                  const active = idx === state.selectedIndex;
                  const { layer } = entry;
                  return (
                    <button
                      key={`layer:${layer.layerId}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`ps-mention-option${active ? " active" : ""}`}
                      onClick={() => state.selectItem(entry)}
                    >
                      {layer.thumbnailSrc ? (
                        <img
                          src={layer.thumbnailSrc}
                          alt=""
                          className="ps-mention-thumb"
                          draggable={false}
                        />
                      ) : (
                        <span className="ps-mention-icon">
                          <Layers size={13} />
                        </span>
                      )}
                      <span
                        className="ps-mention-label"
                        style={{
                          paddingLeft: `${Math.min(layer.depth, 3) * 8}px`,
                        }}
                      >
                        {layer.name}
                      </span>
                      {layer.artboardName && (
                        <span className="ps-mention-meta">
                          {layer.artboardName}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function PromptEditor({
  value,
  externalSyncKey = 0,
  placeholder,
  references,
  mentionsEnabled = true,
  attachCanvasAction = null,
  onAttachCanvas,
  canImportLayers = false,
  layersCacheKey,
  onLoadLayersFast,
  onLoadLayers,
  onSelectLayer,
  onPreviewReference,
  onChange,
  onSubmit,
  onOptimize,
  optimizing = false,
  streamPreview,
  onCancelOptimize,
  canRevertOptimize = false,
  onRevertOptimize,
}: {
  value: string;
  externalSyncKey?: number;
  placeholder?: string;
  references: readonly PromptReferenceItem[];
  mentionsEnabled?: boolean;
  attachCanvasAction?: PromptAttachCanvasAction | null;
  onAttachCanvas?: () => PromptReferenceItem | null;
  canImportLayers?: boolean;
  /** Invalidation key for cached PS layer suggestions (e.g. activeDocId + canvasRevision). */
  layersCacheKey?: string;
  onLoadLayersFast?: () => Promise<PromptLayerSuggestionItem[]>;
  onLoadLayers?: () => Promise<PromptLayerSuggestionItem[]>;
  onSelectLayer?: (
    layer: PromptLayerSuggestionItem,
  ) => Promise<PromptReferenceItem | null>;
  onPreviewReference?: (resourceId: string) => void;
  onChange: (serialized: string, meta?: { source: "user" | "sync" }) => void;
  onSubmit?: () => void;
  onOptimize?: (promptWithMentions: string) => void;
  optimizing?: boolean;
  streamPreview?: {
    active: boolean;
    reasoning: string;
    content: string;
  };
  onCancelOptimize?: () => void;
  canRevertOptimize?: boolean;
  onRevertOptimize?: () => void;
}) {
  const registry = useMemo(() => new PromptReferenceRegistry(), []);
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const placeholderRef = useRef(placeholder ?? "");
  onChangeRef.current = onChange;
  onSubmitRef.current = onSubmit;
  placeholderRef.current = placeholder ?? "";

  registry.mentionsEnabled = mentionsEnabled;
  registry.attachCanvasAction = attachCanvasAction;
  registry.onAttachCanvas = onAttachCanvas;
  registry.canImportLayers = canImportLayers;
  registry.loadLayersFast = onLoadLayersFast;
  registry.loadLayers = onLoadLayers;
  registry.importLayer = onSelectLayer;
  registry.previewReference = onPreviewReference;

  const [popup, setPopup] = useState<SuggestionPopupState>(INITIAL_POPUP);
  const popupRef = useRef(popup);
  popupRef.current = popup;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const layersCacheKeyRef = useRef(layersCacheKey ?? "");
  layersCacheKeyRef.current = layersCacheKey ?? "";

  const cachedLayersRef = useRef<{
    docId: string;
    key: string;
    fetchedAt: number;
    hasFullThumbs: boolean;
    layers: PromptLayerSuggestionItem[];
  }>({ docId: "", key: "", fetchedAt: 0, hasFullThumbs: false, layers: [] });
  const inFlightFastLayersRef = useRef<{
    key: string;
    promise: Promise<PromptLayerSuggestionItem[]>;
  } | null>(null);
  const inFlightLayersRef = useRef<{
    key: string;
    promise: Promise<PromptLayerSuggestionItem[]>;
  } | null>(null);
  const activeSuggestionRef = useRef<{
    open: boolean;
    query: string;
  }>({ open: false, query: "" });

  const lastEmittedRef = useRef(value);
  const lastSyncKeyRef = useRef(externalSyncKey);

  const extensions = useMemo(() => {
    const parseDocId = (key: string) => key.split(":")[0] || "none";

    const isWaitingForInitialLayers = () =>
      registry.canImportLayers &&
      cachedLayersRef.current.layers.length === 0 &&
      Boolean(inFlightFastLayersRef.current || inFlightLayersRef.current);

    const patchOpenPopup = () => {
      if (!mountedRef.current || !activeSuggestionRef.current.open) return;
      const nextItems = buildMentionSuggestions({
        query: activeSuggestionRef.current.query,
        references: registry.getReferences(),
        layers: cachedLayersRef.current.layers,
        canImportLayers: registry.canImportLayers,
        attachCanvasAction: registry.attachCanvasAction ?? null,
      });
      const stillLoading = isWaitingForInitialLayers();
      setPopup((prev) => {
        if (!prev.open) return prev;
        const prevSelected = prev.items[prev.selectedIndex];
        const prevKey = prevSelected ? suggestionEntryKey(prevSelected) : null;
        let nextIndex = Math.min(
          prev.selectedIndex,
          Math.max(0, nextItems.length - 1),
        );
        if (prevKey) {
          const matchedIdx = nextItems.findIndex(
            (entry) => suggestionEntryKey(entry) === prevKey,
          );
          if (matchedIdx >= 0) {
            nextIndex = matchedIdx;
          }
        }
        return {
          ...prev,
          items: nextItems,
          selectedIndex: nextIndex,
          loading: stillLoading,
        };
      });
    };

    const triggerBackgroundLayerRefresh = (curDocId: string, curKey: string) => {
      // Phase 1: if no layers are cached yet for this document, grab zero-pixel-read
      // layer & artboard metadata immediately (~2ms) so rows appear right away.
      if (
        cachedLayersRef.current.layers.length === 0 &&
        registry.loadLayersFast &&
        inFlightFastLayersRef.current?.key !== curKey
      ) {
        const fastPromise = registry
          .loadLayersFast()
          .then((fastLayers) => {
            if (parseDocId(layersCacheKeyRef.current) !== curDocId) {
              return fastLayers;
            }
            if (!cachedLayersRef.current.hasFullThumbs) {
              cachedLayersRef.current = {
                ...cachedLayersRef.current,
                docId: curDocId,
                layers: mergeKnownLayerThumbnails(
                  fastLayers,
                  cachedLayersRef.current.layers,
                ),
              };
            }
            return fastLayers;
          })
          .catch(() => [] as PromptLayerSuggestionItem[])
          .finally(() => {
            if (inFlightFastLayersRef.current?.promise === fastPromise) {
              inFlightFastLayersRef.current = null;
            }
            patchOpenPopup();
          });
        inFlightFastLayersRef.current = { key: curKey, promise: fastPromise };
      }

      // Phase 2: hydrate fresh thumbnails in the background and patch the open
      // popup in place without blocking `@` from opening.
      if (
        registry.loadLayers &&
        inFlightLayersRef.current?.key !== curKey
      ) {
        const fullPromise = registry
          .loadLayers()
          .then((fetched) => {
            if (parseDocId(layersCacheKeyRef.current) !== curDocId) {
              return fetched;
            }
            cachedLayersRef.current = {
              docId: curDocId,
              key: curKey,
              fetchedAt: Date.now(),
              hasFullThumbs: true,
              layers: fetched,
            };
            return fetched;
          })
          .catch(() => cachedLayersRef.current.layers)
          .finally(() => {
            if (inFlightLayersRef.current?.promise === fullPromise) {
              inFlightLayersRef.current = null;
            }
            patchOpenPopup();
          });
        inFlightLayersRef.current = { key: curKey, promise: fullPromise };
      }
    };

    return [
      Document,
      Paragraph,
      Text,
      HardBreak,
      UndoRedo,
      Placeholder.configure({
        placeholder: () => placeholderRef.current,
      }),
      MediaReferenceExtension.configure({
        registry,
        suggestion: {
          char: "@",
          allowedPrefixes: null,
          allowSpaces: false,
          allow: () => registry.mentionsEnabled,
          items: ({ query }) => {
            if (!registry.mentionsEnabled) return [];
            activeSuggestionRef.current.query = query;
            const refs = registry.getReferences();
            const curKey = layersCacheKeyRef.current;
            const curDocId = parseDocId(curKey);
            if (cachedLayersRef.current.docId !== curDocId) {
              cachedLayersRef.current = {
                docId: curDocId,
                key: "",
                fetchedAt: 0,
                hasFullThumbs: false,
                layers: [],
              };
            }
            if (registry.canImportLayers && (registry.loadLayers || registry.loadLayersFast)) {
              const now = Date.now();
              const cacheFresh =
                cachedLayersRef.current.hasFullThumbs &&
                cachedLayersRef.current.fetchedAt > 0 &&
                cachedLayersRef.current.key === curKey &&
                now - cachedLayersRef.current.fetchedAt < 15_000;
              if (!cacheFresh) {
                triggerBackgroundLayerRefresh(curDocId, curKey);
              }
            }

            return buildMentionSuggestions({
              query,
              references: refs,
              layers: cachedLayersRef.current.layers,
              canImportLayers: registry.canImportLayers,
              attachCanvasAction: registry.attachCanvasAction ?? null,
            });
          },
          command: ({
            editor: ed,
            range,
            props,
          }: {
            editor: ReturnType<typeof useEditor>;
            range: Range;
            props: PromptSuggestionEntry;
          }) => {
            if (!ed) return;
            if (props.kind === "attach-canvas") {
              const attached = registry.onAttachCanvas?.();
              if (!attached) {
                ed.chain().focus().deleteRange(range).run();
                return;
              }
              registry.upsertReference(attached);
              ed.chain()
                .focus()
                .insertContentAt(range, [
                  {
                    type: "mediaReference",
                    attrs: {
                      resourceId: attached.resourceId,
                      fallbackLabel: attached.label,
                      kind: attached.kind,
                    },
                  },
                  { type: "text", text: " " },
                ])
                .run();
              return;
            }
            if (props.kind === "reference") {
              ed.chain()
                .focus()
                .insertContentAt(range, [
                  {
                    type: "mediaReference",
                    attrs: {
                      resourceId: props.item.resourceId,
                      fallbackLabel: props.item.label,
                      kind: props.item.kind,
                    },
                  },
                  { type: "text", text: " " },
                ])
                .run();
              return;
            }

            // PS Layer direct pick: delete `@query` immediately, export layer on
            // host, and insert the resolved thumbnail chip at the saved caret.
            const insertPos = range.from;
            ed.chain().focus().deleteRange(range).run();
            if (!registry.importLayer) return;
            void registry
              .importLayer(props.layer)
              .then((created) => {
                if (!created || ed.isDestroyed) return;
                registry.upsertReference(created);
                const safePos = Math.max(
                  0,
                  Math.min(insertPos, ed.state.doc.content.size),
                );
                ed.chain()
                  .focus()
                  .insertContentAt(safePos, [
                    {
                      type: "mediaReference",
                      attrs: {
                        resourceId: created.resourceId,
                        fallbackLabel: created.label,
                        kind: created.kind,
                      },
                    },
                    { type: "text", text: " " },
                  ])
                  .run();
              })
              .catch(() => {});
          },
          render: () => ({
            onStart: (props) => {
              activeSuggestionRef.current = { open: true, query: props.query };
              setPopup({
                open: true,
                items: props.items,
                selectedIndex: 0,
                loading: isWaitingForInitialLayers(),
                clientRect: props.clientRect ?? null,
                selectItem: (entry) => props.command(entry),
              });
            },
            onUpdate: (props) => {
              activeSuggestionRef.current = { open: true, query: props.query };
              setPopup((prev) => ({
                open: true,
                items: props.items,
                selectedIndex: Math.min(
                  prev.selectedIndex,
                  Math.max(0, props.items.length - 1),
                ),
                loading: isWaitingForInitialLayers(),
                clientRect: props.clientRect ?? null,
                selectItem: (entry) => props.command(entry),
              }));
            },
            onKeyDown: ({ event }) => {
              if (event.isComposing || event.keyCode === 229) return false;
              const current = popupRef.current;
              if (!current.open) return false;
              if (event.key === "Escape") {
                activeSuggestionRef.current.open = false;
                setPopup(INITIAL_POPUP);
                return true;
              }
              if (current.items.length === 0) return false;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setPopup((prev) => ({
                  ...prev,
                  selectedIndex: (prev.selectedIndex + 1) % prev.items.length,
                }));
                return true;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setPopup((prev) => ({
                  ...prev,
                  selectedIndex:
                    (prev.selectedIndex - 1 + prev.items.length) %
                    prev.items.length,
                }));
                return true;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                const chosen = current.items[current.selectedIndex];
                if (chosen) current.selectItem(chosen);
                return true;
              }
              return false;
            },
            onExit: () => {
              activeSuggestionRef.current = { open: false, query: "" };
              setPopup(INITIAL_POPUP);
            },
          }),
        },
      }),
    ];
  }, [registry]);

  const editor = useEditor({
    extensions,
    content: plainTextToTiptapDoc(value, references),
    editorProps: {
      attributes: {
        class: "ps-prompt-content",
        spellcheck: "false",
      },
      handleKeyDown: (_view, event) => {
        if (event.isComposing || event.keyCode === 229) return false;
        if (
          !popupRef.current.open &&
          onSubmitRef.current &&
          (event.ctrlKey || event.metaKey) &&
          event.key === "Enter"
        ) {
          event.preventDefault();
          onSubmitRef.current();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: ed }) => {
      const serialized = serializePromptForModel(
        ed.getJSON(),
        (resourceId, fallback) =>
          registry.resolve(resourceId)?.label ?? fallback,
      );
      lastEmittedRef.current = serialized;
      onChangeRef.current(serialized, { source: "user" });
    },
  });

  // Sync reference images / reordered indices into registry AND re-emit
  // serialized prompt so `@图1`/`@图2` updates propagate to submit state.
  useEffect(() => {
    registry.setReferences(references);
    if (!editor || editor.isDestroyed) return;
    const serialized = serializePromptForModel(
      editor.getJSON(),
      (resourceId, fallback) => registry.resolve(resourceId)?.label ?? fallback,
    );
    if (serialized !== lastEmittedRef.current) {
      lastEmittedRef.current = serialized;
      onChangeRef.current(serialized, { source: "sync" });
    }
  }, [editor, references, registry]);

  // Refresh Placeholder decoration when optional/required or language changes.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dispatch(editor.state.tr);
  }, [editor, placeholder]);

  // Sync external replacements (e.g. Task Center apply or prompt optimization).
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (externalSyncKey === lastSyncKeyRef.current) return;
    lastSyncKeyRef.current = externalSyncKey;
    editor.commands.setContent(plainTextToTiptapDoc(value, references), {
      emitUpdate: false,
    });
    const normalized = serializePromptForModel(
      editor.getJSON(),
      (resourceId, fallback) => registry.resolve(resourceId)?.label ?? fallback,
    );
    lastEmittedRef.current = normalized;
    if (normalized !== value) {
      onChangeRef.current(normalized, { source: "sync" });
    }
  }, [editor, externalSyncKey, value, references, registry]);

  // Close any open mention popup immediately if mentions are disabled (e.g. pure-generation model).
  useEffect(() => {
    if (!mentionsEnabled) {
      setPopup(INITIAL_POPUP);
    }
  }, [mentionsEnabled]);

  // Lock editor read-only while prompt polishing is in progress so the user
  // cannot mutate the underlying prompt before the stream finishes or cancels.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.setEditable(!optimizing);
    if (optimizing) {
      editor.commands.blur();
      setPopup(INITIAL_POPUP);
    }
  }, [editor, optimizing]);

  const hasActions = Boolean(onOptimize);
  const isStreamActive = Boolean(optimizing || streamPreview?.active);
  const [overlayVisible, setOverlayVisible] = useState(false);
  const [overlayClosing, setOverlayClosing] = useState(false);
  const streamScrollRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (isStreamActive) {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setOverlayVisible(true);
      setOverlayClosing(false);
      return;
    }
    if (!overlayVisible) return;
    setOverlayClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOverlayVisible(false);
      setOverlayClosing(false);
    }, 220);
  }, [isStreamActive, overlayVisible]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  const streamReasoning = streamPreview?.reasoning ?? "";
  const streamContent = streamPreview?.content ?? "";
  const hasStreamText = Boolean(streamReasoning || streamContent);

  useEffect(() => {
    const el = streamScrollRef.current;
    if (!el || !overlayVisible) return;
    el.scrollTop = el.scrollHeight;
  }, [overlayVisible, streamReasoning, streamContent]);

  const handleWandClick = () => {
    if (optimizing) {
      onCancelOptimize?.();
      return;
    }
    if (!onOptimize || !editor || editor.isDestroyed) return;
    const promptWithMentions = serializePromptWithMentions(
      editor.getJSON(),
      (resourceId, fallback) => registry.resolve(resourceId)?.label ?? fallback,
    );
    onOptimize(promptWithMentions);
  };

  return (
    <div
      className={`ps-prompt-shell${hasActions ? " has-actions" : ""}${optimizing ? " optimizing" : ""}`}
    >
      <div className="ps-prompt-scroll">
        <EditorContent editor={editor} />
      </div>
      {overlayVisible && (
        <div
          className={`ps-prompt-stream-overlay${overlayClosing ? " is-closing" : ""}`}
          aria-live="polite"
        >
          <div ref={streamScrollRef} className="ps-prompt-stream-scroll">
            {hasStreamText ? (
              <>
                {streamReasoning && (
                  <span className="ps-prompt-stream-reasoning">
                    {streamReasoning}
                  </span>
                )}
                {streamReasoning && streamContent ? "\n\n" : null}
                {streamContent && (
                  <span className="ps-prompt-stream-content">
                    {streamContent}
                  </span>
                )}
              </>
            ) : (
              <span className="ps-prompt-stream-placeholder">
                <PsSpinner size={12} strokeWidth={1.7} />
                <span>{t("prompt_opt_streaming_placeholder")}</span>
              </span>
            )}
          </div>
        </div>
      )}
      {hasActions && (
        <div
          className="ps-prompt-actions"
          onMouseDown={(e) => {
            if (!optimizing && e.target === e.currentTarget) {
              e.preventDefault();
              editor?.commands.focus("end");
            }
          }}
        >
          {optimizing ? (
            <button
              type="button"
              className="ps-prompt-action-btn ps-prompt-stop-btn"
              aria-label={t("btn_cancel_optimize_prompt")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail > 0) e.currentTarget.blur();
                onCancelOptimize?.();
              }}
            >
              <Square size={9} fill="currentColor" />
            </button>
          ) : (
            <>
              {canRevertOptimize && (
                <button
                  type="button"
                  className="ps-prompt-action-btn"
                  aria-label={t("btn_revert_prompt")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (e.detail > 0) e.currentTarget.blur();
                    onRevertOptimize?.();
                  }}
                >
                  <RotateCcw size={13} />
                </button>
              )}
              <button
                type="button"
                className="ps-prompt-action-btn ps-prompt-wand-btn"
                aria-label={t("btn_optimize_prompt")}
                disabled={!value.trim()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (e.detail > 0) e.currentTarget.blur();
                  handleWandClick();
                }}
              >
                <WandSparkles size={13} />
              </button>
            </>
          )}
        </div>
      )}
      <SuggestionPopup state={popup} />
    </div>
  );
}
