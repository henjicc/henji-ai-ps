import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  batchPlay: vi.fn(),
  documents: [] as unknown[],
  activeDocument: null as unknown,
}));

vi.mock("../host", () => ({
  action: { batchPlay: mocks.batchPlay },
  app: {
    get documents() {
      return mocks.documents;
    },
    get activeDocument() {
      return mocks.activeDocument;
    },
  },
}));

import {
  buildLayerArtboardOwnershipMap,
  queryArtboardContext,
  resolveActiveScopeBounds,
} from "./artboards";

describe("artboard queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.documents = [];
    mocks.activeDocument = null;
  });

  it("returns non-artboard context for standard flat documents", async () => {
    const flatDoc = {
      id: 1,
      width: 1920,
      height: 1080,
      layers: [{ id: 10, name: "Background" }],
      activeLayers: [{ id: 10 }],
    };
    mocks.documents = [flatDoc];
    mocks.activeDocument = flatDoc;
    mocks.batchPlay.mockResolvedValue([
      { name: "Background", artboardEnabled: false },
    ]);

    const ctx = await queryArtboardContext(1);
    expect(ctx).toEqual({
      isArtboardDocument: false,
      artboards: [],
      activeArtboard: null,
    });

    const scope = await resolveActiveScopeBounds(1);
    expect(scope?.isArtboardDocument).toBe(false);
    expect(scope?.bounds).toEqual({
      left: 0,
      top: 0,
      right: 1920,
      bottom: 1080,
      width: 1920,
      height: 1080,
    });
  });

  it("detects artboards, active artboard via nested child layer, and ownership map", async () => {
    const ab1Child = { id: 101, name: "Logo" };
    const ab2Child = { id: 201, name: "Hero" };
    const artboardDoc = {
      id: 2,
      width: 2400,
      height: 1200,
      layers: [
        { id: 100, name: "主视觉", layers: [ab1Child] },
        { id: 200, name: "详情页", layers: [ab2Child] },
      ],
      activeLayers: [ab2Child],
    };
    mocks.documents = [artboardDoc];
    mocks.activeDocument = artboardDoc;
    mocks.batchPlay.mockResolvedValue([
      {
        name: "主视觉",
        artboardEnabled: true,
        artboard: {
          artboardRect: { left: 0, top: 0, right: 1000, bottom: 1000 },
        },
      },
      {
        name: "详情页",
        artboardEnabled: true,
        artboard: {
          artboardRect: { left: 1100, top: 0, right: 2300, bottom: 1200 },
        },
      },
    ]);

    const ctx = await queryArtboardContext(2);
    expect(ctx.isArtboardDocument).toBe(true);
    expect(ctx.artboards).toHaveLength(2);
    expect(ctx.activeArtboard?.id).toBe(200);
    expect(ctx.activeArtboard?.name).toBe("详情页");

    const scope = await resolveActiveScopeBounds(2);
    expect(scope?.bounds).toEqual({
      left: 1100,
      top: 0,
      right: 2300,
      bottom: 1200,
      width: 1200,
      height: 1200,
    });

    const ownership = buildLayerArtboardOwnershipMap(
      artboardDoc as never,
      ctx.artboards,
    );
    expect(ownership.get(101)).toEqual({ artboardId: 100, artboardName: "主视觉" });
    expect(ownership.get(201)).toEqual({ artboardId: 200, artboardName: "详情页" });
  });

  it("resolves artboard context purely from cached companion metadata without batchPlay", async () => {
    const ab1Child = { id: 301, name: "Item" };
    const companionDoc = {
      id: 3,
      width: 2400,
      height: 1200,
      layers: [
        {
          id: 300,
          name: "画板 1",
          isArtboard: true,
          artboardBounds: {
            left: 0,
            top: 0,
            right: 1000,
            bottom: 800,
            width: 1000,
            height: 800,
          },
          layers: [ab1Child],
        },
        {
          id: 400,
          name: "普通分组",
          isArtboard: false,
          layers: [{ id: 401, name: "Bg" }],
        },
      ],
      activeLayers: [ab1Child],
    };
    mocks.documents = [companionDoc];
    mocks.activeDocument = companionDoc;

    const ctx = await queryArtboardContext(3);
    expect(mocks.batchPlay).not.toHaveBeenCalled();
    expect(ctx.isArtboardDocument).toBe(true);
    expect(ctx.artboards).toHaveLength(1);
    expect(ctx.activeArtboard).toMatchObject({
      id: 300,
      name: "画板 1",
      bounds: { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 },
      isActive: true,
    });
  });
});
