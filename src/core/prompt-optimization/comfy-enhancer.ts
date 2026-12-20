import type { BuiltinPromptEnhancerKind } from "./types";

export interface ComfyWorkflowNodeLike {
  class_type: string;
  inputs?: Record<string, unknown>;
}

/** Minimal structural slice of `HenjiWorkflowPackage` so core stays free of infrastructure imports. */
export interface ComfyWorkflowEnhancerInput {
  prompt: Record<string, ComfyWorkflowNodeLike>;
  binding: {
    inputs: {
      prompt?: { nodeId: string; field: string; kind?: string };
      negativePrompt?: { nodeId: string; field: string };
    };
    outputs: ReadonlyArray<{ nodeId: string }>;
  };
}

export interface ComfyPromptEnhancerDetection {
  nodeClasses: string[];
  activePromptNodeIds: string[];
  activeRewriters: string[];
  activeLayoutNodes: string[];
  hasBuiltinPromptEnhancer: boolean;
  builtinEnhancerKind?: BuiltinPromptEnhancerKind;
  hasEffectiveNegativePrompt: boolean;
}

interface ParsedLink {
  sourceNodeId: string;
  sourceSlot: number;
}

interface OutgoingEdge {
  sourceSlot: number;
  targetNodeId: string;
  targetField: string;
}

interface IncomingEdge {
  sourceNodeId: string;
  sourceSlot: number;
  targetField: string;
}

const IDEOGRAM_MAGIC_PROMPT_CLASSES = new Set<string>([
  "Ideogram46MagicPrompt",
]);

const GENERIC_PROMPT_REWRITER_CLASSES = new Set<string>([
  "TextGenerate",
  "TextGenerateV2",
  "TextGenerateLTX2Prompt",
  "DPMagicPrompt",
  "GeminiPromptEnhance",
  "WASH3PromptRewrite",
  "MagicPrompt",
  "PromptEnhance",
]);

const LAYOUT_PROMPT_NODE_CLASSES = new Set<string>([
  "Flux3LayoutPrompt",
  "MOSSImageLayoutPrompt",
  "BuildJsonPromptIdeogram",
]);

const CFG_SAMPLER_OR_GUIDER_CLASSES = new Set<string>([
  "KSampler",
  "KSamplerAdvanced",
  "SamplerCustom",
  "CFGGuider",
  "PerpNegGuider",
]);

const NEGATIVE_INPUT_FIELDS = new Set<string>([
  "negative",
  "negative_conditioning",
  "neg",
]);

const SAMPLER_NON_NEGATIVE_FIELDS = new Set<string>([
  "positive",
  "latent_image",
  "noise",
  "sigmas",
  "sampler",
  "model",
]);

function parseLink(raw: unknown): ParsedLink | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const [rawNodeId, rawSlot] = raw;
  if (typeof rawNodeId !== "string" && typeof rawNodeId !== "number") {
    return null;
  }
  const sourceNodeId = String(rawNodeId).trim();
  if (!sourceNodeId) return null;
  if (typeof rawSlot !== "number" || !Number.isInteger(rawSlot) || rawSlot < 0) {
    return null;
  }
  return { sourceNodeId, sourceSlot: rawSlot };
}

function getSuperLoaderPromptSlots(node: ComfyWorkflowNodeLike): Set<number> {
  const rawMedia = node.inputs?.media;
  if (typeof rawMedia === "string" && rawMedia.trim()) {
    try {
      const parsed = JSON.parse(rawMedia) as Record<string, unknown>;
      const outputNames = parsed._output_names;
      if (Array.isArray(outputNames)) {
        const slots = new Set<number>();
        outputNames.forEach((name, idx) => {
          if (typeof name === "string" && name.trim().toLowerCase() === "prompt") {
            slots.add(idx);
          }
        });
        if (slots.size > 0) return slots;
      }
    } catch {
      // Malformed media JSON falls back to the contract prompt output slot (1).
    }
  }
  return new Set([1]);
}

function resolveNumericInput(
  prompt: Record<string, ComfyWorkflowNodeLike>,
  raw: unknown,
): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  const link = parseLink(raw);
  if (!link) return undefined;
  const sourceNode = prompt[link.sourceNodeId];
  const value = sourceNode?.inputs?.value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return undefined;
}

function evaluateEffectiveNegativePrompt(
  pkg: ComfyWorkflowEnhancerInput,
  outgoing: Map<string, OutgoingEdge[]>,
  reverseReachable: Set<string>,
  outputNodeIds: Set<string>,
): boolean {
  const negBinding = pkg.binding.inputs.negativePrompt;
  if (!negBinding) return false;

  const negNode = pkg.prompt[negBinding.nodeId];
  if (!negNode || !reverseReachable.has(negBinding.nodeId)) {
    return false;
  }
  if (negNode.class_type === "ConditioningZeroOut") {
    return false;
  }

  // Handle unified nodes that directly accept both `negative_prompt` and `cfg`.
  if (negNode.inputs && "cfg" in negNode.inputs) {
    const directCfg = resolveNumericInput(pkg.prompt, negNode.inputs.cfg);
    return directCfg === undefined ? true : directCfg > 1;
  }

  const isDualPromptEncoder = Boolean(
    negNode.inputs &&
      "prompt" in negNode.inputs &&
      "negative_prompt" in negNode.inputs &&
      negBinding.field === "negative_prompt",
  );

  const visited = new Set<string>([negBinding.nodeId]);
  const queue: Array<{ nodeId: string; isStart: boolean }> = [
    { nodeId: negBinding.nodeId, isStart: true },
  ];

  let sawSamplerOrGuider = false;
  let foundEffectiveSampler = false;
  let reachedOutputWithoutSampler = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    let edges = outgoing.get(current.nodeId) ?? [];

    // Dual-output encoders (e.g. TextEncodeQwenImage21) emit positive on slot 0,
    // negative on slot 1, and latent on slot 2. Restrict the first hop to the
    // negative conditioning branch so latent/positive edges cannot bypass CFGGuider.
    if (current.isStart && isDualPromptEncoder) {
      const negEdges = edges.filter(
        (edge) =>
          NEGATIVE_INPUT_FIELDS.has(edge.targetField) || edge.sourceSlot === 1,
      );
      edges =
        negEdges.length > 0
          ? negEdges
          : edges.filter((edge) => !SAMPLER_NON_NEGATIVE_FIELDS.has(edge.targetField));
    }

    for (const edge of edges) {
      if (!reverseReachable.has(edge.targetNodeId)) continue;
      const target = pkg.prompt[edge.targetNodeId];
      if (!target) continue;

      if (target.class_type === "ConditioningZeroOut") {
        continue;
      }

      if (target.class_type === "BasicGuider") {
        sawSamplerOrGuider = true;
        continue;
      }

      if (target.class_type === "DualCFGGuider") {
        if (!NEGATIVE_INPUT_FIELDS.has(edge.targetField)) continue;
        sawSamplerOrGuider = true;
        const cfgMain = resolveNumericInput(pkg.prompt, target.inputs?.cfg_conds);
        const cfgNeg = resolveNumericInput(
          pkg.prompt,
          target.inputs?.cfg_cond2_negative,
        );
        if (
          cfgMain === undefined ||
          cfgMain > 1 ||
          (cfgNeg !== undefined && cfgNeg > 1)
        ) {
          foundEffectiveSampler = true;
        }
        continue;
      }

      const isCfgConsumer =
        CFG_SAMPLER_OR_GUIDER_CLASSES.has(target.class_type) ||
        Boolean(
          target.inputs && "cfg" in target.inputs && "negative" in target.inputs,
        );
      if (isCfgConsumer) {
        if (
          target.inputs &&
          "negative" in target.inputs &&
          !NEGATIVE_INPUT_FIELDS.has(edge.targetField)
        ) {
          continue;
        }
        sawSamplerOrGuider = true;
        const cfg = resolveNumericInput(pkg.prompt, target.inputs?.cfg);
        if (cfg === undefined || cfg > 1) {
          foundEffectiveSampler = true;
        }
        continue;
      }

      if (
        target.class_type === "SamplerCustomAdvanced" &&
        SAMPLER_NON_NEGATIVE_FIELDS.has(edge.targetField)
      ) {
        continue;
      }

      if (outputNodeIds.has(edge.targetNodeId)) {
        reachedOutputWithoutSampler = true;
        continue;
      }

      if (!visited.has(edge.targetNodeId)) {
        visited.add(edge.targetNodeId);
        queue.push({ nodeId: edge.targetNodeId, isStart: false });
      }
    }
  }

  if (foundEffectiveSampler) return true;
  if (sawSamplerOrGuider) return false;
  return reachedOutputWithoutSampler;
}

/**
 * Analyze a ComfyUI API prompt graph (`pkg.prompt`) along the active prompt-to-output
 * path to detect live built-in prompt rewriters, layout nodes, and whether negative
 * conditioning actually affects sampling (CFG > 1 and not zeroed out).
 */
export function detectActiveComfyPromptEnhancers(
  pkg: ComfyWorkflowEnhancerInput,
): ComfyPromptEnhancerDetection {
  const prompt = pkg.prompt ?? {};
  const outgoing = new Map<string, OutgoingEdge[]>();
  const incoming = new Map<string, IncomingEdge[]>();
  const nodeClassSet = new Set<string>();

  for (const [targetNodeId, node] of Object.entries(prompt)) {
    if (!node || typeof node.class_type !== "string") continue;
    const classType = node.class_type.trim();
    if (classType) nodeClassSet.add(classType);

    const inputs = node.inputs ?? {};
    const isStaticSwitch =
      classType === "ComfySwitchNode" && typeof inputs.switch === "boolean";
    const prunedSwitchBranch = isStaticSwitch
      ? inputs.switch
        ? "on_false"
        : "on_true"
      : null;

    for (const [inputField, rawValue] of Object.entries(inputs)) {
      if (classType === "ComfySwitchNode" && inputField === "switch") {
        continue;
      }
      if (prunedSwitchBranch && inputField === prunedSwitchBranch) {
        continue;
      }

      const link = parseLink(rawValue);
      if (!link || !prompt[link.sourceNodeId]) continue;

      const outList = outgoing.get(link.sourceNodeId) ?? [];
      outList.push({
        sourceSlot: link.sourceSlot,
        targetNodeId,
        targetField: inputField,
      });
      outgoing.set(link.sourceNodeId, outList);

      const inList = incoming.get(targetNodeId) ?? [];
      inList.push({
        sourceNodeId: link.sourceNodeId,
        sourceSlot: link.sourceSlot,
        targetField: inputField,
      });
      incoming.set(targetNodeId, inList);
    }
  }

  // 1. Reverse BFS from all bound outputs to discard dead/unconnected subgraphs.
  const outputNodeIds = new Set<string>();
  const reverseReachable = new Set<string>();
  const reverseQueue: string[] = [];

  for (const output of pkg.binding.outputs ?? []) {
    if (!output?.nodeId || !prompt[output.nodeId]) continue;
    outputNodeIds.add(output.nodeId);
    if (!reverseReachable.has(output.nodeId)) {
      reverseReachable.add(output.nodeId);
      reverseQueue.push(output.nodeId);
    }
  }

  while (reverseQueue.length > 0) {
    const nodeId = reverseQueue.shift()!;
    for (const edge of incoming.get(nodeId) ?? []) {
      if (!reverseReachable.has(edge.sourceNodeId)) {
        reverseReachable.add(edge.sourceNodeId);
        reverseQueue.push(edge.sourceNodeId);
      }
    }
  }

  // 2. Forward BFS from prompt input node, restricting HenjiccSuperLoader and
  //    HenjiccVisualPrompt to their text slots so `media -> image` paths do not
  //    falsely pull image-only nodes onto the prompt path.
  const forwardReachable = new Set<string>();
  const promptNodeId = pkg.binding.inputs.prompt?.nodeId;
  if (promptNodeId && prompt[promptNodeId]) {
    forwardReachable.add(promptNodeId);
    const forwardQueue: string[] = [promptNodeId];

    while (forwardQueue.length > 0) {
      const nodeId = forwardQueue.shift()!;
      const node = prompt[nodeId];
      if (!node) continue;

      const edges = outgoing.get(nodeId) ?? [];
      const superPromptSlots =
        node.class_type === "HenjiccSuperLoader"
          ? getSuperLoaderPromptSlots(node)
          : null;

      for (const edge of edges) {
        const targetNode = prompt[edge.targetNodeId];
        if (!targetNode) continue;

        if (superPromptSlots) {
          const isPromptSlot = superPromptSlots.has(edge.sourceSlot);
          const isVisualPromptBridge =
            targetNode.class_type === "HenjiccVisualPrompt";
          if (!isPromptSlot && !isVisualPromptBridge) continue;
        } else if (node.class_type === "HenjiccVisualPrompt") {
          if (edge.sourceSlot !== 0) continue;
        }

        if (!forwardReachable.has(edge.targetNodeId)) {
          forwardReachable.add(edge.targetNodeId);
          forwardQueue.push(edge.targetNodeId);
        }
      }
    }
  }

  // 3. Intersect forward and reverse sets to isolate active prompt-path nodes.
  const activePromptNodeIds = Array.from(forwardReachable)
    .filter((nodeId) => reverseReachable.has(nodeId))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const activeRewriterSet = new Set<string>();
  const activeLayoutSet = new Set<string>();
  let hasIdeogramMagicPrompt = false;

  for (const nodeId of activePromptNodeIds) {
    const classType = prompt[nodeId]?.class_type;
    if (!classType) continue;

    if (IDEOGRAM_MAGIC_PROMPT_CLASSES.has(classType)) {
      activeRewriterSet.add(classType);
      hasIdeogramMagicPrompt = true;
    } else if (GENERIC_PROMPT_REWRITER_CLASSES.has(classType)) {
      activeRewriterSet.add(classType);
    }

    if (LAYOUT_PROMPT_NODE_CLASSES.has(classType)) {
      activeLayoutSet.add(classType);
    }
  }

  const activeRewriters = Array.from(activeRewriterSet).sort();
  const activeLayoutNodes = Array.from(activeLayoutSet).sort();
  const hasBuiltinPromptEnhancer = activeRewriters.length > 0;
  const builtinEnhancerKind: BuiltinPromptEnhancerKind | undefined =
    hasIdeogramMagicPrompt
      ? "ideogram-magic-prompt"
      : hasBuiltinPromptEnhancer
        ? "generic-enhancer"
        : undefined;

  const hasEffectiveNegativePrompt = evaluateEffectiveNegativePrompt(
    pkg,
    outgoing,
    reverseReachable,
    outputNodeIds,
  );

  return {
    nodeClasses: Array.from(nodeClassSet).sort(),
    activePromptNodeIds,
    activeRewriters,
    activeLayoutNodes,
    hasBuiltinPromptEnhancer,
    builtinEnhancerKind,
    hasEffectiveNegativePrompt,
  };
}
