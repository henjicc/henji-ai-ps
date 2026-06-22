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
// PS round-trips a full document-modal call per slider tick; debounce so a
// drag doesn't flood it with calls.
const ADJUST_DEBOUNCE_MS = 100;

/**
 * Full-page takeover for "使用现有选区": lets the user expand/contract/smooth
 * the selection with a live preview before submitting. All three sliders
 * always recompute from the immutable base snapshot (not from each other),
 * so touching them in any order — or dragging one back to 0 — behaves
 * predictably (see `applySelectionAdjustment`).
 */
export const EraseSelectionAdjustView = () => {
  const baseStencilLayerId = useEraseStore((s) => s.baseStencilLayerId);
  const busy = useEraseStore((s) => s.busy);
  const [expand, setExpand] = useState(0);
  const [contract, setContract] = useState(0);
  const [smooth, setSmooth] = useState(0);

  const applyDebounced = useMemo(
    () =>
      debounce((e: number, c: number, s: number) => {
        if (baseStencilLayerId == null) return;
        applySelectionAdjustment(baseStencilLayerId, e, c, s).catch((err) =>
          console.warn("[Erase] Failed to adjust selection", err),
        );
      }, ADJUST_DEBOUNCE_MS),
    [baseStencilLayerId],
  );

  const update = (patch: Partial<{ expand: number; contract: number; smooth: number }>) => {
    const next = {
      expand: patch.expand ?? expand,
      contract: patch.contract ?? contract,
      smooth: patch.smooth ?? smooth,
    };
    setExpand(next.expand);
    setContract(next.contract);
    setSmooth(next.smooth);
    applyDebounced(next.expand, next.contract, next.smooth);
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
          {t("label_selection_expand")}: {expand}
        </sp-label>
        <SpSlider
          min={0}
          max={MAX_ADJUST}
          value={expand}
          onChange={(v) => update({ expand: v })}
        />
      </div>

      <div>
        <sp-label>
          {t("label_selection_contract")}: {contract}
        </sp-label>
        <SpSlider
          min={0}
          max={MAX_ADJUST}
          value={contract}
          onChange={(v) => update({ contract: v })}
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
