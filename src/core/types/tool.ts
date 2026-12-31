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
