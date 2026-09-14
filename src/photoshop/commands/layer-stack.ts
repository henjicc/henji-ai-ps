import { app, core, constants } from "../host";
import type {
  DocumentSnapshot,
  LayerStack,
} from "../../core/types/layer-stack";
import { layerPlacement } from "../../core/layer-stack";
import {
  downloadLayerFile,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";

interface HistoryControl {
  suspendHistory(options: {
    documentID: number;
    name: string;
  }): Promise<number>;
  resumeHistory(id: number, commit: boolean): Promise<void>;
}

export async function importLayerStack(
  stack: LayerStack,
  source: Omit<DocumentSnapshot, "image">,
  isCancelled: () => boolean = () => false,
): Promise<number> {
  if (
    stack.kind !== "layer-stack" ||
    stack.version !== 1 ||
    !stack.outputs.length
  )
    throw new Error("Invalid layer stack");
  const outputs = [...stack.outputs].sort((a, b) => a.zIndex - b.zIndex);
  if (
    outputs[0].role !== "base" ||
    outputs.some((layer, index) => layer.zIndex !== index)
  )
    throw new Error("Invalid layer order");
  const placements = outputs.map((layer) => layerPlacement(layer, source));
  const files: Awaited<ReturnType<typeof downloadLayerFile>>[] = [];
  const checkCancelled = () => {
    if (isCancelled()) throw new Error("Cancelled");
  };
  try {
    for (const layer of outputs)
      files.push(await downloadLayerFile(layer.url, layer.format, isCancelled));
    checkCancelled();
    return await core.executeAsModal(
      async (context) => {
        const target = app.documents.find(
          (doc) => doc.id === source.documentId,
        );
        if (!target) throw new Error("原文档已关闭，无法导入图层");
        if (target.width !== source.width || target.height !== source.height)
          throw new Error("原文档尺寸已改变，无法按原位置导入图层");
        const previous = app.activeDocument;
        // Adobe's runtime uses a numeric suspension ID; bundled declarations still describe an object.
        const history = context.hostControl as unknown as HistoryControl;
        const suspension = await history.suspendHistory({
          documentID: target.id,
          name: "Seedream 图层分离",
        });
        try {
          app.activeDocument = target;
          const topLayer = target.layers[0];
          const group = await target.createLayerGroup({
            name: "Seedream 5.0 Pro - 图层分离",
          });
          if (!group) throw new Error("无法创建图层组");
          if (topLayer)
            await group.move(topLayer, constants.ElementPlacement.PLACEBEFORE);
          group.blendMode = constants.BlendMode.NORMAL;
          let previousLayer: Awaited<ReturnType<typeof group.duplicate>> = null;
          for (let index = 0; index < files.length; index++) {
            checkCancelled();
            const image = await app.open(files[index]);
            try {
              const layer = outputs[index];
              if (image.width !== layer.width || image.height !== layer.height)
                throw new Error(`图层 ${index} 的实际尺寸与返回数据不一致`);
              const placement = placements[index];
              await image.resizeImage(placement.width, placement.height);
              const original = image.layers[0];
              if (!original) throw new Error(`图层 ${index} 没有可导入的像素`);
              const originalBounds = original.bounds;
              const imported = await original.duplicate(target);
              if (!imported) throw new Error(`图层 ${index} 导入失败`);
              app.activeDocument = target;
              imported.name =
                layer.name?.slice(0, 200) ||
                (layer.role === "base" ? "底图" : `图层 ${index}`);
              imported.blendMode = constants.BlendMode.NORMAL;
              imported.opacity = 100;
              imported.visible = true;
              await imported.move(
                group,
                constants.ElementPlacement.PLACEINSIDE,
              );
              if (previousLayer)
                await imported.move(
                  previousLayer,
                  constants.ElementPlacement.PLACEBEFORE,
                );
              // Align by the resized image canvas, retaining transparent padding inside each PNG.
              const bounds = imported.bounds;
              await imported.translate(
                placement.left + originalBounds.left - bounds.left,
                placement.top + originalBounds.top - bounds.top,
              );
              previousLayer = imported;
            } finally {
              await image.closeWithoutSaving();
            }
          }
          checkCancelled();
          await history.resumeHistory(suspension, true);
          return group.id;
        } catch (error) {
          await history.resumeHistory(suspension, false);
          throw error;
        } finally {
          if (previous && app.documents.find((doc) => doc.id === previous.id))
            app.activeDocument = previous;
        }
      },
      { commandName: "Import Seedream Layers" },
    );
  } finally {
    for (const file of files) await removeImageTempFile(file);
  }
}
