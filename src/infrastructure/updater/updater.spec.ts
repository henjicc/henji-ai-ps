import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyEd25519Signature } from "./ed25519-verify";
import {
  UPDATER_FORMAT_VERSION,
  UPDATER_KEY_ID,
  UPDATER_PUBLIC_KEY_BASE64,
  checkForPluginAndNodeUpdates,
  compareSemver,
  isTrustedUpdateUrl,
  verifySignedManifestEnvelope,
} from "./index";

function createSignedTestEnvelope(
  payloadObj: unknown,
  keyPair = crypto.generateKeyPairSync("ed25519"),
) {
  const payload = JSON.stringify(payloadObj);
  const sig = crypto
    .sign(null, Buffer.from(payload, "utf8"), keyPair.privateKey)
    .toString("base64");
  const spki = keyPair.publicKey.export({ type: "spki", format: "der" });
  const pubB64 = spki.subarray(spki.length - 32).toString("base64");
  return {
    pubB64,
    envelope: {
      formatVersion: UPDATER_FORMAT_VERSION,
      keyId: UPDATER_KEY_ID,
      payload,
      signature: sig,
    },
  };
}

describe("Pure TS Ed25519 verifier cross-checked against Node crypto", () => {
  it("verifies genuine Node-signed Ed25519 signatures and rejects tampering", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const spki = publicKey.export({ type: "spki", format: "der" });
    const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
    const msg = new TextEncoder().encode(
      '{"formatVersion":1,"version":"1.2.0","notes":"跨环境 Ed25519 验签"}',
    );
    const sig = new Uint8Array(crypto.sign(null, Buffer.from(msg), privateKey));

    expect(verifyEd25519Signature(msg, sig, rawPub)).toBe(true);

    const badMsg = new Uint8Array(msg);
    badMsg[badMsg.length - 1] ^= 0x01;
    expect(verifyEd25519Signature(badMsg, sig, rawPub)).toBe(false);

    const badSig = new Uint8Array(sig);
    badSig[0] ^= 0xff;
    expect(verifyEd25519Signature(msg, badSig, rawPub)).toBe(false);
  });

  it("ships a valid 32-byte built-in public key", () => {
    const raw = Buffer.from(UPDATER_PUBLIC_KEY_BASE64, "base64");
    expect(raw.length).toBe(32);
  });
});

describe("Plugin updater manifest verification, SemVer, and fallback", () => {
  it.each([
    ["1.0.2", "1.0.1", 1],
    ["2.0.0-beta.10", "2.0.0-beta.2", 1],
    ["2.0.0", "2.0.0-beta.1", 1],
    ["1.0.1", "1.0.1", 0],
  ])("compareSemver(%s, %s) === %i", (a, b, expected) => {
    expect(compareSemver(a, b)).toBe(expected);
  });

  it("enforces HTTPS trusted host whitelist", () => {
    expect(
      isTrustedUpdateUrl("https://henjihenji.com/t/henji-ai-ps/update.json"),
    ).toBe(true);
    expect(
      isTrustedUpdateUrl(
        "https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/update-manifest/update.json",
      ),
    ).toBe(true);
    expect(
      isTrustedUpdateUrl("http://henjihenji.com/t/henji-ai-ps/update.json"),
    ).toBe(false);
    expect(
      isTrustedUpdateUrl("https://ghfast.top/https://github.com/a/b"),
    ).toBe(false);
  });

  it("falls back to secondary mirror when primary fails and checks ComfyUI node version", async () => {
    const keyPair = crypto.generateKeyPairSync("ed25519");
    const pluginSigned = createSignedTestEnvelope(
      {
        formatVersion: 1,
        generatedAt: "2026-12-20T00:00:00Z",
        channels: {
          stable: {
            version: "1.2.0",
            tag: "v1.2.0",
            pubDate: "2026-12-20T00:00:00Z",
            prerelease: false,
            notes: "- 新增签名更新检测",
            releaseUrl: "https://github.com/henjicc/henji-ai-ps/releases/tag/v1.2.0",
            siteUrl: "https://henjihenji.com/t/henji-ai-ps/",
            assets: {},
          },
          beta: null,
        },
      },
      keyPair,
    );
    const nodeSigned = createSignedTestEnvelope(
      {
        formatVersion: 1,
        component: "comfyui-henjicc",
        generatedAt: "2026-12-20T00:00:00Z",
        channels: {
          stable: {
            version: "0.2.0",
            tag: "v0.2.0",
            pubDate: "2026-12-20T00:00:00Z",
            prerelease: false,
            notes: "- 升级 PS 桥接",
            releaseUrl: "https://github.com/henjicc/ComfyUI-Henjicc/releases/tag/v0.2.0",
            assets: {},
          },
          beta: null,
        },
      },
      keyPair,
    );

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("henjihenji.com/t/henji-ai-ps/update.json")) {
        return new Response("gateway timeout", { status: 504 });
      }
      if (url.includes("github.com/henjicc/henji-ai-ps")) {
        return new Response(JSON.stringify(pluginSigned.envelope), {
          status: 200,
        });
      }
      if (url.includes("comfyui-update.json")) {
        return new Response(JSON.stringify(nodeSigned.envelope), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await checkForPluginAndNodeUpdates({
      currentVersion: "1.0.1",
      installedNodeVersion: "0.1.1",
      publicKeyBase64: pluginSigned.pubB64,
      fetchImpl: mockFetch,
    });

    expect(result.hasUpdate).toBe(true);
    expect(result.latestVersion).toBe("1.2.0");
    expect(result.sourceUrl).toContain("github.com/henjicc/henji-ai-ps");
    expect(result.comfyNode?.hasUpdate).toBe(true);
    expect(result.comfyNode?.latestVersion).toBe("0.2.0");

    // Verify tampered envelope rejection directly
    expect(() =>
      verifySignedManifestEnvelope(
        {
          ...pluginSigned.envelope,
          payload: pluginSigned.envelope.payload.replace("1.2.0", "9.9.9"),
        },
        pluginSigned.pubB64,
      ),
    ).toThrow(/签名验证失败/);
  });
});
