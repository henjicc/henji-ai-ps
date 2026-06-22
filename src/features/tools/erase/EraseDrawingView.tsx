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
    <main
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        padding: "12px",
        gap: "12px",
      }}
    >
      <sp-label style={{ fontWeight: "bold" }}>{t("title_erase_drawing")}</sp-label>
      <sp-body style={{ flex: 1, opacity: 0.8 }}>{t("erase_drawing_hint")}</sp-body>

      <div style={{ display: "flex", gap: "8px" }}>
        <sp-button
          variant="secondary"
          style={{ flex: 1 }}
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
