import type { EraseModel } from "../../core/types/erase";
import { isProviderEnabled } from "../../infrastructure/storage";
import falFluxProErase from "./fal-flux-pro-erase";
import falBriaEraser from "./fal-bria-eraser";
import falFinegrainEraser from "./fal-finegrain-eraser";

// Registry of available image-erase models. Order determines dropdown order.
export const ERASE_MODELS: readonly EraseModel[] = [
  falFluxProErase,
  falBriaEraser,
  falFinegrainEraser,
];

export function getEraseModels(): EraseModel[] {
  return ERASE_MODELS.filter((model) =>
    isProviderEnabled(model.providerId || model.provider),
  );
}

export function findEraseModelById(id: string): EraseModel | undefined {
  return ERASE_MODELS.find((m) => m.id === id);
}

export function getEraseModel(id: string): EraseModel | undefined {
  return getEraseModels().find((m) => m.id === id);
}

export function getDefaultEraseModel(): EraseModel | undefined {
  return getEraseModels()[0];
}
