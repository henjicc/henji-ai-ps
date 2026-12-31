const COPY_SUFFIX_RE = /[\s_-]+(?:拷贝|拷貝|副本|copy)(?:[\s_-]*\d+)?\s*$/i;
const READ_BATCH_SIZE = 50;
const CONFIRM_PREVIEW_LIMIT = 5;

const PIXEL_LAYER_KINDS = new Set(["pixel", "normal"]);
const RENAME_MODES = new Set(["affix", "replace", "number", "strip-copy"]);

export async function runTool(ctx, toolId, params) {
  if (!ctx?.ps) {
    return { success: false, message: "未获得 Photoshop 访问权限" };
  }
  const doc = ctx.ps.getActiveDocument();
  if (!doc) {
    return { success: false, message: "请先打开一个文档" };
  }

  if (toolId === "batch-rename") {
    return runBatchRename(ctx, doc, params || {});
  }
  if (toolId === "clean-layers") {
    return runCleanLayers(ctx, params || {});
  }
  return { success: false, message: `未知工具：${toolId}` };
}

function getParentId(layer, byId) {
  return layer.parentId != null && byId.has(layer.parentId) ? layer.parentId : null;
}

function buildLayerIndex(layers) {
  const byId = new Map();
  for (const layer of layers) {
    if (layer && typeof layer.id === "number") {
      byId.set(layer.id, layer);
    }
  }
  const childrenByParent = new Map([[null, []]]);
  for (const layer of byId.values()) {
    const parentKey = getParentId(layer, byId);
    let siblings = childrenByParent.get(parentKey);
    if (!siblings) {
      siblings = [];
      childrenByParent.set(parentKey, siblings);
    }
    siblings.push(layer);
  }
  return { byId, childrenByParent };
}

function getAncestorIds(layer, byId) {
  const ancestors = [];
  const seen = new Set([layer.id]);
  let parentId = getParentId(layer, byId);
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId);
    ancestors.push(parentId);
    parentId = getParentId(byId.get(parentId), byId);
  }
  return ancestors;
}

function isDescriptorError(entry) {
  return Boolean(
    entry &&
      typeof entry === "object" &&
      typeof entry._obj === "string" &&
      entry._obj.toLowerCase() === "error",
  );
}

function readEnumValue(val) {
  if (typeof val === "string") return val;
  if (val && typeof val === "object" && typeof val._value === "string") return val._value;
  return "";
}

function readUnitNumber(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (val && typeof val === "object" && typeof val._value === "number" && Number.isFinite(val._value)) {
    return val._value;
  }
  return null;
}

function readBoundsSize(bounds) {
  if (!bounds || typeof bounds !== "object") return null;
  const w = readUnitNumber(bounds.width);
  const h = readUnitNumber(bounds.height);
  if (w !== null && h !== null) {
    return { width: w, height: h };
  }
  const l = readUnitNumber(bounds.left);
  const t = readUnitNumber(bounds.top);
  const r = readUnitNumber(bounds.right);
  const b = readUnitNumber(bounds.bottom);
  if (l === null || t === null || r === null || b === null) return null;
  return { width: r - l, height: b - t };
}

function hasAnyLayerLock(locking) {
  if (!locking || typeof locking !== "object") return false;
  return Boolean(
    locking.protectAll ||
      locking.protectComposite ||
      locking.protectPosition ||
      locking.protectTransparency,
  );
}

function hasLayerMasksOrEffects(desc) {
  if (!desc || typeof desc !== "object") return true;
  return Boolean(
    desc.hasUserMask === true ||
      desc.hasVectorMask === true ||
      desc.hasFilterMask === true ||
      (desc.layerEffects && typeof desc.layerEffects === "object"),
  );
}

async function queryLayerDescriptors(ps, layerIds, property) {
  const resultMap = new Map();
  for (let i = 0; i < layerIds.length; i += READ_BATCH_SIZE) {
    const chunk = layerIds.slice(i, i + READ_BATCH_SIZE);
    const descriptors = chunk.map((id) => ({
      _obj: "get",
      _target: property
        ? [{ _property: property }, { _ref: "layer", _id: id }]
        : [{ _ref: "layer", _id: id }],
      _options: { dialogOptions: "dontDisplay" },
    }));
    let results;
    try {
      results = await ps.batchPlay(descriptors, {});
    } catch {
      for (const id of chunk) resultMap.set(id, null);
      continue;
    }
    for (let j = 0; j < chunk.length; j++) {
      const entry = Array.isArray(results) ? results[j] : null;
      resultMap.set(
        chunk[j],
        entry && typeof entry === "object" && !isDescriptorError(entry) ? entry : null,
      );
    }
  }
  return resultMap;
}

function getSelectedLayers(layers, doc) {
  if (layers.some((layer) => typeof layer.selected === "boolean")) {
    return layers.filter((layer) => layer.selected === true);
  }
  if (Array.isArray(doc?.selectedLayerIds) && doc.selectedLayerIds.length > 0) {
    const idSet = new Set(doc.selectedLayerIds);
    return layers.filter((layer) => idSet.has(layer.id));
  }
  return [];
}

function stripCopySuffix(name) {
  let current = name;
  while (COPY_SUFFIX_RE.test(current)) {
    const next = current.replace(COPY_SUFFIX_RE, "");
    if (!next.trim() || next === current) break;
    current = next;
  }
  return current;
}

function isBackgroundLayer(layer, desc) {
  const kind = String(layer.kind || "").toLowerCase();
  return Boolean(
    layer.isBackground ||
      desc?.background === true ||
      kind === "background" ||
      desc?.layerKind === 12,
  );
}

// Photoshop 允许在仅锁定位置/像素/透明像素时改名，仅全部锁定 (protectAll) 或祖先组全部锁定时禁止改名。
async function detectRenameLockedIds(ps, targets, byId) {
  const idsToCheck = new Set();
  for (const layer of targets) {
    if (layer.locked) idsToCheck.add(layer.id);
    for (const ancId of getAncestorIds(layer, byId)) {
      if (byId.get(ancId)?.locked) idsToCheck.add(ancId);
    }
  }
  if (idsToCheck.size === 0) return new Set();

  const descMap = await queryLayerDescriptors(ps, Array.from(idsToCheck), "layerLocking");
  const protectAllMap = new Map();
  for (const id of idsToCheck) {
    const desc = descMap.get(id);
    const locking = desc && typeof desc.layerLocking === "object" ? desc.layerLocking : desc;
    protectAllMap.set(
      id,
      locking && typeof locking.protectAll === "boolean"
        ? locking.protectAll
        : Boolean(byId.get(id)?.locked),
    );
  }

  const lockedIds = new Set();
  for (const layer of targets) {
    if (protectAllMap.get(layer.id) || getAncestorIds(layer, byId).some((id) => protectAllMap.get(id))) {
      lockedIds.add(layer.id);
    }
  }
  return lockedIds;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseStartNumber(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: 1 };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return { ok: true, value: 1 };
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num < 0) {
      return { ok: false, message: "起始编号必须是非负整数" };
    }
    return { ok: true, value: num };
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      return { ok: false, message: "起始编号必须是非负整数" };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, message: "起始编号必须是非负整数" };
}

async function runBatchRename(ctx, doc, params) {
  const mode = String(params.mode || "affix");
  if (!RENAME_MODES.has(mode)) {
    return { success: false, message: `不支持的重命名方式：${mode}` };
  }

  const prefix = params.prefix == null ? "" : String(params.prefix);
  const suffix = params.suffix == null ? "" : String(params.suffix);
  const findText = params.findText == null ? "" : String(params.findText);
  const replaceText = params.replaceText == null ? "" : String(params.replaceText);
  const useRegex = params.useRegex === true;
  const caseSensitive = params.caseSensitive !== false;
  const numberPrefix = params.numberPrefix == null ? "" : String(params.numberPrefix);
  const numberSuffix = params.numberSuffix == null ? "" : String(params.numberSuffix);

  let startNumber = 1;
  let replaceRegex = null;

  if (mode === "affix" && !prefix && !suffix) {
    return { success: false, message: "请输入前缀或后缀" };
  }
  if (mode === "replace") {
    if (!findText) {
      return { success: false, message: "请输入要查找的内容" };
    }
    if (useRegex) {
      const flags = caseSensitive ? "g" : "gi";
      try {
        replaceRegex = new RegExp(findText, flags);
      } catch (err) {
        const reason = err && err.message ? err.message : "";
        return {
          success: false,
          message: reason
            ? `正则表达式格式错误：${reason}`
            : "正则表达式格式错误，请检查查找内容",
        };
      }
    } else if (!caseSensitive) {
      replaceRegex = new RegExp(escapeRegExp(findText), "gi");
    }
  }
  if (mode === "number") {
    const parsedStart = parseStartNumber(params.startNumber);
    if (!parsedStart.ok) {
      return { success: false, message: parsedStart.message };
    }
    startNumber = parsedStart.value;
  }

  const rawLayers = await ctx.ps.getLayers();
  const layers = Array.isArray(rawLayers) ? rawLayers : [];
  const selected = getSelectedLayers(layers, doc);
  if (selected.length === 0) {
    return { success: false, message: "请先选中要重命名的图层" };
  }

  const { byId } = buildLayerIndex(layers);
  const nonBg = [];
  let skippedBackground = 0;
  for (const layer of selected) {
    if (isBackgroundLayer(layer, null)) {
      skippedBackground += 1;
    } else {
      nonBg.push(layer);
    }
  }

  const lockedIds = await detectRenameLockedIds(ctx.ps, nonBg, byId);
  const eligible = [];
  let skippedLocked = 0;
  for (const layer of nonBg) {
    if (lockedIds.has(layer.id)) {
      skippedLocked += 1;
    } else {
      eligible.push(layer);
    }
  }

  const maxSeq = eligible.length > 0 ? startNumber + eligible.length - 1 : startNumber;
  const padWidth = Math.max(2, String(maxSeq).length);
  const changes = [];
  let skippedUnchanged = 0;
  let skippedEmpty = 0;

  for (let i = 0; i < eligible.length; i++) {
    const layer = eligible[i];
    const oldName = String(layer.name ?? "");
    let nextName = oldName;

    if (mode === "affix") {
      nextName = `${prefix}${oldName}${suffix}`;
    } else if (mode === "replace") {
      if (useRegex) {
        replaceRegex.lastIndex = 0;
        nextName = oldName.replace(replaceRegex, replaceText);
      } else if (caseSensitive) {
        nextName = oldName.split(findText).join(replaceText);
      } else {
        replaceRegex.lastIndex = 0;
        // 回调函数返回值按字面插入，避免 $1 / $$ / $& 被当成特殊替换符。
        nextName = oldName.replace(replaceRegex, () => replaceText);
      }
    } else if (mode === "number") {
      const seq = String(startNumber + i).padStart(padWidth, "0");
      nextName = `${numberPrefix}${seq}${numberSuffix}`;
    } else if (mode === "strip-copy") {
      nextName = stripCopySuffix(oldName);
    }

    if (!nextName.trim()) {
      skippedEmpty += 1;
      continue;
    }
    if (nextName === oldName) {
      skippedUnchanged += 1;
      continue;
    }
    changes.push({ id: layer.id, name: nextName });
  }

  const notes = [];
  if (skippedBackground > 0) notes.push(`跳过 ${skippedBackground} 个背景图层`);
  if (skippedLocked > 0) notes.push(`跳过 ${skippedLocked} 个锁定图层`);
  if (skippedEmpty > 0) notes.push(`跳过 ${skippedEmpty} 个结果为空的图层`);

  if (changes.length === 0) {
    if (skippedUnchanged > 0 && notes.length === 0) {
      return { success: true, message: "选中图层名称均未变化" };
    }
    if (skippedUnchanged > 0) {
      notes.push(`${skippedUnchanged} 个名称未变化`);
    }
    const detail = notes.length > 0 ? `（${notes.join("，")}）` : "";
    return { success: true, message: `没有图层被重命名${detail}` };
  }

  const descriptors = changes.map((item) => ({
    _obj: "set",
    _target: [{ _ref: "layer", _id: item.id }],
    to: { _obj: "layer", name: item.name },
    _options: { dialogOptions: "dontDisplay" },
  }));

  const results = await ctx.ps.batchPlay(descriptors, { historyName: "批量重命名" });
  let succeeded = 0;
  let failed = 0;
  for (let i = 0; i < changes.length; i++) {
    const entry = Array.isArray(results) ? results[i] : null;
    if (isDescriptorError(entry)) {
      failed += 1;
    } else {
      succeeded += 1;
    }
  }

  if (skippedUnchanged > 0) notes.push(`${skippedUnchanged} 个名称未变化`);
  if (failed > 0) notes.push(`${failed} 个执行失败`);
  const detail = notes.length > 0 ? `（${notes.join("，")}）` : "";

  if (succeeded === 0) {
    return { success: false, message: `重命名失败${detail}` };
  }
  return { success: true, message: `已重命名 ${succeeded} 个图层${detail}` };
}

function isGroupLayer(layer, desc, childrenByParent) {
  const kind = String(layer.kind || "").toLowerCase();
  return Boolean(
    kind === "group" ||
      desc?.layerKind === 7 ||
      readEnumValue(desc?.layerSection) === "layerSectionStart" ||
      (childrenByParent.get(layer.id)?.length || 0) > 0,
  );
}

// 严格采用 fail-closed：无法从描述符确认无蒙版、无样式、纯像素且 0x0 边界时一律不当空图层。
function isVerifiedEmptyPixelLayer(layer, desc) {
  if (!desc || typeof desc !== "object") return false;
  const kind = String(layer.kind || "").toLowerCase();
  if (!PIXEL_LAYER_KINDS.has(kind)) return false;
  if (typeof desc.layerKind === "number" && desc.layerKind !== 1) return false;
  if (desc.textKey || desc.smartObject || desc.smartObjectMore || desc.adjustment) return false;
  const section = readEnumValue(desc.layerSection);
  if (section && section !== "layerSectionContent") return false;

  if (desc.hasUserMask !== false || desc.hasVectorMask !== false || desc.hasFilterMask === true) {
    return false;
  }
  if (desc.layerEffects && typeof desc.layerEffects === "object") return false;

  const sizes = [];
  for (const raw of [layer.bounds, desc.bounds, desc.boundsNoEffects]) {
    if (raw === undefined) continue;
    const size = readBoundsSize(raw);
    if (!size) return false;
    sizes.push(size);
  }
  return sizes.length > 0 && sizes.every((s) => s.width === 0 && s.height === 0);
}

function collectSubtreeIds(groupId, childrenByParent) {
  const out = [];
  const stack = [...(childrenByParent.get(groupId) || [])];
  while (stack.length > 0) {
    const cur = stack.pop();
    out.push(cur.id);
    const children = childrenByParent.get(cur.id);
    if (children?.length) {
      for (const child of children) stack.push(child);
    }
  }
  return out;
}

function countGroupDescendants(groupId, childrenByParent, metaById) {
  let layerCount = 0;
  let subGroupCount = 0;
  for (const id of collectSubtreeIds(groupId, childrenByParent)) {
    if (metaById.get(id)?.isGroup) {
      subGroupCount += 1;
    } else {
      layerCount += 1;
    }
  }
  return { layerCount, subGroupCount };
}

function formatGroupInterior(counts) {
  if (counts.layerCount > 0 && counts.subGroupCount > 0) {
    return `含组内 ${counts.layerCount} 个图层、${counts.subGroupCount} 个子组`;
  }
  if (counts.layerCount > 0) {
    return `含组内 ${counts.layerCount} 个图层`;
  }
  if (counts.subGroupCount > 0) {
    return `含组内 ${counts.subGroupCount} 个子组`;
  }
  return "空组";
}

function findDeleteRootId(layerId, byId, deleteIdSet) {
  let curId = layerId;
  const seen = new Set();
  while (curId !== null && !seen.has(curId)) {
    if (deleteIdSet.has(curId)) return curId;
    seen.add(curId);
    const layer = byId.get(curId);
    curId = layer ? getParentId(layer, byId) : null;
  }
  return null;
}

async function planCleanup(ps, layers, opts) {
  const { byId, childrenByParent } = buildLayerIndex(layers);
  const descMap = await queryLayerDescriptors(ps, layers.map((l) => l.id), null);

  const metaById = new Map();
  for (const layer of layers) {
    const desc = descMap.get(layer.id) ?? null;
    const isGroup = isGroupLayer(layer, desc, childrenByParent);
    const isLockedSelf = Boolean(layer.locked || hasAnyLayerLock(desc?.layerLocking));
    const isHardProtected =
      desc === null ||
      isBackgroundLayer(layer, desc) ||
      desc.artboardEnabled === true ||
      isLockedSelf;
    metaById.set(layer.id, {
      desc,
      isGroup,
      isLockedSelf,
      isClipped: desc === null ? null : Boolean(desc.group === true),
      isHardProtected,
      isEmptyPixel: false,
      canDeleteAsEmptyGroup: false,
    });
  }

  const protectedIds = new Set();
  for (const layer of layers) {
    const meta = metaById.get(layer.id);
    if (getAncestorIds(layer, byId).some((ancId) => metaById.get(ancId)?.isLockedSelf)) {
      meta.isHardProtected = true;
    }
    if (meta.isHardProtected) {
      protectedIds.add(layer.id);
    } else if (meta.isGroup) {
      meta.canDeleteAsEmptyGroup = !hasLayerMasksOrEffects(meta.desc);
    } else {
      meta.isEmptyPixel = isVerifiedEmptyPixelLayer(layer, meta.desc);
    }
  }

  const evaluateMarks = () => {
    const marks = new Map();
    const coveredByHiddenGroup = new Set();
    const rootChildren = childrenByParent.get(null) || [];

    const markHiddenGroups = (siblings) => {
      for (const layer of siblings) {
        const meta = metaById.get(layer.id);
        const children = childrenByParent.get(layer.id) || [];
        if (meta.isGroup && opts.hiddenLayers && layer.visible === false && !protectedIds.has(layer.id)) {
          const descIds = collectSubtreeIds(layer.id, childrenByParent);
          if (!descIds.some((id) => protectedIds.has(id))) {
            if (descIds.length === 0 && opts.emptyGroups && meta.canDeleteAsEmptyGroup) {
              marks.set(layer.id, "emptyGroup");
            } else {
              marks.set(layer.id, "hiddenGroup");
              for (const id of descIds) coveredByHiddenGroup.add(id);
            }
            continue;
          }
        }
        if (children.length > 0) {
          markHiddenGroups(children);
        }
      }
    };
    markHiddenGroups(rootChildren);

    for (const layer of layers) {
      if (marks.has(layer.id) || coveredByHiddenGroup.has(layer.id) || protectedIds.has(layer.id)) {
        continue;
      }
      const meta = metaById.get(layer.id);
      if (meta.isGroup) continue;
      if (opts.emptyLayers && meta.isEmptyPixel) {
        marks.set(layer.id, "emptyLayer");
      } else if (opts.hiddenLayers && layer.visible === false) {
        marks.set(layer.id, "hiddenLayer");
      }
    }

    if (opts.emptyGroups) {
      const markEmptyGroups = (siblings) => {
        for (const layer of siblings) {
          const children = childrenByParent.get(layer.id) || [];
          if (children.length > 0) {
            markEmptyGroups(children);
          }
          if (marks.has(layer.id) || coveredByHiddenGroup.has(layer.id) || protectedIds.has(layer.id)) {
            continue;
          }
          const meta = metaById.get(layer.id);
          if (!meta.isGroup || !meta.canDeleteAsEmptyGroup) continue;
          if (children.every((child) => marks.has(child.id) || coveredByHiddenGroup.has(child.id))) {
            marks.set(layer.id, "emptyGroup");
          }
        }
      };
      markEmptyGroups(rootChildren);
    }

    return { marks, coveredByHiddenGroup };
  };

  let keptLastLayer = false;
  let state = evaluateMarks();

  while (true) {
    let newlyProtected = false;
    for (const siblings of childrenByParent.values()) {
      for (let i = 0; i < siblings.length; i++) {
        const cur = siblings[i];
        if (!state.marks.has(cur.id) && !state.coveredByHiddenGroup.has(cur.id)) continue;
        if (metaById.get(cur.id).isClipped !== false) continue;
        for (let j = i - 1; j >= 0; j--) {
          const above = siblings[j];
          const aboveMeta = metaById.get(above.id);
          const aboveDeleted = state.marks.has(above.id) || state.coveredByHiddenGroup.has(above.id);
          if (aboveMeta.isClipped === null || (aboveMeta.isClipped && !aboveDeleted)) {
            if (!protectedIds.has(cur.id)) {
              protectedIds.add(cur.id);
              newlyProtected = true;
            }
            break;
          }
          if (!aboveMeta.isClipped) break;
        }
      }
    }

    if (newlyProtected) {
      state = evaluateMarks();
      continue;
    }

    const survivingCount = layers.filter(
      (l) => !state.marks.has(l.id) && !state.coveredByHiddenGroup.has(l.id),
    ).length;
    if (survivingCount === 0) {
      const rootChildren = childrenByParent.get(null) || [];
      let rescued = false;
      for (let i = rootChildren.length - 1; i >= 0; i--) {
        const candidate = rootChildren[i];
        if (!protectedIds.has(candidate.id)) {
          protectedIds.add(candidate.id);
          keptLastLayer = true;
          rescued = true;
          break;
        }
      }
      if (rescued) {
        state = evaluateMarks();
        continue;
      }
    }

    break;
  }

  const emptyLayers = [];
  const hiddenLayers = [];
  const emptyGroups = [];
  const hiddenGroups = [];
  const deleteIds = [];

  for (const layer of layers) {
    const reason = state.marks.get(layer.id);
    if (!reason) continue;

    if (reason === "emptyLayer") {
      emptyLayers.push(layer);
    } else if (reason === "hiddenLayer") {
      hiddenLayers.push(layer);
    } else if (reason === "emptyGroup") {
      emptyGroups.push(layer);
    } else if (reason === "hiddenGroup") {
      hiddenGroups.push({
        layer,
        counts: countGroupDescendants(layer.id, childrenByParent, metaById),
      });
    }

    const parentId = getParentId(layer, byId);
    const parentDeleted =
      parentId !== null && (state.marks.has(parentId) || state.coveredByHiddenGroup.has(parentId));
    if (!parentDeleted) {
      deleteIds.push(layer.id);
    }
  }

  const deleteIdSet = new Set(deleteIds);
  const rootIdByLayerId = new Map();
  for (const layerId of state.marks.keys()) {
    rootIdByLayerId.set(layerId, findDeleteRootId(layerId, byId, deleteIdSet));
  }

  return {
    emptyLayers,
    hiddenLayers,
    emptyGroups,
    hiddenGroups,
    deleteIds,
    rootIdByLayerId,
    keptLastLayer,
  };
}

function filterPlanByRootIds(plan, rootIds) {
  const keepLayer = (layer) => rootIds.has(plan.rootIdByLayerId.get(layer.id));
  return {
    emptyLayers: plan.emptyLayers.filter(keepLayer),
    hiddenLayers: plan.hiddenLayers.filter(keepLayer),
    emptyGroups: plan.emptyGroups.filter(keepLayer),
    hiddenGroups: plan.hiddenGroups.filter((item) => keepLayer(item.layer)),
  };
}

function summarizeCleanupPlan(plan) {
  const parts = [];
  if (plan.emptyLayers.length > 0) parts.push(`空图层 ${plan.emptyLayers.length} 个`);
  if (plan.hiddenLayers.length > 0) parts.push(`隐藏图层 ${plan.hiddenLayers.length} 个`);
  if (plan.emptyGroups.length > 0) parts.push(`空图层组 ${plan.emptyGroups.length} 个`);

  let hiddenGroupChildLayers = 0;
  let hiddenGroupSubGroups = 0;
  for (const item of plan.hiddenGroups) {
    hiddenGroupChildLayers += item.counts.layerCount;
    hiddenGroupSubGroups += item.counts.subGroupCount;
  }
  if (plan.hiddenGroups.length > 0) {
    const interior = formatGroupInterior({
      layerCount: hiddenGroupChildLayers,
      subGroupCount: hiddenGroupSubGroups,
    });
    parts.push(`隐藏图层组 ${plan.hiddenGroups.length} 个（${interior}）`);
  }

  const totalItems =
    plan.emptyLayers.length +
    plan.hiddenLayers.length +
    plan.emptyGroups.length +
    plan.hiddenGroups.length +
    hiddenGroupChildLayers +
    hiddenGroupSubGroups;

  const displayItems = [
    ...plan.emptyLayers.map((l) => l.name || "未命名图层"),
    ...plan.hiddenLayers.map((l) => l.name || "未命名图层"),
    ...plan.emptyGroups.map((g) => g.name || "未命名组"),
    ...plan.hiddenGroups.map(
      (item) => `${item.layer.name || "未命名组"}（${formatGroupInterior(item.counts)}）`,
    ),
  ];

  const previewList = displayItems.slice(0, CONFIRM_PREVIEW_LIMIT).join("、");
  const previewSuffix =
    displayItems.length > CONFIRM_PREVIEW_LIMIT ? ` 等 ${displayItems.length} 项` : "";

  return {
    summaryText: parts.join("、"),
    totalItems,
    previewText: `${previewList}${previewSuffix}`,
  };
}

async function runCleanLayers(ctx, params) {
  const opts = {
    emptyLayers: params.emptyLayers !== false,
    emptyGroups: params.emptyGroups !== false,
    hiddenLayers: params.hiddenLayers === true,
  };
  if (!opts.emptyLayers && !opts.emptyGroups && !opts.hiddenLayers) {
    return { success: false, message: "请至少勾选一项清理对象" };
  }

  const rawLayers = await ctx.ps.getLayers();
  const layers = Array.isArray(rawLayers) ? rawLayers : [];
  if (layers.length === 0) {
    return { success: true, message: "当前文档没有图层" };
  }

  const plan = await planCleanup(ctx.ps, layers, opts);
  if (plan.deleteIds.length === 0) {
    if (plan.keptLastLayer) {
      return { success: true, message: "没有可清理的图层（文档至少需保留一个图层）" };
    }
    return { success: true, message: "没有找到可清理的图层" };
  }

  const summary = summarizeCleanupPlan(plan);
  const lastNote = plan.keptLastLayer ? "，已自动保留文档最后一个图层" : "";

  if (params._confirmed !== true) {
    const totalNote = summary.totalItems > 1 ? `，共涉及 ${summary.totalItems} 项` : "";
    return {
      success: true,
      confirm: {
        message: `将清理${summary.summaryText}${totalNote}：${summary.previewText}${lastNote}`,
        label: "确认清理",
      },
    };
  }

  const descriptors = plan.deleteIds.map((id) => ({
    _obj: "delete",
    _target: [{ _ref: "layer", _id: id }],
    _options: { dialogOptions: "dontDisplay" },
  }));

  const results = await ctx.ps.batchPlay(descriptors, { historyName: "清理图层" });
  const succeededRootIds = new Set();
  let failed = 0;
  for (let i = 0; i < plan.deleteIds.length; i++) {
    const entry = Array.isArray(results) ? results[i] : null;
    if (isDescriptorError(entry)) {
      failed += 1;
    } else {
      succeededRootIds.add(plan.deleteIds[i]);
    }
  }

  if (succeededRootIds.size === 0) {
    return { success: false, message: "清理图层失败" };
  }

  const actualSummary =
    failed > 0 ? summarizeCleanupPlan(filterPlanByRootIds(plan, succeededRootIds)) : summary;
  const failNote = failed > 0 ? `（另有 ${failed} 项删除失败）` : "";
  return {
    success: true,
    message: `已清理${actualSummary.summaryText}${lastNote}${failNote}`,
  };
}
