import { useEffect, useState } from "react";
import {
  comfyModelOverrideKey,
  type ComfyPreflightResult,
} from "../../core/types/comfyui";
import { X } from "lucide-react";
import { t } from "../../i18n";
import { PsButton, PsSelect } from "./ui";

export function ComfyPreflightCard({
  result,
  submitLabel,
  busy = false,
  onApply,
  onDismiss,
}: {
  result: ComfyPreflightResult;
  submitLabel: string;
  busy?: boolean;
  onApply?: (overrides: Record<string, string>) => Promise<void> | void;
  onDismiss?: () => void;
}) {
  const [draftOverrides, setDraftOverrides] = useState<Record<string, string>>(
    () => {
      const init: Record<string, string> = {};
      for (const m of result.missingModels) {
        if (m.availableOptions && m.availableOptions.length > 0) {
          const key = comfyModelOverrideKey(m.classType, m.field, m.requested);
          init[key] = m.availableOptions[0];
        }
      }
      return init;
    },
  );

  useEffect(() => {
    const init: Record<string, string> = {};
    for (const m of result.missingModels) {
      if (m.availableOptions && m.availableOptions.length > 0) {
        const key = comfyModelOverrideKey(m.classType, m.field, m.requested);
        init[key] = m.availableOptions[0];
      }
    }
    setDraftOverrides(init);
  }, [result]);

  const hasReplaceableModels = result.missingModels.some(
    (m) => (m.availableOptions?.length ?? 0) > 0,
  );
  const canApply =
    Boolean(onApply) &&
    hasReplaceableModels &&
    Object.values(draftOverrides).some((v) => v.trim().length > 0);

  return (
    <div
      className="ps-list-card"
      style={{
        flexDirection: "column",
        alignItems: "stretch",
        gap: "8px",
        borderColor: "var(--ps-warning-border)",
        background: "var(--ps-warning-bg)",
      }}
      role="alert"
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <span className="ps-label ps-label-strong">
          {t("comfy_preflight_blocked_title")}
        </span>
        {onDismiss && (
          <PsButton
            variant="quiet"
            className="ps-task-icon-btn"
            title={t("btn_close")}
            disabled={busy}
            onClick={onDismiss}
          >
            <X size={12} />
          </PsButton>
        )}
      </div>

      {result.missingNodes.length > 0 && (
        <div className="ps-feedback error">
          {t("comfy_preflight_missing_nodes", {
            nodes: result.missingNodes.join(", "),
          })}
        </div>
      )}

      {result.missingModels.map((item) => {
        const key = comfyModelOverrideKey(
          item.classType,
          item.field,
          item.requested,
        );
        const options = item.availableOptions ?? [];
        const selected = draftOverrides[key] ?? "";
        return (
          <div key={key} className="ps-field" style={{ gap: "4px" }}>
            <div className="ps-feedback error">
              {t("comfy_preflight_missing_models", { models: item.requested })}
            </div>
            {options.length > 0 ? (
              <>
                <span className="ps-hint">
                  {t("comfy_preflight_select_local_model")}
                </span>
                <PsSelect
                  value={selected}
                  searchable
                  options={options.map((opt) => ({
                    value: opt,
                    label: opt,
                  }))}
                  onChange={(next) =>
                    setDraftOverrides((prev) => ({ ...prev, [key]: next }))
                  }
                  disabled={busy}
                />
              </>
            ) : (
              <span className="ps-hint">
                {t("comfy_preflight_no_local_models")}
              </span>
            )}
          </div>
        );
      })}

      {canApply && (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
          <PsButton
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => void onApply?.(draftOverrides)}
          >
            {submitLabel}
          </PsButton>
        </div>
      )}
    </div>
  );
}
