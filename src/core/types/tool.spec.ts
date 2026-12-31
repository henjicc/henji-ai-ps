import { describe, expect, it } from "vitest";
import { isToolParamVisible, type ToolParamDef } from "./tool";

describe("isToolParamVisible (visibleWhen)", () => {
  const baseParams: ToolParamDef[] = [
    { id: "mode", type: "select", default: "affix" },
    { id: "useRegex", type: "checkbox", default: false },
    { id: "caseSensitive", type: "checkbox", default: true },
    { id: "level", type: "number", default: 1 },
  ];

  it("evaluates single scalar, array OR, multi-key AND, and strict type equality", () => {
    const single: ToolParamDef = {
      id: "findText",
      type: "textfield",
      visibleWhen: { mode: "replace" },
    };
    const multiOr: ToolParamDef = {
      id: "prefix",
      type: "textfield",
      visibleWhen: { mode: ["affix", "number"] },
    };
    const multiAnd: ToolParamDef = {
      id: "regexFlags",
      type: "textfield",
      visibleWhen: { mode: "replace", useRegex: true, level: 2 },
    };

    expect(isToolParamVisible(single, baseParams, { mode: "replace" })).toBe(true);
    expect(isToolParamVisible(single, baseParams, { mode: "affix" })).toBe(false);

    expect(isToolParamVisible(multiOr, baseParams, { mode: "affix" })).toBe(true);
    expect(isToolParamVisible(multiOr, baseParams, { mode: "number" })).toBe(true);
    expect(isToolParamVisible(multiOr, baseParams, { mode: "strip-copy" })).toBe(false);

    expect(
      isToolParamVisible(multiAnd, baseParams, {
        mode: "replace",
        useRegex: true,
        level: 2,
      }),
    ).toBe(true);
    expect(
      isToolParamVisible(multiAnd, baseParams, {
        mode: "replace",
        useRegex: false,
        level: 2,
      }),
    ).toBe(false);

    // Strict string/number/boolean comparison: "2" !== 2 and 1 !== true.
    expect(
      isToolParamVisible(multiAnd, baseParams, {
        mode: "replace",
        useRegex: 1,
        level: 2,
      }),
    ).toBe(false);
    expect(
      isToolParamVisible(multiAnd, baseParams, {
        mode: "replace",
        useRegex: true,
        level: "2",
      }),
    ).toBe(false);
  });

  it("falls back to referenced param default when value is absent, while respecting false/0/empty", () => {
    const onAffix: ToolParamDef = {
      id: "prefix",
      type: "textfield",
      visibleWhen: { mode: "affix" },
    };
    const onCaseOn: ToolParamDef = {
      id: "csNote",
      type: "textfield",
      visibleWhen: { caseSensitive: true },
    };
    const onLevelZero: ToolParamDef = {
      id: "zeroOnly",
      type: "textfield",
      visibleWhen: { level: 0 },
    };

    expect(isToolParamVisible(onAffix, baseParams, {})).toBe(true);
    expect(isToolParamVisible(onCaseOn, baseParams, {})).toBe(true);
    expect(isToolParamVisible(onCaseOn, baseParams, { caseSensitive: false })).toBe(false);
    expect(isToolParamVisible(onLevelZero, baseParams, {})).toBe(false);
    expect(isToolParamVisible(onLevelZero, baseParams, { level: 0 })).toBe(true);
  });

  it("fails open (always visible) when omitted, malformed, or referencing an unknown param id", () => {
    const cases: unknown[] = [
      undefined,
      null,
      {},
      "mode === 'replace'",
      ["affix"],
      123,
      { mode: [] },
      { mode: null },
      { mode: { eq: "replace" } },
      { mode: ["affix", null] },
      { nonexistent: "affix" },
      { mode: "replace", nonexistent: "x" },
    ];
    for (const bad of cases) {
      const def = {
        id: "p",
        type: "textfield",
        visibleWhen: bad,
      } as ToolParamDef;
      expect(isToolParamVisible(def, baseParams, { mode: "strip-copy" })).toBe(true);
    }
  });
});
