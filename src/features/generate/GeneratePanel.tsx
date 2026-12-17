import { useEffect, useState } from "react";
import { app } from "../../photoshop/host";
import { createRatioSelection } from "../../photoshop/commands/selection";
import { ModelManager } from "../../core/models/model-manager";
import { getRatioPresets } from "../../infrastructure/storage";
import { t } from "../../i18n";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { runGenerationTask } from "../task-center/run-generation-task";
import { ReferenceImages } from "../edit/ReferenceImages";
import { AdvancedControls, initControls } from "../edit/AdvancedControls";
import type { EditControls } from "../edit/use-cases/run-edit-generation";
import { runGenerateGeneration } from "./use-cases/run-generate-generation";
import { resolveEffectiveRatios } from "../../core/use-cases/run-generation";
import {
  getEffectiveModelSettings,
  validateReferenceImageCount,
} from "../../core/models/model-channel";

const FOLLOW_SELECTION = "__follow__";

/** Generate (text-to-image) Tab. Selection only provides target size. */
export const GeneratePanel = () => {
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const listener = () => setAvailabilityTick((tick) => tick + 1);
    ModelManager.addListener(listener);
    return () => ModelManager.removeListener(listener);
  }, []);

  const models = ModelManager.getVisibleModels().filter(
    (m) => m.capabilities.generate !== false,
  );
  const preferred = ModelManager.getDefaultModelForTab("generate");
  const defaultId =
    preferred && models.some((m) => m.id === preferred.id)
      ? preferred.id
      : (models[0]?.id ?? "");

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [refImages, setRefImages] = useState<string[]>([]);
  const [ratioMode, setRatioMode] = useState<string>(FOLLOW_SELECTION);
  const [dynamicRatios, setDynamicRatios] = useState<string[] | null>(null);
  const [controls, setControls] = useState<EditControls>(() => {
    const m = ModelManager.getModel(defaultId);
    return m ? initControls(m) : {};
  });

  const model = ModelManager.getModel(modelId);
  const effectiveSettings = model
    ? getEffectiveModelSettings(model, controls.channel, false)
    : undefined;
  const genRefEnabled = Boolean(effectiveSettings?.refImagesEnabled);
  const genRefMax = effectiveSettings?.maxRefImages ?? 0;
  const hasGenRefImages = genRefEnabled && refImages.length > 0;
  const isSelectedModelAvailable = models.some((item) => item.id === modelId);

  useEffect(() => {
    if (!isSelectedModelAvailable && modelId !== defaultId) {
      setModelId(defaultId);
    }
  }, [defaultId, isSelectedModelAvailable, modelId]);

  useEffect(() => {
    if (model) setControls(initControls(model));
    setRatioMode(FOLLOW_SELECTION);
    setDynamicRatios(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  const modelParamsKey = JSON.stringify(controls.modelParams ?? {});
  useEffect(() => {
    if (!model?.resolveSupportedRatios) {
      setDynamicRatios(null);
      return;
    }
    let cancelled = false;
    void resolveEffectiveRatios(model, controls, false, hasGenRefImages)
      .then((resolved) => {
        if (cancelled) return;
        const next = resolved && resolved.length > 0 ? resolved : null;
        setDynamicRatios(next);
        if (next) {
          setRatioMode((current) =>
            current === FOLLOW_SELECTION || next.includes(current)
              ? current
              : FOLLOW_SELECTION,
          );
        }
      })
      .catch(() => {
        if (!cancelled) setDynamicRatios(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    model,
    controls.channel,
    controls.resolution,
    controls.qualitySelect,
    modelParamsKey,
    hasGenRefImages,
  ]);

  const patchControls = (patch: Partial<EditControls>) => {
    if (patch.channel) setRatioMode(FOLLOW_SELECTION);
    setControls((c) => ({ ...c, ...patch }));
  };

  // Ratio preset buttons: dynamically resolved SDK ratios when conditional, else model ratios or global presets.
  const ratioOptions =
    dynamicRatios && dynamicRatios.length > 0
      ? dynamicRatios
      : effectiveSettings?.supportedRatios &&
          effectiveSettings.supportedRatios.length > 0
        ? effectiveSettings.supportedRatios
        : getRatioPresets();

  const handleRatioClick = async (ratioStr: string) => {
    setRatioMode(ratioStr);
    try {
      await createRatioSelection(ratioStr);
    } catch (e) {
      console.warn("[GenTab] Failed to create ratio selection:", e);
    }
  };

  const handleGenerate = async () => {
    if (!model) return;
    if (genRefEnabled) {
      const refCheck = validateReferenceImageCount(
        model,
        refImages.length,
        false,
        controls.channel,
      );
      if (!refCheck.valid) {
        await app.showAlert(
          t("error_too_many_ref_images", {
            count: refCheck.count,
            max: refCheck.maxAllowed,
          }),
        );
        return;
      }
    }
    await runGenerationTask({
      tabType: "generate",
      modelId: model.id,
      prompt,
      generationOptions: { ...controls },
      feather: 0,
      maskMode: "selection",
      execute: (context) =>
        runGenerateGeneration({
          model,
          prompt,
          referenceImages: genRefEnabled ? refImages : [],
          controls,
          requestId: context.taskId,
          onPrepared: context.onPrepared,
          onPending: context.onPending,
          onToolResult: context.onToolResult,
          targetDocumentId: context.targetDocument.documentId,
          targetDocumentSize:
            context.targetDocument.width !== undefined &&
            context.targetDocument.height !== undefined
              ? {
                  width: context.targetDocument.width,
                  height: context.targetDocument.height,
                }
              : undefined,
          followSelection: ratioMode === FOLLOW_SELECTION,
          isCancelled: context.isCancelled,
        }),
      onNoDocument: async () => {
        await app.showAlert(t("error_no_doc"));
      },
      onGenerationError: async (msg) => {
        await app.showAlert(t("error_generate_failed") + `: ${msg}`);
      },
      onPlacementError: async (msg) => {
        await app.showAlert(t("error_place_failed") + `: ${msg}`);
      },
    });
  };

  return (
    <main
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
      }}
    >
      <div className="panel panel-scroll-area">
        <div>
          <sp-label>{t("label_model")}</sp-label>
          <SpPicker
            value={modelId}
            options={models.map((m) => ({
              value: m.id,
              label: `${m.provider} - ${m.name}`,
            }))}
            onChange={setModelId}
            style={{ width: "100%" }}
          />
          {models.length === 0 && (
            <sp-body size="XS" style={{ color: "#888", display: "block" }}>
              {t("info_no_available_models")}
            </sp-body>
          )}
        </div>

        {genRefEnabled && (
          <ReferenceImages
            images={refImages}
            maxImages={genRefMax}
            onChange={setRefImages}
          />
        )}

        <div>
          <sp-label>{t("label_ratio")}</sp-label>
          <div className="ratio-buttons">
            <sp-action-button
              size="s"
              className={
                "ratio-btn" +
                (ratioMode === FOLLOW_SELECTION ? " selected" : "")
              }
              onClick={() => setRatioMode(FOLLOW_SELECTION)}
            >
              {t("btn_follow_selection")}
            </sp-action-button>
            {ratioOptions.map((ratioStr) => (
              <sp-action-button
                key={ratioStr}
                size="s"
                className={
                  "ratio-btn" + (ratioMode === ratioStr ? " selected" : "")
                }
                onClick={() => handleRatioClick(ratioStr)}
              >
                {ratioStr}
              </sp-action-button>
            ))}
          </div>
        </div>

        <div>
          <sp-label>
            {model?.capabilities?.promptOptional
              ? t("label_prompt_optional")
              : t("label_prompt")}
          </sp-label>
          <SpTextfield
            multiline
            value={prompt}
            placeholder={
              model?.capabilities?.promptOptional
                ? t("placeholder_prompt_optional")
                : t("placeholder_prompt")
            }
            onChange={setPrompt}
            style={{ width: "100%" }}
          />
        </div>

        {model && (
          <AdvancedControls
            model={model}
            controls={controls}
            onChange={patchControls}
            hasImageInputs={refImages.length > 0}
          />
        )}
      </div>

      <div style={{ padding: "12px", flexShrink: 0 }}>
        <sp-button
          variant="cta"
          style={{ width: "100%" }}
          disabled={!model}
          onClick={handleGenerate}
        >
          {t("btn_generate")}
        </sp-button>
      </div>
    </main>
  );
};
