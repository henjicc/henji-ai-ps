import { t } from "../i18n";

/** Model manager panel. Migrated in Phase 4. */
export const ModelManagerPanel = () => {
  return (
    <main style={{ padding: "12px" }}>
      <sp-heading>{t("title_model_manager")}</sp-heading>
      <sp-body>{t("info_model_manager_tip")}</sp-body>
    </main>
  );
};
