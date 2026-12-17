import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type {
  ComfyApiPrompt,
  ComfyWorkflowBinding,
} from "../../core/types/comfyui";
import {
  canonicalJsonStringify,
  canonicalWorkflowHash,
  computeComfyEndpointFingerprint,
  decodeUtf8,
  encodeUtf8,
  sha256Hex,
  sha256StringHex,
} from "./hash";

describe("comfyui hash utilities", () => {
  it("matches standard FIPS 180-4 SHA-256 test vectors", () => {
    expect(sha256StringHex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256StringHex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      sha256StringHex(
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      ),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
    expect(sha256StringHex("a".repeat(1000))).toBe(
      createHash("sha256").update("a".repeat(1000)).digest("hex"),
    );
  });

  it("encodes and hashes multibyte UTF-8 strings identically to Node crypto", () => {
    const sample = "痕迹AI ComfyUI 工作流 🎨🚀 café";
    const utf8 = encodeUtf8(sample);
    expect(decodeUtf8(utf8)).toBe(sample);
    expect(sha256Hex(utf8)).toBe(
      createHash("sha256").update(sample, "utf8").digest("hex"),
    );
  });

  it("hashes arbitrary binary buffers accurately", () => {
    const bytes = new Uint8Array(70_000);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (i * 31 + 17) & 0xff;
    }
    expect(sha256Hex(bytes)).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  });

  it("computes stable, non-reversible endpoint fingerprints", () => {
    const fp1 = computeComfyEndpointFingerprint("http://127.0.0.1:8188/", "tok1");
    const fp2 = computeComfyEndpointFingerprint("HTTP://127.0.0.1:8188", " tok1 ");
    const fpDifferentToken = computeComfyEndpointFingerprint(
      "http://127.0.0.1:8188",
      "tok2",
    );
    const fpNoToken = computeComfyEndpointFingerprint("http://127.0.0.1:8188");

    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^sha256:[0-9a-f]{32}$/);
    expect(fp1).not.toBe(fpDifferentToken);
    expect(fp1).not.toBe(fpNoToken);
    expect(fp1).not.toContain("tok1");
  });

  it("produces canonical sorted-key JSON and order-independent workflow hashes", () => {
    const promptA: ComfyApiPrompt = {
      "2": { class_type: "SaveImage", inputs: { z: 1, a: "hello" } },
      "1": { class_type: "CLIPTextEncode", inputs: { text: "痕迹" } },
    };
    const promptB: ComfyApiPrompt = {
      "1": { inputs: { text: "痕迹" }, class_type: "CLIPTextEncode" },
      "2": { inputs: { a: "hello", z: 1 }, class_type: "SaveImage" },
    };
    const bindingA: ComfyWorkflowBinding = {
      outputs: [{ role: "generated_layer", nodeId: "2" }],
      params: [],
      inputs: { prompt: { kind: "text", field: "text", nodeId: "1" } },
    };
    const bindingB: ComfyWorkflowBinding = {
      inputs: { prompt: { nodeId: "1", field: "text", kind: "text" } },
      params: [],
      outputs: [{ nodeId: "2", role: "generated_layer" }],
    };

    expect(canonicalJsonStringify({ b: 2, a: { d: 4, c: 3 } })).toBe(
      '{"a":{"c":3,"d":4},"b":2}',
    );
    expect(canonicalWorkflowHash(promptA, bindingA)).toBe(
      canonicalWorkflowHash(promptB, bindingB),
    );
    expect(canonicalWorkflowHash(promptA, bindingA)).toBe(
      createHash("sha256")
        .update(canonicalJsonStringify({ prompt: promptA, binding: bindingA }), "utf8")
        .digest("hex"),
    );
  });
});
