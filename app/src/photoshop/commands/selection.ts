import { action, core } from "../host";

/** Set a rectangular selection (pixels). */
export async function setSelection(
  top: number,
  left: number,
  bottom: number,
  right: number,
): Promise<void> {
  await core.executeAsModal(
    async () => {
      await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [{ _ref: "channel", _property: "selection" }],
            to: {
              _obj: "rectangle",
              top: { _unit: "pixelsUnit", _value: top },
              left: { _unit: "pixelsUnit", _value: left },
              bottom: { _unit: "pixelsUnit", _value: bottom },
              right: { _unit: "pixelsUnit", _value: right },
            },
          },
        ],
        {},
      );
    },
    { commandName: "Set Selection" },
  );
}

/** Select the entire document (Ctrl+A). */
export async function selectAll(): Promise<void> {
  await core.executeAsModal(
    async () => {
      await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [{ _ref: "channel", _property: "selection" }],
            to: { _enum: "ordinal", _value: "allEnum" },
            _isCommand: false,
          },
        ],
        {},
      );
    },
    { commandName: "Select All" },
  );
}

/** Clear the current selection (Ctrl+D). */
export async function clearSelection(): Promise<void> {
  await core.executeAsModal(
    async () => {
      await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [{ _ref: "channel", _property: "selection" }],
            to: { _enum: "ordinal", _value: "none" },
            _isCommand: false,
          },
        ],
        {},
      );
    },
    { commandName: "Clear Selection" },
  );
}
