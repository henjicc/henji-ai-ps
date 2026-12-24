import { describe, expect, it } from "vitest";
import {
  buildSelectionKey,
  deriveCanvasAttached,
  reconcileDetachedSelectionKey,
} from "./createCanvasState";

describe("createCanvasState", () => {
  it("builds a stable signature from documentId and selection bounds", () => {
    expect(buildSelectionKey(null)).toBeNull();
    expect(
      buildSelectionKey({
        documentId: 7,
        hasSelection: false,
        selectionBounds: null,
      }),
    ).toBeNull();
    expect(
      buildSelectionKey({
        documentId: 7,
        hasSelection: true,
        selectionBounds: { left: 10, top: 20, right: 310, bottom: 420 },
      }),
    ).toBe("7:10,20,310,420");
  });

  it("enforces pure-generation and pure-edit model attachment invariants", () => {
    expect(
      deriveCanvasAttached({
        editEnabled: false,
        generateEnabled: true,
        selectionKey: "1:0,0,100,100",
        detachedSelectionKey: null,
        manualCanvasAttached: true,
      }),
    ).toBe(false);

    expect(
      deriveCanvasAttached({
        editEnabled: true,
        generateEnabled: false,
        selectionKey: null,
        detachedSelectionKey: null,
        manualCanvasAttached: false,
      }),
    ).toBe(true);
  });

  it("auto-attaches selections, honors detach without bounce-back, and supports manual canvas attach", () => {
    const selA = "1:0,0,200,200";
    const selB = "1:50,50,300,300";

    // No selection, not manually attached -> detached
    expect(
      deriveCanvasAttached({
        editEnabled: true,
        generateEnabled: true,
        selectionKey: null,
        detachedSelectionKey: null,
        manualCanvasAttached: false,
      }),
    ).toBe(false);

    // No selection, manually attached -> attached
    expect(
      deriveCanvasAttached({
        editEnabled: true,
        generateEnabled: true,
        selectionKey: null,
        detachedSelectionKey: null,
        manualCanvasAttached: true,
      }),
    ).toBe(true);

    // Active selection A -> auto-attached
    expect(
      deriveCanvasAttached({
        editEnabled: true,
        generateEnabled: true,
        selectionKey: selA,
        detachedSelectionKey: null,
        manualCanvasAttached: false,
      }),
    ).toBe(true);

    // Detach selection A -> stays detached on same bounds (e.g. after layer painting)
    const afterPaint = reconcileDetachedSelectionKey(selA, selA);
    expect(afterPaint).toBe(selA);
    expect(
      deriveCanvasAttached({
        editEnabled: true,
        generateEnabled: true,
        selectionKey: selA,
        detachedSelectionKey: afterPaint,
        manualCanvasAttached: false,
      }),
    ).toBe(false);

    // Adjusting/re-drawing selection B on the same document keeps detached so
    // text-to-image placement boxes do not snap back into edit mode
    const afterResize = reconcileDetachedSelectionKey(selA, selB);
    expect(afterResize).toBe(selB);
    expect(
      deriveCanvasAttached({
        editEnabled: true,
        generateEnabled: true,
        selectionKey: selB,
        detachedSelectionKey: afterResize,
        manualCanvasAttached: false,
      }),
    ).toBe(false);

    // Switching to another document clears the detached marker and auto-attaches
    const otherDocSel = "2:0,0,200,200";
    const afterDocSwitch = reconcileDetachedSelectionKey(selB, otherDocSel);
    expect(afterDocSwitch).toBeNull();
    expect(
      deriveCanvasAttached({
        editEnabled: true,
        generateEnabled: true,
        selectionKey: otherDocSel,
        detachedSelectionKey: afterDocSwitch,
        manualCanvasAttached: false,
      }),
    ).toBe(true);

    // Clear selection -> clears detached marker so a subsequent fresh selection auto-attaches
    expect(reconcileDetachedSelectionKey(selA, null)).toBeNull();
  });
});
