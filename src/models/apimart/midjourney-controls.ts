import type {
  GenerateOptions,
  ModelUiControl,
  ModelUiControlContext,
  ModelUiControlValue,
} from "../../core/types";

const HD_VERSIONS = new Set(["8.2", "8.1"]);

function supportsHd(version: ModelUiControlValue | undefined): boolean {
  return HD_VERSIONS.has(String(version));
}

export const MIDJOURNEY_UI_CONTROLS: readonly ModelUiControl[] = [
  {
    id: "midjourneyVersion",
    labelKey: "label_mj_version",
    type: "picker",
    placement: "primary",
    defaultValue: "8.2",
    options: [
      { value: "8.2", label: "V8.2" },
      { value: "8.1", label: "V8.1" },
      { value: "7", label: "V7" },
      { value: "niji7", label: "Niji 7" },
      { value: "niji6", label: "Niji 6" },
    ],
  },
  {
    id: "resolution",
    labelKey: "label_resolution",
    type: "segments",
    placement: "primary",
    defaultValue: "1K",
    options: (values) => [
      { value: "1K", label: "1K" },
      ...(supportsHd(values.midjourneyVersion)
        ? [{ value: "2K", label: "2K" }]
        : []),
    ],
  },
  {
    id: "midjourneyStylize",
    labelKey: "label_mj_stylize",
    type: "slider",
    placement: "primary",
    defaultValue: 100,
    min: 0,
    max: 1000,
    step: 10,
  },
  {
    id: "midjourneySpeed",
    labelKey: "label_mj_speed",
    type: "picker",
    placement: "primary",
    defaultValue: "relax",
    options: [
      { value: "relax", labelKey: "option_mj_speed_relax" },
      { value: "fast", labelKey: "option_mj_speed_fast" },
      { value: "turbo", labelKey: "option_mj_speed_turbo" },
    ],
  },
  {
    id: "midjourneyImageWeight",
    labelKey: "label_mj_image_weight",
    type: "slider",
    placement: "primary",
    defaultValue: 1,
    min: 0,
    max: 3,
    step: 0.1,
    visibleWhen: (_values, context) => context.hasImageInputs,
  },
  {
    id: "midjourneyRaw",
    labelKey: "label_mj_raw",
    type: "toggle",
    placement: "advanced",
    defaultValue: false,
  },
  {
    id: "midjourneyQuality",
    labelKey: "label_quality",
    type: "picker",
    placement: "advanced",
    defaultValue: "1",
    options: [
      { value: "0.25", labelKey: "option_mj_quality_quarter" },
      { value: "0.5", labelKey: "option_mj_quality_half" },
      { value: "1", labelKey: "option_mj_quality_standard" },
      { value: "2", labelKey: "option_mj_quality_high" },
    ],
    visibleWhen: (values) => !supportsHd(values.midjourneyVersion),
  },
  {
    id: "midjourneyChaos",
    labelKey: "label_mj_chaos",
    type: "slider",
    placement: "advanced",
    defaultValue: 0,
    min: 0,
    max: 100,
    step: 1,
  },
  {
    id: "midjourneyWeird",
    labelKey: "label_mj_weird",
    type: "slider",
    placement: "advanced",
    defaultValue: 0,
    min: 0,
    max: 3000,
    step: 50,
  },
  {
    id: "midjourneyTile",
    labelKey: "label_mj_tile",
    type: "toggle",
    placement: "advanced",
    defaultValue: false,
  },
  {
    id: "midjourneyRepeat",
    labelKey: "label_mj_repeat",
    type: "slider",
    placement: "advanced",
    defaultValue: 1,
    min: 1,
    max: 4,
    step: 1,
    disabledWhen: (values) => values.midjourneySpeed === "relax",
    disabledHintKey: "info_mj_repeat_speed",
  },
];

export function normalizeMidjourneyUiControlValues(
  source: Record<string, ModelUiControlValue>,
  _context: ModelUiControlContext,
): Record<string, ModelUiControlValue> {
  const values = { ...source };
  if (supportsHd(values.midjourneyVersion)) values.midjourneyQuality = "1";
  else values.resolution = "1K";
  if (values.midjourneySpeed === "relax") values.midjourneyRepeat = 1;
  return values;
}

function numberInRange(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const number = Number(value);
  return Math.min(
    max,
    Math.max(min, Number.isFinite(number) ? number : fallback),
  );
}

export function createMidjourneyPayloadOptions(
  options: GenerateOptions,
  hasImages: boolean,
): Record<string, unknown> {
  const selectedVersion = String(options.midjourneyVersion || "8.2");
  const isNiji = selectedVersion === "niji7" || selectedVersion === "niji6";
  const version = isNiji
    ? selectedVersion.replace("niji", "")
    : selectedVersion;
  const speed = ["relax", "fast", "turbo"].includes(
    String(options.midjourneySpeed),
  )
    ? String(options.midjourneySpeed)
    : "relax";
  const requestedRepeat = Math.round(
    numberInRange(options.midjourneyRepeat, 1, 1, 4),
  );

  return {
    version,
    niji: isNiji,
    speed,
    quality:
      !supportsHd(selectedVersion) &&
      ["0.25", "0.5", "1", "2"].includes(
        String(options.midjourneyQuality),
      )
        ? String(options.midjourneyQuality)
        : "1",
    stylize: Math.round(numberInRange(options.midjourneyStylize, 100, 0, 1000)),
    chaos: Math.round(numberInRange(options.midjourneyChaos, 0, 0, 100)),
    weird: Math.round(numberInRange(options.midjourneyWeird, 0, 0, 3000)),
    raw: options.midjourneyRaw === true,
    tile: options.midjourneyTile === true,
    repeat: speed === "relax" ? 1 : requestedRepeat,
    hd: supportsHd(selectedVersion) && options.resolution === "2K",
    ...(hasImages
      ? {
          iw: numberInRange(options.midjourneyImageWeight, 1, 0, 3),
        }
      : {}),
  };
}
