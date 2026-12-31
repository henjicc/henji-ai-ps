// Tools Tab: generic, capability-light utilities (e.g. quick save) distinct
// from the AI generation models. A `Tool` declares its own param schema and
// executes against the active document.

export type ToolParamType =
  | "checkbox"
  | "slider"
  | "select"
  | "textfield"
  | "number"
  | "save_target_list";

export interface ToolSelectOption {
  value: string;
  label: string;
}

export type ToolParamScalar = string | number | boolean;

export type ToolParamVisibleWhenValue = ToolParamScalar | ToolParamScalar[];

export type ToolParamVisibleWhen = Record<string, ToolParamVisibleWhenValue>;

export interface ToolParamDef {
  id: string;
  type: ToolParamType;
  label?: string;
  default?: unknown;
  options?: (string | ToolSelectOption)[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  visibleWhen?: ToolParamVisibleWhen;
}

function isToolParamScalar(v: unknown): v is ToolParamScalar {
  if (typeof v === "string" || typeof v === "boolean") return true;
  return typeof v === "number" && Number.isFinite(v);
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate and clone a declarative `visibleWhen` condition.
 * Returns `undefined` when omitted, malformed, or referencing an unknown param id
 * (when `validParamIds` is given), so invalid rules fail open.
 */
export function sanitizeToolParamVisibleWhen(
  raw: unknown,
  validParamIds?: ReadonlySet<string>,
): ToolParamVisibleWhen | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;

  const cleaned: ToolParamVisibleWhen = {};
  for (const [key, expected] of entries) {
    if (!key) return undefined;
    if (validParamIds && !validParamIds.has(key)) return undefined;
    if (isToolParamScalar(expected)) {
      cleaned[key] = expected;
      continue;
    }
    if (
      Array.isArray(expected) &&
      expected.length > 0 &&
      expected.every(isToolParamScalar)
    ) {
      cleaned[key] = [...expected];
      continue;
    }
    return undefined;
  }
  return cleaned;
}

/**
 * Single TS authority for evaluating declarative `visibleWhen` rules on tool parameters.
 * Multiple keys are ANDed, array values are ORed, and values are compared strictly
 * as string / number / boolean (falling back to the referenced param's `default`).
 * Omitted, malformed, or unknown-id rules always evaluate to `true`.
 */
export function isToolParamVisible(
  def: ToolParamDef,
  allParams: readonly ToolParamDef[],
  values?: Record<string, unknown> | null,
): boolean {
  const raw = (def as { visibleWhen?: unknown }).visibleWhen;
  if (raw === undefined || raw === null) return true;

  const byId = new Map<string, ToolParamDef>();
  for (const p of allParams) {
    if (p && typeof p.id === "string" && p.id) {
      byId.set(p.id, p);
    }
  }
  const rule = sanitizeToolParamVisibleWhen(raw, new Set(byId.keys()));
  if (!rule) return true;

  for (const [refId, expected] of Object.entries(rule)) {
    const refDef = byId.get(refId)!;
    const hasCurrent =
      values != null &&
      Object.prototype.hasOwnProperty.call(values, refId) &&
      values[refId] !== undefined &&
      values[refId] !== null;
    const actual = hasCurrent ? values![refId] : refDef.default;
    if (!isToolParamScalar(actual)) return false;
    if (Array.isArray(expected)) {
      if (!expected.some((candidate) => actual === candidate)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

/** A folder the user picked, kept as a persistent UXP token for later reuse. */
export interface SaveTarget {
  name: string;
  nativePath?: string;
  token: string;
}

export interface ToolExecuteParams {
  [key: string]: unknown;
  /** Set when executed via a save-target-list row's inline action button. */
  _actionTarget?: SaveTarget;
}

export interface ToolConfirmPrompt {
  message: string;
  label: string;
}

export interface ToolResult {
  success: boolean;
  message?: string;
  confirm?: ToolConfirmPrompt;
}

export interface Tool {
  id: string;
  readonly name: string;
  readonly description: string;
  hideRunButton?: boolean;
  /** When true, the Tools tab renders a dedicated component for this tool
   *  (looked up by id) instead of the generic `parameters`-driven form. */
  custom?: boolean;
  readonly parameters: ToolParamDef[];
  execute(params: ToolExecuteParams): Promise<ToolResult>;
}
