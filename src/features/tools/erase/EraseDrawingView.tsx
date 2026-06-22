import { app } from "../../../photoshop/host";
import { t } from "../../../i18n";
import { useEraseStore } from "../../../store/erase-store";
import { cancelErase, confirmErase } from "./use-cases/run-image-erase";

/** Full-page takeover while the red erase-mask layer is being painted. */
export const EraseDrawingView = () => {
  const busy = useEraseStore((s) => s.busy);

  const handleCancel = async () => {
    try {
      await cancelErase();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(msg);
    }
  };

  const handleConfirm = async () => {
    try {
      await confirmErase();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(msg);
    }
  };

  return (
    // UXP flex `gap` is unreliable here (see shared/styles/components.css),
    // so vertical spacing uses the `.panel` class's margin-bottom convention
    // and the button row uses an explicit margin instead of `gap`.
    <main className="panel" style={{ height: "100%" }}>
      <sp-label style={{ fontWeight: "bold" }}>{t("title_erase_drawing")}</sp-label>
      <sp-body style={{ flex: 1, opacity: 0.8 }}>{t("erase_drawing_hint")}</sp-body>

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
