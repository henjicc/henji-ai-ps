export function saveCompositeJpeg(fileToken: string) {
  return {
    _obj: "save",
    as: {
      _obj: "JPEGFormat",
      extendedQuality: 10,
      matte: { _enum: "matteColor", _value: "none" },
    },
    in: { _path: fileToken, _kind: "local" },
    copy: true,
    _options: { dialogOptions: "dontDisplay" },
  };
}
