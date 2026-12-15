import { useMemo, useState } from "react";
import { app } from "../../../photoshop/host";
import { t } from "../../../i18n";
import { debounce } from "../../../shared/utils";
import { SpSlider } from "../../../shared/components/SpSlider";
import { useEraseStore } from "../../../store/erase-store";
import { applySelectionAdjustment } from "../../../photoshop/commands/erase-mask";
import {
  cancelSelectionAdjustment,
  confirmSelectionAdjustment,
} from "./use-cases/run-image-erase";

const MAX_ADJUST = 500;
// The underlying native slider widget has no proven support for a negative
// `min` (every other slider in this app uses a 0-based range) — rather than
// rely on that, the "大小" slider is driven 0..(2*MAX_ADJUST) internally and
// remapped to/from the signed -MAX_ADJUST..MAX_ADJUST value at the boundary,
// so 0 (its UI midpoint) reliably renders in the middle.
const SIZE_SLIDER_MAX = MAX_ADJUST * 2;
// PS round-trips a full document-modal call per slider tick; debounce so a
// drag doesn't flood it with calls.
const ADJUST_DEBOUNCE_MS = 100;

function formatSigned(n: number): string {
  return n > 0 ? `+${n}` : `${n}`;
}

/**
 * Full-page takeover for "使用现有选区": lets the user adjust the selection
 * with a live preview before submitting.
 *
 * "大小" is a single signed slider (drag right to expand, left to contract —
 * merging what would otherwise be two competing sliders into one). "平滑" is
 * applied on top of whatever the size slider currently is. Both always
 * recompute from the immutable base snapshot rather than from each other
 * (see `applySelectionAdjustment`), so touching them in any order — or
 * dragging one back to 0 — behaves predictably.
 */
export const EraseSelectionAdjustView = () => {
  const baseStencilLayerId = useEraseStore((s) => s.baseStencilLayerId);
  const documentId = useEraseStore((s) => s.documentId);
  const documentWidth = useEraseStore((s) => s.documentWidth);
  const documentHeight = useEraseStore((s) => s.documentHeight);
  const busy = useEraseStore((s) => s.busy);
  const [size, setSize] = useState(0);
  const [smooth, setSmooth] = useState(0);

  const applyDebounced = useMemo(
    () =>
      debounce((sz: number, sm: number) => {
        if (baseStencilLayerId == null || documentId == null) return;
        const target =
          documentWidth != null && documentHeight != null
            ? { documentId, width: documentWidth, height: documentHeight }
            : documentId;
        applySelectionAdjustment(baseStencilLayerId, sz, sm, target).catch(
          (err) => console.warn("[Erase] Failed to adjust selection", err),
        );
      }, ADJUST_DEBOUNCE_MS),
    [baseStencilLayerId, documentId, documentWidth, documentHeight],
  );

  const update = (patch: Partial<{ size: number; smooth: number }>) => {
    const next = {
      size: patch.size ?? size,
      smooth: patch.smooth ?? smooth,
    };
    setSize(next.size);
    setSmooth(next.smooth);
    applyDebounced(next.size, next.smooth);
  };

  const handleCancel = async () => {
    try {
      await cancelSelectionAdjustment();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(msg);
    }
  };

  const handleConfirm = async () => {
    try {
      await confirmSelectionAdjustment();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(msg);
    }
  };

  return (
    <main className="panel" style={{ height: "100%" }}>
      <sp-label style={{ fontWeight: "bold" }}>{t("title_erase_adjust_selection")}</sp-label>
      <sp-body style={{ opacity: 0.8 }}>{t("erase_adjust_selection_hint")}</sp-body>

      <div>
        <sp-label>
          {t("label_selection_size")}: {formatSigned(size)}
        </sp-label>
        <SpSlider
          min={0}
          max={SIZE_SLIDER_MAX}
          value={size + MAX_ADJUST}
          onChange={(v) => update({ size: v - MAX_ADJUST })}
        />
      </div>

      <div>
        <sp-label>
          {t("label_selection_smooth")}: {smooth}
        </sp-label>
        <SpSlider
          min={0}
          max={MAX_ADJUST}
          value={smooth}
          onChange={(v) => update({ smooth: v })}
        />
      </div>

      <div style={{ display: "flex" }}>
        <sp-button
          variant="secondary"
          style={{ flex: 1, marginRight: "12px" }}
          disabled={busy}
          onClick={handleCancel}
        >
          {t("btn_erase_cancel")}
        </sp-button>
        <sp-button
          variant="cta"
          style={{ flex: 1 }}
          disabled={busy}
          onClick={handleConfirm}
        >
          {busy ? t("btn_erase_confirming") : t("btn_erase_confirm")}
        </sp-button>
      </div>
    </main>
  );
};
