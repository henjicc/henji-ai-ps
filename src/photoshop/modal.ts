import { core } from "./host";

/** Central modal boundary for Photoshop operations that require host locking. */
export async function runInModal<T>(
  commandName: string,
  operation: (
    context: Parameters<Parameters<typeof core.executeAsModal>[0]>[0],
  ) => Promise<T>,
): Promise<T> {
  return core.executeAsModal(operation, { commandName });
}
