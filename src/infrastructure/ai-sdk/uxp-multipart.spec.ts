import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installUxpMultipartCompatibility,
  prepareUxpMultipart,
} from "./uxp-multipart";
import { createUxpRuntimeContext } from "./runtime";
import { createPhotoshopGenerationClient } from "./application-profile";
import { SdkGenerationBridge } from "./generation-client";

vi.mock("../../globals", () => ({ uxp: { host: { name: "Photoshop" } } }));

function useRestrictedFormData(ownAppend = false) {
  const nativeAppend = (_name: string, value: unknown) => {
    if (value instanceof Blob) throw new Error("File type not supported");
  };
  class RestrictedFormData {
    constructor() {
      if (ownAppend) this.append = nativeAppend;
    }
    append(_name: string, value: unknown) {
      nativeAppend(_name, value);
    }
  }
  vi.stubGlobal("FormData", RestrictedFormData);
}

function useFilenameDroppingFormData() {
  class FilenameDroppingFormData {
    private values = new Map<string, string | Blob>();

    append(name: string, value: string | Blob) {
      this.values.set(name, value);
    }

    get(name: string) {
      return this.values.get(name) ?? null;
    }
  }
  vi.stubGlobal("FormData", FilenameDroppingFormData);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("UXP multipart compatibility", () => {
  it("preserves filenames when native append accepts Blob but silently drops the filename (UXP 9.3)", async () => {
    useFilenameDroppingFormData();
    const blob = new Blob([new Uint8Array([255, 216, 255])], {
      type: "image/jpeg",
    });
    const native = new FormData();
    native.append("file", blob, "composite.jpg");
    expect(native.get("file")).toBe(blob);
    expect(native.get("file")).not.toHaveProperty("name");

    installUxpMultipartCompatibility();
    const form = new FormData();
    form.append("file", blob, "composite.jpg");
    const prepared = await prepareUxpMultipart({ body: form });
    expect(prepared?.body).toBeInstanceOf(ArrayBuffer);
    const decoded = await new Response(prepared?.body, {
      headers: prepared?.headers,
    }).formData();
    const file = decoded.get("file") as File;
    expect(file.name).toBe("composite.jpg");
    expect(file.type).toBe("image/jpeg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(
      new Uint8Array([255, 216, 255]),
    );
  });

  it("reproduces the native Blob rejection and preserves multipart bytes, MIME and filename", async () => {
    useRestrictedFormData();
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0, 128, 255]);
    const blob = new Blob([bytes], { type: "image/jpeg" });
    expect(() => new FormData().append("file", blob, "image.jpg")).toThrow(
      "File type not supported",
    );
    installUxpMultipartCompatibility();
    const form = new FormData();
    form.append("uploadPath", "henji-uploads");
    form.append("file", blob, "image.jpg");
    const prepared = await prepareUxpMultipart({
      method: "POST",
      body: form,
      headers: { Authorization: "fixture" },
    });
    expect(prepared?.body).toBeInstanceOf(ArrayBuffer);
    const decoded = await new Response(prepared?.body, {
      headers: prepared?.headers,
    }).formData();
    const file = decoded.get("file") as File;
    expect(file.name).toBe("image.jpg");
    expect(file.type).toBe("image/jpeg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(decoded.get("uploadPath")).toBe("henji-uploads");
    expect(new Headers(prepared?.headers).get("Authorization")).toBe("fixture");
  });

  it("leaves standard FormData and ordinary JSON requests unchanged", async () => {
    const append = FormData.prototype.append;
    installUxpMultipartCompatibility();
    expect(FormData.prototype.append).toBe(append);
    const request = { body: JSON.stringify({ ok: true }) };
    expect(await prepareUxpMultipart(request)).toBe(request);
  });

  it("does not serialize an upload after cancellation", async () => {
    useRestrictedFormData();
    installUxpMultipartCompatibility();
    const form = new FormData();
    form.append("file", new Blob(["cancelled"]), "image.jpg");
    const controller = new AbortController();
    controller.abort();
    await expect(
      prepareUxpMultipart({ body: form, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
  });

  it("adapts native methods bound directly to each FormData instance", async () => {
    useRestrictedFormData(true);
    installUxpMultipartCompatibility();
    const constructor = FormData;
    installUxpMultipartCompatibility();
    expect(FormData).toBe(constructor);
    const form = new FormData();
    form.append("uploadPath", "henji-uploads");
    form.append(
      "file",
      new Blob([new Uint8Array([255, 216, 255])], { type: "image/jpeg" }),
      "image.jpg",
    );
    const prepared = await prepareUxpMultipart({ body: form });
    expect(prepared?.body).toBeInstanceOf(ArrayBuffer);
    const decoded = await new Response(prepared?.body, {
      headers: prepared?.headers,
    }).formData();
    expect(decoded.get("uploadPath")).toBe("henji-uploads");
    const file = decoded.get("file") as File;
    expect(file.name).toBe("image.jpg");
    expect(file.type).toBe("image/jpeg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(
      new Uint8Array([255, 216, 255]),
    );
  });

  it.each(
    ["kie", "apimart"].flatMap((provider) =>
      ["prototype", "own", "filename-drop"].map((host) => ({ provider, host })),
    ),
  )(
    "executes the actual $provider SDK uploader (host=$host)",
    async ({ provider, host }) => {
      if (host === "filename-drop") useFilenameDroppingFormData();
      else useRestrictedFormData(host === "own");
      const uploads: RequestInit[] = [];
      const runtime = createUxpRuntimeContext({
        fetcher: async (url, init) => {
          let value: unknown;
          if (url.includes("upload")) {
            uploads.push(init!);
            value =
              provider === "kie"
                ? { data: { fileUrl: "https://image.test/input.jpg" } }
                : { url: "https://image.test/input.jpg" };
          } else
            value =
              provider === "kie"
                ? {
                    data: {
                      resultJson: JSON.stringify({
                        resultUrls: ["https://image.test/output.png"],
                      }),
                    },
                  }
                : {
                    data: {
                      images: [{ url: "https://image.test/output.png" }],
                    },
                  };
          return new Response(JSON.stringify(value), {
            headers: { "Content-Type": "application/json" },
          });
        },
        readGenerationCredential: () => "fixture",
        readEncodedMedia: async () => {
          throw new Error("not used");
        },
      });
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(runtime),
      });
      try {
        const image = "data:image/jpeg;base64,/9j/";
        const payload =
          provider === "kie"
            ? {
                input: {
                  prompt: "test",
                  aspect_ratio: "1:1",
                  quality: "basic",
                },
                _imagesToUpload: [image],
              }
            : {
                prompt: "test",
                size: "1:1",
                resolution: "1K",
                _imagesToUpload: [image],
              };
        await expect(
          bridge.generate({
            legacyModelId: `${provider}-seedream-5-0-pro`,
            requestId: provider,
            payload,
          }),
        ).resolves.toEqual(["https://image.test/output.png"]);
        expect(uploads).toHaveLength(1);
        const data = await new Response(uploads[0].body, {
          headers: uploads[0].headers,
        }).formData();
        const file = data.get("file") as File;
        expect(file.name).toMatch(/\.jpg$/);
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(
          new Uint8Array([255, 216, 255]),
        );
      } finally {
        bridge.dispose();
      }
    },
  );
});
