import { action, core, fs } from "../host";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type SaveFormat = "jpg" | "png" | "webp";

/** Save the active document as a copy into `targetEntry` (a folder Entry). */
export async function quickSaveDocument(
  targetEntry: any,
  filename: string,
  format: SaveFormat,
  quality: number,
): Promise<void> {
  await core.executeAsModal(
    async () => {
      const saveFile = await targetEntry.createFile(`${filename}.${format}`, {
        overwrite: true,
      });
      const saveSession = await fs.createSessionToken(saveFile);

      let asOptions: Record<string, unknown>;
      if (format === "jpg") {
        asOptions = {
          _obj: "JPEGFormat",
          extendedQuality: quality,
          matte: { _enum: "matteColor", _value: "none" },
        };
      } else if (format === "png") {
        asOptions = { _obj: "PNGFormat", compression: 0 };
      } else {
        asOptions = {
          _obj: "WebPFormat",
          compression: { _enum: "WebPCompression", _value: "compressionLossy" },
          quality: (quality / 12) * 100,
        };
      }

      await action.batchPlay(
        [
          {
            _obj: "save",
            as: asOptions,
            in: { _path: saveSession, _kind: "local" },
            copy: true,
            lowerCase: true,
          },
        ],
        {},
      );
    },
    { commandName: "Quick Save" },
  );
}
