import type { EraseModel } from "../../core/types/erase";
import ppioImageEraser from "./ppio-image-eraser";
import falFluxProErase from "./fal-flux-pro-erase";

// Registry of available image-erase models. Order determines dropdown order.
const ERASE_MODELS: EraseModel[] = [ppioImageEraser, falFluxProErase];

export function getEraseModels(): EraseModel[] {
  return ERASE_MODELS;
}

export function getEraseModel(id: string): EraseModel | undefined {
  return ERASE_MODELS.find((m) => m.id === id);
}

export function getDefaultEraseModel(): EraseModel | undefined {
  return ERASE_MODELS[0];
}
