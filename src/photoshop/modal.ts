import { core } from "./host";

/** Central modal boundary for Photoshop operations that require host locking. */
export async function runInModal<T>(
  commandName: string,
  operation: () => Promise<T>,
): Promise<T> {
  return core.executeAsModal(operation, { commandName });
}
