import type { EraseModel } from "../../core/types/erase";

export const sdkManagedEraseSubmit: EraseModel["submit"] = async () => {
  throw new Error("SDK-managed erase must use the SDK runtime");
};
