import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const HOST_JSX_PATH = path.resolve(
  __dirname,
  "../../installer/internal/psbridge/host.jsx",
);

interface MockLayerSpec {
  id: number;
  name: string;
  layerKind?: number;
  layerSection?: string;
  visible?: boolean;
  background?: boolean;
  artboardEnabled?: boolean;
  hasUserMask?: boolean;
  hasVectorMask?: boolean;
  group?: boolean;
  layerLocking?: Record<string, boolean>;
  layerEffects?: Record<string, unknown>;
  bounds?: { left: number; top: number; right: number; bottom: number } | null;
  boundsNoEffects?: { left: number; top: number; right: number; bottom: number } | null;
  textKey?: boolean;
}

function createHostJsxHarness(opts?: {
  layers?: MockLayerSpec[];
  activeLayerIds?: number[];
  selectionBounds?: [number, number, number, number];
  onExecuteAction?: (eventId: string, desc: Record<string, unknown>) => Record<string, unknown> | null;
  allowRollback?: boolean;
}) {
  const layers = opts?.layers ?? [];
  const activeLayerIds = opts?.activeLayerIds ?? [];
  const allowRollback = opts?.allowRollback !== false;

  const DescValueType = {
    BOOLEANTYPE: 1,
    INTEGERTYPE: 2,
    DOUBLETYPE: 3,
    UNITDOUBLE: 4,
    STRINGTYPE: 5,
    ENUMERATEDTYPE: 6,
    OBJECTTYPE: 7,
    LISTTYPE: 8,
    REFERENCETYPE: 9,
    ALIASTYPE: 10,
    CLASSTYPE: 11,
  };

  class MockDescriptor {
    private fields = new Map<string, { type: number; value: unknown; extra?: unknown }>();
    set(key: string, type: number, value: unknown, extra?: unknown) {
      this.fields.set(key, { type, value, extra });
    }
    get count() {
      return this.fields.size;
    }
    getKey(i: number) {
      return Array.from(this.fields.keys())[i];
    }
    hasKey(key: string) {
      return this.fields.has(key);
    }
    getType(key: string) {
      return this.fields.get(key)?.type;
    }
    getBoolean(key: string) {
      return Boolean(this.fields.get(key)?.value);
    }
    getInteger(key: string) {
      return Number(this.fields.get(key)?.value);
    }
    getDouble(key: string) {
      return Number(this.fields.get(key)?.value);
    }
    getUnitDoubleValue(key: string) {
      return Number(this.fields.get(key)?.value);
    }
    getUnitDoubleType(key: string) {
      return String(this.fields.get(key)?.extra ?? "#Pxl");
    }
    getString(key: string) {
      return String(this.fields.get(key)?.value ?? "");
    }
    getEnumerationValue(key: string) {
      return String(this.fields.get(key)?.value ?? "");
    }
    getEnumerationType(key: string) {
      return String(this.fields.get(key)?.extra ?? "");
    }
    getObjectValue(key: string) {
      return this.fields.get(key)?.value as MockDescriptor;
    }
    getObjectType(key: string) {
      return String(this.fields.get(key)?.extra ?? "");
    }
    getList(key: string) {
      return this.fields.get(key)?.value as MockList;
    }
    getReference(key: string) {
      return this.fields.get(key)?.value as MockReference;
    }
    putBoolean(k: string, v: boolean) {
      this.set(k, DescValueType.BOOLEANTYPE, v);
    }
    putInteger(k: string, v: number) {
      this.set(k, DescValueType.INTEGERTYPE, v);
    }
    putDouble(k: string, v: number) {
      this.set(k, DescValueType.DOUBLETYPE, v);
    }
    putUnitDouble(k: string, u: string, v: number) {
      this.set(k, DescValueType.UNITDOUBLE, v, u);
    }
    putString(k: string, v: string) {
      this.set(k, DescValueType.STRINGTYPE, v);
    }
    putEnumerated(k: string, t: string, v: string) {
      this.set(k, DescValueType.ENUMERATEDTYPE, v, t);
    }
    putObject(k: string, t: string, v: MockDescriptor) {
      this.set(k, DescValueType.OBJECTTYPE, v, t);
    }
    putList(k: string, v: MockList) {
      this.set(k, DescValueType.LISTTYPE, v);
    }
    putReference(k: string, v: MockReference) {
      this.set(k, DescValueType.REFERENCETYPE, v);
    }
    putPath(k: string, v: unknown) {
      this.set(k, DescValueType.ALIASTYPE, v);
    }
    putClass(k: string, v: string) {
      this.set(k, DescValueType.CLASSTYPE, v);
    }
    toPlain(): Record<string, unknown> {
      const out: Record<string, unknown> = {};
      for (const [k, f] of this.fields.entries()) {
        out[k] = f.value;
      }
      return out;
    }
  }

  class MockList {
    items: Array<{ type: number; value: unknown }> = [];
    get count() {
      return this.items.length;
    }
    getType(i: number) {
      return this.items[i].type;
    }
    getInteger(i: number) {
      return Number(this.items[i].value);
    }
    getDouble(i: number) {
      return Number(this.items[i].value);
    }
    getReference(i: number) {
      return this.items[i].value;
    }
    putInteger(v: number) {
      this.items.push({ type: DescValueType.INTEGERTYPE, value: v });
    }
    putString(v: string) {
      this.items.push({ type: DescValueType.STRINGTYPE, value: v });
    }
    putBoolean(v: boolean) {
      this.items.push({ type: DescValueType.BOOLEANTYPE, value: v });
    }
    putDouble(v: number) {
      this.items.push({ type: DescValueType.DOUBLETYPE, value: v });
    }
    putObject(_t: string, v: unknown) {
      this.items.push({ type: DescValueType.OBJECTTYPE, value: v });
    }
    putReference(v: unknown) {
      this.items.push({ type: DescValueType.REFERENCETYPE, value: v });
    }
    putList(v: unknown) {
      this.items.push({ type: DescValueType.LISTTYPE, value: v });
    }
  }

  class MockReference {
    entries: Array<{ kind: string; cls: string; val?: unknown }> = [];
    putProperty(cls: string, prop: string) {
      this.entries.push({ kind: "prop", cls, val: prop });
    }
    putIdentifier(cls: string, id: number) {
      this.entries.push({ kind: "id", cls, val: id });
    }
    putIndex(cls: string, idx: number) {
      this.entries.push({ kind: "index", cls, val: idx });
    }
    putEnumerated(cls: string, _t: string, v: string) {
      this.entries.push({ kind: "enum", cls, val: v });
    }
    putName(cls: string, name: string) {
      this.entries.push({ kind: "name", cls, val: name });
    }
    putClass(cls: string) {
      this.entries.push({ kind: "class", cls });
    }
    getDesiredClass() {
      return this.entries[0]?.cls ?? "";
    }
    getForm() {
      return this.entries[0]?.kind ?? "";
    }
    getIdentifier() {
      return Number(this.entries[0]?.val ?? 0);
    }
    getIndex() {
      return Number(this.entries[0]?.val ?? 0);
    }
    getName() {
      return String(this.entries[0]?.val ?? "");
    }
    getProperty() {
      return String(this.entries[0]?.val ?? "");
    }
    getEnumeratedType() {
      return "ordinal";
    }
    getEnumeratedValue() {
      return String(this.entries[0]?.val ?? "");
    }
    getContainer() {
      return null;
    }
  }

  const makeBoundsDesc = (b: { left: number; top: number; right: number; bottom: number }) => {
    const d = new MockDescriptor();
    d.putUnitDouble("Left", "#Pxl", b.left);
    d.putUnitDouble("Top ", "#Pxl", b.top);
    d.putUnitDouble("Rght", "#Pxl", b.right);
    d.putUnitDouble("Btom", "#Pxl", b.bottom);
    return d;
  };

  let currentHistoryId = 100;
  const suspendHistoryCalls: string[] = [];
  const rollbackTargets: number[] = [];

  const savedChannels: Array<{ remove: () => void }> = [];
  const mockDoc = {
    id: 1,
    name: "Test.psd",
    width: 800,
    height: 600,
    resolution: 72,
    bitsPerChannel: "BitsPerChannelType.EIGHT",
    mode: "DocumentMode.RGB",
    colorProfileName: "sRGB",
    historyStates: [{ name: "Open" }],
    activeHistoryState: null as unknown,
    activeLayer: {
      id: 42,
      name: "Layer 1",
      blendMode: "BlendMode.NORMAL",
      opacity: 100,
      visible: true,
      move: () => undefined,
    },
    channels: savedChannels,
    layerSets: {
      add() {
        return {
          id: 99,
          name: "",
          blendMode: "BlendMode.NORMAL",
          move: () => undefined,
        };
      },
    },
    selection: {
      get bounds() {
        if (opts?.selectionBounds) return opts.selectionBounds;
        throw new Error("no selection");
      },
      load() {
        // no-op in mock
      },
    },
    suspendHistory(name: string, script: string) {
      suspendHistoryCalls.push(name);
      vm.runInContext(script, ctx);
    },
  };
  mockDoc.activeHistoryState = mockDoc.historyStates[0];

  const hasBg = layers.some((l) => l.background);
  // ExtendScript layer indices go from top (count) down to bottom (0 if bg else 1).
  const layerByIndex = new Map<number, MockLayerSpec>();
  const startIdx = hasBg ? 0 : 1;
  for (let i = 0; i < layers.length; i++) {
    const idx = startIdx + (layers.length - 1 - i);
    layerByIndex.set(idx, layers[i]);
  }
  const numberOfLayers = hasBg ? layers.length - 1 : layers.length;

  const sandbox: Record<string, unknown> = {
    $: { global: {} as Record<string, unknown> },
    File: function MockFile(this: { fsName: string }, p: string) {
      this.fsName = p;
    },
    BlendMode: { NORMAL: "BlendMode.NORMAL" },
    ElementPlacement: { INSIDE: "inside", PLACEBEFORE: "placeBefore" },
    DialogModes: { NO: 3 },
    Units: { PIXELS: 1 },
    BitsPerChannelType: { EIGHT: "BitsPerChannelType.EIGHT", SIXTEEN: "BitsPerChannelType.SIXTEEN", THIRTYTWO: "BitsPerChannelType.THIRTYTWO" },
    DescValueType,
    ReferenceFormType: { IDENTIFIER: "id", INDEX: "index", NAME: "name", PROPERTY: "prop", ENUMERATED: "enum", CLASSTYPE: "class" },
    ActionDescriptor: MockDescriptor,
    ActionList: MockList,
    ActionReference: MockReference,
    charIDToTypeID: (s: string) => s,
    stringIDToTypeID: (s: string) => s,
    typeIDToStringID: (s: string) => s,
    typeIDToCharID: (s: string) => s,
    app: {
      version: "22.5.0",
      displayDialogs: 3,
      preferences: { rulerUnits: 1 },
      documents: [mockDoc],
      activeDocument: mockDoc,
      foregroundColor: { rgb: { red: 0, green: 0, blue: 0 } },
    },
    executeActionGet(ref: MockReference) {
      const prop = ref.entries.find((e) => e.kind === "prop")?.val;
      const cls = ref.entries[ref.entries.length - 1]?.cls;
      if (prop === "ID" && cls === "historyState") {
        const d = new MockDescriptor();
        d.putInteger("ID", currentHistoryId);
        return d;
      }
      if (prop === "layerID") {
        const d = new MockDescriptor();
        d.putInteger("layerID", 42);
        return d;
      }
      if (prop === "smartObjectMore") {
        const d = new MockDescriptor();
        const so = new MockDescriptor();
        const tr = new MockList();
        for (const v of [0, 0, 100, 0, 100, 100, 0, 100]) {
          tr.putDouble(v);
        }
        so.putList("transform", tr);
        const sz = new MockDescriptor();
        sz.putDouble("Wdth", 100);
        sz.putDouble("Hght", 100);
        so.putObject("size", "size", sz);
        d.putObject("smartObjectMore", "smartObjectMore", so);
        return d;
      }
      if (prop === "numberOfLayers") {
        const d = new MockDescriptor();
        d.putInteger("numberOfLayers", numberOfLayers);
        return d;
      }
      if (prop === "hasBackgroundLayer") {
        const d = new MockDescriptor();
        d.putBoolean("hasBackgroundLayer", hasBg);
        return d;
      }
      if (prop === "targetLayersIDs") {
        const d = new MockDescriptor();
        const list = new MockList();
        for (const id of activeLayerIds) {
          const lr = new MockReference();
          lr.putIdentifier("Lyr ", id);
          list.putReference(lr);
        }
        d.putList("targetLayersIDs", list);
        return d;
      }
      if (prop === "kuiBrightnessLevel" || prop === "hostLocale" || prop === "tool") {
        return new MockDescriptor();
      }
      const idxEntry = ref.entries.find((e) => e.kind === "index" && e.cls === "Lyr ");
      if (idxEntry) {
        const spec = layerByIndex.get(Number(idxEntry.val));
        if (!spec) throw new Error("missing layer index " + idxEntry.val);
        const d = new MockDescriptor();
        d.putInteger("layerID", spec.id);
        d.putString("name", spec.name);
        d.putInteger("layerKind", spec.layerKind ?? 1);
        d.putEnumerated("layerSection", "layerSectionType", spec.layerSection ?? "layerSectionContent");
        d.putBoolean("visible", spec.visible !== false);
        d.putBoolean("background", Boolean(spec.background));
        d.putBoolean("artboardEnabled", Boolean(spec.artboardEnabled));
        d.putBoolean("hasUserMask", Boolean(spec.hasUserMask));
        d.putBoolean("hasVectorMask", Boolean(spec.hasVectorMask));
        d.putInteger("opacity", 255);
        if (spec.group !== undefined) {
          d.putBoolean("group", spec.group);
        }
        if (spec.layerLocking) {
          const ld = new MockDescriptor();
          for (const [k, v] of Object.entries(spec.layerLocking)) {
            ld.putBoolean(k, v);
          }
          d.putObject("layerLocking", "layerLocking", ld);
        }
        if (spec.layerEffects) {
          const fx = new MockDescriptor();
          for (const [k, v] of Object.entries(spec.layerEffects)) {
            if (typeof v === "number") fx.putUnitDouble(k, "#Prc", v);
            else fx.putBoolean(k, Boolean(v));
          }
          d.putObject("layerEffects", "layerEffects", fx);
        }
        if (spec.bounds) {
          d.putObject("bounds", "rectangle", makeBoundsDesc(spec.bounds));
        }
        if (spec.boundsNoEffects) {
          d.putObject("boundsNoEffects", "rectangle", makeBoundsDesc(spec.boundsNoEffects));
        }
        if (spec.textKey) {
          d.putObject("textKey", "textLayer", new MockDescriptor());
        }
        return d;
      }
      return new MockDescriptor();
    },
    executeAction(eventId: string, desc: MockDescriptor) {
      if (eventId === "select" && desc.hasKey("null")) {
        const ref = desc.getReference("null");
        const histIdEntry = ref?.entries.find((e) => e.cls === "HstS" && e.kind === "id");
        if (histIdEntry) {
          const targetId = Number(histIdEntry.val);
          rollbackTargets.push(targetId);
          if (!allowRollback) {
            throw new Error("history state unavailable");
          }
          currentHistoryId = targetId;
          return new MockDescriptor();
        }
      }
      if (eventId === "duplicate") {
        savedChannels.push({ remove: () => undefined });
      }
      if (opts?.onExecuteAction) {
        const plain = desc.toPlain();
        const res = opts.onExecuteAction(eventId, plain);
        currentHistoryId += 1;
        if (!res) return null;
        const out = new MockDescriptor();
        for (const [k, v] of Object.entries(res)) {
          if (typeof v === "string") out.putString(k, v);
          else if (typeof v === "number") out.putInteger(k, v);
          else if (typeof v === "boolean") out.putBoolean(k, v);
        }
        return out;
      }
      currentHistoryId += 1;
      return new MockDescriptor();
    },
  };

  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(HOST_JSX_PATH, "utf8");
  vm.runInContext(src, ctx);
  const henji = (sandbox.$ as { global: { henji: { call: (n: string, a?: unknown) => string } } }).global.henji;

  return {
    call(name: string, args?: unknown): {
      ok?: unknown;
      error?: string;
      line?: number;
      step?: string;
      psVersion?: string;
    } {
      return JSON.parse(henji.call(name, args));
    },
    getHistoryId: () => currentHistoryId,
    suspendHistoryCalls,
    rollbackTargets,
  };
}

describe("host.jsx batchPlay historyName and getLayers detailed fields", () => {
  it("runs batchPlay without historyName identically to legacy behavior (no suspendHistory, per-step error)", () => {
    const executed: string[] = [];
    const h = createHostJsxHarness({
      onExecuteAction(ev) {
        executed.push(ev);
        if (ev === "failMe") throw new Error("boom step");
        return { ran: ev };
      },
    });

    const resp = h.call("batchPlay", {
      descriptors: [{ _obj: "step1" }, { _obj: "failMe" }, { _obj: "step3" }],
      withState: false,
    });
    expect(resp.error).toBeUndefined();
    const ok = resp.ok as {
      results: Array<Record<string, unknown>>;
      failedSteps?: Array<{ index: number; total: number; obj: string; step: string; message: string }>;
      psVersion?: string;
    };
    expect(h.suspendHistoryCalls).toEqual([]);
    expect(executed).toEqual(["step1", "failMe", "step3"]);
    expect(ok.results[0]).toEqual({ ran: "step1" });
    expect(ok.results[1]._obj).toBe("error");
    expect(ok.results[2]).toEqual({ ran: "step3" });
    expect(ok.failedSteps).toEqual([
      expect.objectContaining({
        index: 2,
        total: 3,
        obj: "failMe",
        step: "step_2/3:failMe",
        message: "boom step",
      }),
    ]);
    expect(ok.psVersion).toBe("22.5.0");
  });

  it("wraps batchPlay in suspendHistory when historyName is provided and returns results on success", () => {
    const executed: string[] = [];
    const h = createHostJsxHarness({
      onExecuteAction(ev) {
        executed.push(ev);
        return { ran: ev };
      },
    });

    const resp = h.call("batchPlay", {
      descriptors: [{ _obj: "set" }, { _obj: "hide" }],
      historyName: "批量重命名",
      withState: false,
    });
    expect(resp.error).toBeUndefined();
    expect(h.suspendHistoryCalls).toEqual(["批量重命名"]);
    expect(executed).toEqual(["set", "hide"]);
    const ok = resp.ok as { results: Array<Record<string, unknown>> };
    expect(ok.results).toEqual([{ ran: "set" }, { ran: "hide" }]);
  });

  it("rolls back to pre-execution history and reports partial execution truthfully on mid-batch failure", () => {
    const executed: string[] = [];
    const h = createHostJsxHarness({
      allowRollback: true,
      onExecuteAction(ev) {
        executed.push(ev);
        if (ev === "badOp") throw new Error("layer is locked");
        return { ran: ev };
      },
    });
    const beforeHist = h.getHistoryId();

    const resp = h.call("batchPlay", {
      descriptors: [{ _obj: "step1" }, { _obj: "badOp" }, { _obj: "neverRuns" }],
      historyName: "清理图层",
      withState: false,
    });
    expect(resp.ok).toBeUndefined();
    expect(resp.step).toBe("step_2/3:badOp");
    expect(resp.psVersion).toBe("22.5.0");
    expect(resp.error).toContain("第 2/3 步");
    expect(resp.error).toContain("layer is locked");
    expect(resp.error).toContain("前 1 步已部分执行");
    expect(resp.error).toContain("已回滚到执行前状态");
    expect(executed).toEqual(["step1", "badOp"]);
    expect(h.rollbackTargets).toEqual([beforeHist]);
    expect(h.getHistoryId()).toBe(beforeHist);
  });

  it("reports rollback failure truthfully when pre-execution history cannot be restored", () => {
    const h = createHostJsxHarness({
      allowRollback: false,
      onExecuteAction(ev) {
        if (ev === "badOp") throw new Error("denied");
        return { ran: ev };
      },
    });

    const resp = h.call("batchPlay", {
      descriptors: [{ _obj: "step1" }, { _obj: "badOp" }],
      historyName: "清理图层",
      withState: false,
    });
    expect(resp.ok).toBeUndefined();
    expect(resp.error).toContain("前 1 步已部分执行");
    expect(resp.error).toContain("未能自动回滚");
  });

  it("returns detailed fields only on getLayers and keeps fullState lean", () => {
    const h = createHostJsxHarness({
      activeLayerIds: [11],
      layers: [
        {
          id: 11,
          name: "Empty Pixel With Effects",
          layerKind: 1,
          group: true,
          hasUserMask: true,
          layerLocking: { protectPosition: true },
          layerEffects: { scale: 100, dropShadow: true },
          bounds: { left: 0, top: 0, right: 20, bottom: 20 },
          boundsNoEffects: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        {
          id: 12,
          name: "Painted Pixel Scale-Only FX",
          layerKind: 1,
          hasVectorMask: true,
          layerEffects: { scale: 100 },
          boundsNoEffects: { left: 10, top: 10, right: 50, bottom: 50 },
        },
        {
          id: 13,
          name: "Text Layer Zero Bounds",
          layerKind: 3,
          textKey: true,
          boundsNoEffects: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        {
          id: 14,
          name: "Pixel Missing Bounds",
          layerKind: 1,
        },
        {
          id: 1,
          name: "Background",
          layerKind: 1,
          background: true,
          bounds: { left: 0, top: 0, right: 800, bottom: 600 },
        },
      ],
    });

    // 1. fullState must NOT include the getLayers-only extra fields.
    const full = h.call("fullState").ok as {
      documents: Array<{ layers: Array<Record<string, unknown>> }>;
    };
    const fullLayer = full.documents[0].layers[0];
    expect(fullLayer.locked).toBeUndefined();
    expect(fullLayer.clipped).toBeUndefined();
    expect(fullLayer.hasMask).toBeUndefined();
    expect(fullLayer.hasEffects).toBeUndefined();
    expect(fullLayer.isEmpty).toBeUndefined();

    // 2. getLayers returns all detailed fields accurately.
    const gl = h.call("getLayers").ok as {
      activeLayerIds: number[];
      layers: Array<Record<string, unknown>>;
    };
    expect(gl.activeLayerIds).toEqual([11]);
    expect(gl.layers).toHaveLength(5);

    const [l11, l12, l13, l14, lBg] = gl.layers;
    expect(l11).toMatchObject({
      id: 11,
      locked: true,
      clipped: true,
      hasMask: true,
      hasEffects: true,
      isEmpty: true,
    });
    expect(l12).toMatchObject({
      id: 12,
      locked: false,
      clipped: false,
      hasMask: true,
      hasEffects: false,
      isEmpty: false,
    });
    expect(l13).toMatchObject({
      id: 13,
      locked: false,
      clipped: false,
      hasMask: false,
      hasEffects: false,
      isEmpty: false,
    });
    expect(l14).toMatchObject({
      id: 14,
      isEmpty: false, // Fail-closed when bounds are missing.
    });
    expect(lBg).toMatchObject({
      id: 1,
      locked: true,
      isEmpty: false,
    });
  });

  it("reports exact failing step for putLayerMaskFromFile, putSelectionFromFile, placeCompound, placeLayerStack, and place without altering rollback", () => {
    // 1. putLayerMaskFromFile fails at revealSelectionMask -> step="reveal_mask"
    const hMask = createHostJsxHarness({
      onExecuteAction(ev) {
        if (ev === "make") throw new Error("general photoshop error");
        return {};
      },
    });
    const maskResp = hMask.call("domOp", {
      op: "putLayerMaskFromFile",
      documentId: 1,
      layerId: 42,
      maskPath: "/tmp/mask.png",
      maskSize: [100, 100],
      bounds: [0, 0, 100, 100],
      commandName: "Apply Crop & Stitch Reveal Mask",
    });
    expect(maskResp.error).toBe("general photoshop error");
    expect(maskResp.step).toBe("reveal_mask");
    expect(maskResp.psVersion).toBe("22.5.0");

    // 2. putSelectionFromFile fails at deleting temporary mask layer -> step="delete_temp_mask_layer"
    const hSel = createHostJsxHarness({
      onExecuteAction(ev) {
        if (ev === "delete") throw new Error("cannot delete temp layer");
        return {};
      },
    });
    const selResp = hSel.call("domOp", {
      op: "putSelectionFromFile",
      documentId: 1,
      maskPath: "/tmp/mask.png",
      maskSize: [100, 100],
      bounds: [0, 0, 100, 100],
    });
    expect(selResp.error).toBe("cannot delete temp layer");
    expect(selResp.step).toBe("delete_temp_mask_layer");

    // 3. placeCompound fails at userMaskFeather -> step="feather_mask" and rolls back
    const hComp = createHostJsxHarness({
      onExecuteAction(ev, desc) {
        if (ev === "set" && desc["T   "]) {
          throw new Error("feather unavailable");
        }
        return {};
      },
    });
    const compBefore = hComp.getHistoryId();
    const compResp = hComp.call("placeCompound", {
      documentId: 1,
      path: "/tmp/img.png",
      size: [100, 100],
      bounds: [0, 0, 100, 100],
      maskPath: "/tmp/mask.png",
      maskSize: [100, 100],
      feather: 12,
    });
    expect(compResp.error).toBe("feather unavailable");
    expect(compResp.step).toBe("feather_mask");
    expect(hComp.rollbackTargets).toEqual([compBefore]);
    expect(hComp.getHistoryId()).toBe(compBefore);

    // 4. placeLayerStack fails at place_file and rolls back
    const hStack = createHostJsxHarness({
      onExecuteAction(ev) {
        if (ev === "Plc ") throw new Error("place failed");
        return {};
      },
    });
    const stackResp = hStack.call("placeLayerStack", {
      documentId: 1,
      groupName: "Stack",
      layers: [{ path: "/tmp/l0.png", size: [100, 100], bounds: [0, 0, 100, 100] }],
    });
    expect(stackResp.error).toBe("place failed");
    expect(stackResp.step).toBe("place_file");

    // 5. place fails at reveal_mask while saved selection exists -> preserves "reveal_mask" across finally
    const hPlace = createHostJsxHarness({
      selectionBounds: [0, 0, 100, 100],
      onExecuteAction(ev) {
        if (ev === "make") throw new Error("mask failed");
        return {};
      },
    });
    const placeResp = hPlace.call("place", {
      documentId: 1,
      history: hPlace.getHistoryId(),
      name: "Place",
      path: "/tmp/img.png",
      size: [100, 100],
      bounds: [0, 0, 100, 100],
      maskPath: "/tmp/mask.png",
    });
    expect(placeResp.error).toBe("mask failed");
    expect(placeResp.step).toBe("reveal_mask");
  });
});
