import { useEffect, useState } from "react";
import { Save, Trash2 } from "lucide-react";
import { app, fs } from "../../photoshop/host";
import { ToolManager } from "../../tools";
import { getToolParams, saveToolParams } from "../../infrastructure/storage";
import { t } from "../../i18n";
import { UXPIcon } from "../../shared/components/UXPIcon";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { SpCheckbox } from "../../shared/components/SpCheckbox";
import { SpSlider } from "../../shared/components/SpSlider";
import type { SaveTarget, ToolParamDef } from "../../core/types/tool";
import { ImageErasePanel } from "./erase/ImageErasePanel";
import { RegistrationLabPanel } from "./registration/RegistrationLabPanel";
import { AutoMaskLabPanel } from "./auto-mask/AutoMaskLabPanel";
import { LayerDecompositionPanel } from "./layer-decomposition/LayerDecompositionPanel";
import { ImageUpscalePanel } from "./upscale/ImageUpscalePanel";

/* eslint-disable @typescript-eslint/no-explicit-any */

// Tools flagged `custom: true` render a dedicated component instead of the
// generic parameters form below, keyed by tool id.
const CUSTOM_TOOL_COMPONENTS: Record<string, React.ComponentType> = {
  "image-erase": ImageErasePanel,
  "registration-lab": RegistrationLabPanel,
  "auto-mask-lab": AutoMaskLabPanel,
  "layer-decomposition": LayerDecompositionPanel,
  "image-upscale": ImageUpscalePanel,
};

const normalizeOptions = (def: ToolParamDef) =>
  (def.options || []).map((o) =>
    typeof o === "string" ? { value: o, label: o } : o,
  );

/** Tools Tab: generic param-driven tool runner (currently: Quick Save). */
export const ToolsPanel = () => {
  const tools = ToolManager.getTools();
  const [toolId, setToolId] = useState<string>(tools[0]?.id ?? "");
  const [paramValues, setParamValues] = useState<Record<string, unknown>>({});
  const [running, setRunning] = useState(false);

  const tool = ToolManager.getTool(toolId);
  const CustomComponent = tool?.custom
    ? CUSTOM_TOOL_COMPONENTS[tool.id]
    : undefined;

  useEffect(() => {
    if (!tool || tool.custom) return;
    const saved = getToolParams(tool.id);
    const initial: Record<string, unknown> = {};
    tool.parameters.forEach((p) => {
      initial[p.id] = saved[p.id] !== undefined ? saved[p.id] : p.default;
    });
    setParamValues(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolId]);

  const patchParam = (id: string, value: unknown) => {
    setParamValues((v) => {
      const next = { ...v, [id]: value };
      if (tool) saveToolParams(tool.id, next);
      return next;
    });
  };

  const handleRun = async (overrideParams?: Record<string, unknown>) => {
    if (!tool) return;
    setRunning(true);
    try {
      const result = await tool.execute(overrideParams || paramValues);
      if (result?.message) console.log(`[Tools] ${result.message}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(`Error: ${msg}`);
    } finally {
      setRunning(false);
    }
  };

  const handleAddTarget = async () => {
    const targets = (paramValues.targets as SaveTarget[]) || [];
    try {
      const folder: any = await (fs as any).getFolder();
      if (!folder) return;
      const token = await fs.createPersistentToken(folder);
      patchParam("targets", [
        ...targets,
        { name: folder.name, nativePath: folder.nativePath, token },
      ]);
    } catch (e) {
      console.warn("[Tools] Folder selection cancelled or failed", e);
    }
  };

  const handleRemoveTarget = (index: number) => {
    const targets = [...((paramValues.targets as SaveTarget[]) || [])];
    targets.splice(index, 1);
    patchParam("targets", targets);
  };

  const handleSaveToTarget = (target: SaveTarget) => {
    handleRun({ ...paramValues, _actionTarget: target });
  };

  const renderParam = (def: ToolParamDef) => {
    const value = paramValues[def.id];

    if (def.type === "checkbox") {
      return (
        <SpCheckbox
          checked={Boolean(value)}
          onChange={(v) => patchParam(def.id, v)}
        >
          {def.label}
        </SpCheckbox>
      );
    }

    return (
      <div key={def.id}>
        {def.label && <sp-label>{def.label}</sp-label>}
        {def.type === "slider" && (
          <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            <SpSlider
              min={def.min ?? 0}
              max={def.max ?? 100}
              step={def.step ?? 1}
              value={Number(value ?? def.min ?? 0)}
              onChange={(v) => patchParam(def.id, v)}
            />
            <span
              style={{ minWidth: "24px", textAlign: "right", fontSize: "12px" }}
            >
              {Math.round(Number(value ?? 0))}
            </span>
          </div>
        )}
        {def.type === "select" && (
          <SpPicker
            value={String(value ?? "")}
            options={normalizeOptions(def)}
            onChange={(v) => patchParam(def.id, v)}
            style={{ width: "100%" }}
          />
        )}
        {(def.type === "textfield" || def.type === "number") && (
          <SpTextfield
            value={String(value ?? "")}
            placeholder={def.placeholder}
            onChange={(v) =>
              patchParam(def.id, def.type === "number" ? Number(v) : v)
            }
            style={{ width: "100%" }}
          />
        )}
        {def.type === "save_target_list" && (
          <div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "8px",
                marginBottom: "8px",
              }}
            >
              {((value as SaveTarget[]) || []).map((target, index) => (
                <div
                  key={target.token}
                  className="target-item"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    background: "var(--uxp-host-background-color-group)",
                    padding: "4px 8px",
                    borderRadius: "4px",
                  }}
                >
                  <span
                    title={target.nativePath || target.name}
                    style={{
                      flex: 1,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontSize: "11px",
                    }}
                  >
                    {target.name}
                  </span>
                  <sp-action-button
                    quiet
                    title={t("btn_save_to")}
                    onClick={() => handleSaveToTarget(target)}
                  >
                    <UXPIcon icon={Save} size={16} color="#2680eb" />
                  </sp-action-button>
                  <sp-action-button
                    quiet
                    title={t("btn_delete")}
                    onClick={() => handleRemoveTarget(index)}
                  >
                    <UXPIcon icon={Trash2} size={16} />
                  </sp-action-button>
                </div>
              ))}
            </div>
            <sp-button
              variant="secondary"
              style={{ width: "100%" }}
              onClick={handleAddTarget}
            >
              {"+ " + t("btn_add_target")}
            </sp-button>
          </div>
        )}
      </div>
    );
  };

  return (
    <main className="panel">
      <div>
        <sp-label>{t("label_tool_select")}</sp-label>
        <SpPicker
          value={toolId}
          options={tools.map((tl) => ({ value: tl.id, label: tl.name }))}
          onChange={setToolId}
          style={{ width: "100%" }}
        />
      </div>

      {CustomComponent ? (
        <CustomComponent />
      ) : (
        tool?.parameters.map((def) => renderParam(def))
      )}

      {!CustomComponent && !tool?.hideRunButton && (
        <sp-button
          variant="cta"
          style={{ width: "100%" }}
          disabled={running}
          onClick={() => handleRun()}
        >
          {running ? t("btn_running") : t("btn_run_tool")}
        </sp-button>
      )}
    </main>
  );
};
