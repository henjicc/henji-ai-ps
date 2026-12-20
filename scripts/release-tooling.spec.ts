import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  STABLE_ALIAS_FILENAMES,
  UPDATER_KEY_ID,
  buildSiteLatestScript,
  compareSemver,
  hasValidAssets,
  isPrerelease,
  mergeReleaseIntoManifest,
  selectCnbReleasesToPrune,
  shouldAdvanceStableLatest,
  signManifestPayload,
  verifySignedManifest,
} from "./updater-manifest.mjs";
import { loadExistingManifestPayload, resolvePlatformKey } from "./publish-update-mirror.mjs";
import {
  buildReleaseNotes,
  extractReleaseNotes,
  extractReleaseNotesBody,
} from "./release-notes.mjs";
import {
  extractGoAppVersion,
  verifyReleaseVersion,
  versionFromTag,
} from "./verify-release-version.mjs";

const SAMPLE_CHANGELOG = `# 更新日志

## [1.1.0-beta.2] - 2026-12-22

- 新增预览版实验功能。

## [1.0.1] - 2026-12-20

### 核心插件

- 支持本地 ComfyUI 工作流双向同步。
- 新增 Ed25519 签名更新检测。

## [1.0.0] - 2026-12-01

- 首次发布。
`;

describe("SemVer 2.0 comparison and latest guard", () => {
  it.each([
    ["1.0.1", "1.0.0", 1],
    ["2.0.0-beta.10", "2.0.0-beta.2", 1],
    ["2.0.0", "2.0.0-beta.99", 1],
    ["1.2.3-alpha.1", "1.2.3-beta.1", -1],
    ["1.2.3-alpha", "1.2.3-alpha.1", -1],
    ["1.0.1", "1.0.1", 0],
  ])("compareSemver(%s, %s) === %i", (a, b, expected) => {
    expect(compareSemver(a, b)).toBe(expected);
  });

  it("protects stable latest from prereleases and older patch lines", () => {
    expect(isPrerelease("1.2.0-beta.1")).toBe(true);
    expect(isPrerelease("1.2.0")).toBe(false);
    expect(shouldAdvanceStableLatest("2.0.0-beta.1", "1.0.1")).toBe(false);
    expect(shouldAdvanceStableLatest("1.0.2", "1.1.0")).toBe(false);
    expect(shouldAdvanceStableLatest("1.1.1", "1.1.0")).toBe(true);
    expect(shouldAdvanceStableLatest("1.0.0", null)).toBe(true);
  });
});

describe("CHANGELOG extraction and multi-file version verification", () => {
  it("extracts full multi-line section without single-line truncation", () => {
    const full = extractReleaseNotes(SAMPLE_CHANGELOG, "1.0.1");
    expect(full).toContain("## [1.0.1] - 2026-12-20");
    expect(full).toContain("支持本地 ComfyUI 工作流双向同步");
    expect(full).toContain("新增 Ed25519 签名更新检测");
    expect(full).not.toContain("首次发布");

    const body = extractReleaseNotesBody(SAMPLE_CHANGELOG, "1.0.1");
    expect(body.startsWith("### 核心插件")).toBe(true);

    const rendered = buildReleaseNotes(SAMPLE_CHANGELOG, "1.0.1", { includeCnb: true });
    expect(rendered).toContain("https://henjihenji.com/t/henji-ai-ps/");
    expect(rendered).toContain("HenjiAI-PS_1.0.1_windows-installer.exe");
    expect(rendered).toContain("自动适配 x64 / ARM64");
    expect(rendered).toContain("HenjiAI-PS_1.0.1_macos-arm64.dmg");
    expect(rendered).not.toContain("HenjiAI-PS_1.0.1_macos-x64.dmg");
    expect(rendered).toContain("HenjiAI-PS_1.0.1_windows-x64-installer.exe");
    expect(rendered).toContain("HenjiAI-PS_1.0.1_windows-arm64-installer.exe");
    expect(rendered).toContain("HenjiAI-PS_1.0.1.ccx");
    expect(rendered).toContain("HenjiAI-PS_1.0.1.zip");
    expect(rendered).toContain("xattr -cr /Applications/HenjiAI-PS.app");
    expect(rendered.indexOf("HenjiAI-PS_1.0.1_windows-installer.exe")).toBeLessThan(
      rendered.indexOf("HenjiAI-PS_1.0.1_macos-arm64.dmg"),
    );
    expect(rendered.indexOf("HenjiAI-PS_1.0.1_macos-arm64.dmg")).toBeLessThan(
      rendered.indexOf("HenjiAI-PS_1.0.1_windows-x64-installer.exe"),
    );

    expect(resolvePlatformKey("HenjiAI-PS_1.0.1_windows-installer.exe", "1.0.1")).toBe(
      "windows-universal",
    );
    expect(resolvePlatformKey("HenjiAI-PS_1.0.1_windows-x64-installer.exe", "1.0.1")).toBe(
      "windows-x86_64",
    );
    expect(resolvePlatformKey("HenjiAI-PS_1.0.1_windows-arm64-installer.exe", "1.0.1")).toBe(
      "windows-aarch64",
    );
    expect(resolvePlatformKey("HenjiAI-PS_1.0.1_macos-arm64.dmg", "1.0.1")).toBe("darwin-aarch64");
    expect(resolvePlatformKey("HenjiAI-PS_1.0.1_macos-x64.dmg", "1.0.1")).toBeNull();
    expect(resolvePlatformKey("HenjiAI-PS_1.0.1.ccx", "1.0.1")).toBe("ccx");
    expect(resolvePlatformKey("HenjiAI-PS_1.0.1.zip", "1.0.1")).toBe("zip");
  });

  it("exposes exact 6 dual-platform stable aliases without Intel macOS DMG", () => {
    expect(Object.keys(STABLE_ALIAS_FILENAMES).sort()).toEqual([
      "ccx",
      "darwin-aarch64",
      "windows-aarch64",
      "windows-universal",
      "windows-x86_64",
      "zip",
    ]);
    expect(STABLE_ALIAS_FILENAMES["windows-universal"]).toBe("HenjiAI-PS-windows-installer.exe");
    expect(STABLE_ALIAS_FILENAMES["darwin-aarch64"]).toBe("HenjiAI-PS-macos-arm64.dmg");
    expect(STABLE_ALIAS_FILENAMES["darwin-x86_64" as keyof typeof STABLE_ALIAS_FILENAMES]).toBeUndefined();
  });

  it.each([
    "## [1.0.2] - 2026-12-21\n\n<!-- only comment -->\n",
    "## [1.0.2] - 2026-12-21\n\n### 新增\n\n- 待补充\n",
    "## [1.0.2] - 2026-12-21\n\nTODO\n---\n",
  ])("rejects empty or placeholder changelog section", (badLog) => {
    expect(() => extractReleaseNotes(badLog, "1.0.2")).toThrow(/实质内容/);
  });

  it("verifies tag, multi-file versions, and Go AppVersion extraction", () => {
    expect(versionFromTag("v1.0.1")).toBe("1.0.1");
    expect(() => versionFromTag("1.0.1")).toThrow(/发布 tag/);
    expect(extractGoAppVersion('var AppVersion = "1.0.1"\n')).toBe("1.0.1");

    expect(
      verifyReleaseVersion(
        "v1.0.1",
        {
          "package.json": "1.0.1",
          "installer/mygo.json": "1.0.1",
          "installer/internal/ui/app.go": "1.0.1",
        },
        SAMPLE_CHANGELOG,
      ),
    ).toBe("1.0.1");

    expect(() =>
      verifyReleaseVersion(
        "v1.0.1",
        {
          "package.json": "1.0.1",
          "installer/mygo.json": "1.0.0",
        },
        SAMPLE_CHANGELOG,
      ),
    ).toThrow(/installer\/mygo\.json 是 1\.0\.0/);
  });
});

describe("Ed25519 manifest signing, JSONP escaping, and CNB pruning", () => {
  it("signs and verifies raw payload string and rejects tampered payload", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const spki = publicKey.export({ type: "spki", format: "der" });
    const pubB64 = spki.subarray(spki.length - 32).toString("base64");

    const entry = {
      version: "1.0.1",
      tag: "v1.0.1",
      pubDate: "2026-12-20T00:00:00.000Z",
      prerelease: false,
      notes: "- </script><script>alert(1)</script>",
      releaseUrl: "https://github.com/henjicc/henji-ai-ps/releases/tag/v1.0.1",
      assets: {
        "windows-x86_64": {
          filename: "HenjiAI-PS_1.0.1_windows-x64-installer.exe",
          sizeBytes: 1234,
          sha256: "a".repeat(64),
          urls: [
            "https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1_windows-x64-installer.exe",
            "https://github.com/henjicc/henji-ai-ps/releases/download/v1.0.1/HenjiAI-PS_1.0.1_windows-x64-installer.exe",
          ],
        },
        "darwin-aarch64": {
          filename: "HenjiAI-PS_1.0.1_macos-arm64.dmg",
          sizeBytes: 5678,
          sha256: "b".repeat(64),
          urls: [
            "https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1_macos-arm64.dmg",
            "https://github.com/henjicc/henji-ai-ps/releases/download/v1.0.1/HenjiAI-PS_1.0.1_macos-arm64.dmg",
          ],
        },
      },
    };
    const merged = mergeReleaseIntoManifest(null, entry, "2026-12-20T00:00:00.000Z");
    const envelope = signManifestPayload(merged, privPem, UPDATER_KEY_ID);

    const verified = verifySignedManifest(envelope, pubB64, UPDATER_KEY_ID);
    expect(verified.channels.stable.version).toBe("1.0.1");

    const tampered = { ...envelope, payload: envelope.payload.replace("1.0.1", "9.9.9") };
    expect(() => verifySignedManifest(tampered, pubB64, UPDATER_KEY_ID)).toThrow(/签名验证失败/);

    const latestJs = buildSiteLatestScript(merged);
    expect(latestJs).toContain("__henjiAiPsLatestRelease");
    expect(latestJs).toContain(
      '"macosArm64":{"primaryUrl":"https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1_macos-arm64.dmg"',
    );
    expect(latestJs).not.toContain('"macosX64"');
    expect(latestJs).not.toContain("</script>");
    expect(STABLE_ALIAS_FILENAMES["windows-universal"]).toBe("HenjiAI-PS-windows-installer.exe");
    expect(latestJs).toContain('"windowsUniversal"');
    expect(latestJs).toContain("HenjiAI-PS-windows-installer.exe");
    // Ensure single-arch OTA assets remain untouched in signed update.json payload.
    expect(verified.channels.stable.assets["windows-x86_64"].filename).toBe(
      "HenjiAI-PS_1.0.1_windows-x64-installer.exe",
    );
    expect(verified.channels.stable.assets["windows-universal"]).toBeUndefined();

    // When windows-universal + all 6 assets are mirrored with CNB + GitHub URLs, latest.js picks CNB as primaryUrl
    // while keeping windows-x86_64, windows-aarch64, and darwin-aarch64 OTA entries independent.
    const withUniversal = mergeReleaseIntoManifest(
      null,
      {
        ...entry,
        assets: {
          ...entry.assets,
          "windows-universal": {
            filename: "HenjiAI-PS_1.0.1_windows-installer.exe",
            sizeBytes: 18_000_000,
            sha256: "c".repeat(64),
            urls: [
              "https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1_windows-installer.exe",
              "https://github.com/henjicc/henji-ai-ps/releases/download/v1.0.1/HenjiAI-PS_1.0.1_windows-installer.exe",
            ],
          },
          "windows-aarch64": {
            filename: "HenjiAI-PS_1.0.1_windows-arm64-installer.exe",
            sizeBytes: 9_000_000,
            sha256: "d".repeat(64),
            urls: [
              "https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1_windows-arm64-installer.exe",
              "https://github.com/henjicc/henji-ai-ps/releases/download/v1.0.1/HenjiAI-PS_1.0.1_windows-arm64-installer.exe",
            ],
          },
          ccx: {
            filename: "HenjiAI-PS_1.0.1.ccx",
            sizeBytes: 400_000,
            sha256: "e".repeat(64),
            urls: [
              "https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1.ccx",
              "https://github.com/henjicc/henji-ai-ps/releases/download/v1.0.1/HenjiAI-PS_1.0.1.ccx",
            ],
          },
          zip: {
            filename: "HenjiAI-PS_1.0.1.zip",
            sizeBytes: 410_000,
            sha256: "f".repeat(64),
            urls: [
              "https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1.zip",
              "https://github.com/henjicc/henji-ai-ps/releases/download/v1.0.1/HenjiAI-PS_1.0.1.zip",
            ],
          },
        },
      },
      "2026-12-20T00:00:00.000Z",
    );
    const latestWithCnb = buildSiteLatestScript(withUniversal);
    expect(latestWithCnb).toContain(
      '"windowsUniversal":{"primaryUrl":"https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1_windows-installer.exe"',
    );
    expect(latestWithCnb).toContain(
      '"macosArm64":{"primaryUrl":"https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v1.0.1/HenjiAI-PS_1.0.1_macos-arm64.dmg"',
    );
    expect(withUniversal.channels.stable.assets["windows-x86_64"].filename).toBe(
      "HenjiAI-PS_1.0.1_windows-x64-installer.exe",
    );
    expect(withUniversal.channels.stable.assets["darwin-aarch64"].filename).toBe(
      "HenjiAI-PS_1.0.1_macos-arm64.dmg",
    );
  });

  it("keeps update-manifest, latest, referenced tags, and recent 2 stable + 2 beta on CNB prune", () => {
    const releases = [
      { id: "m", tag_name: "update-manifest", prerelease: true },
      { id: "l", tag_name: "latest", prerelease: false },
      { id: "manual", tag_name: "demo-archive", prerelease: false },
      { id: "s1", tag_name: "v1.0.0", prerelease: false },
      { id: "s2", tag_name: "v1.1.0", prerelease: false },
      { id: "s3", tag_name: "v1.2.0", prerelease: false },
      { id: "b1", tag_name: "v1.3.0-beta.1", prerelease: true },
      { id: "b2", tag_name: "v1.3.0-beta.2", prerelease: true },
      { id: "b3", tag_name: "v1.3.0-beta.10", prerelease: true },
    ];
    const manifest = {
      channels: {
        stable: { tag: "v1.2.0" },
        beta: { tag: "v1.3.0-beta.10" },
      },
    };
    const pruned = selectCnbReleasesToPrune(releases, manifest, { keepStable: 2, keepBeta: 2 });
    expect(pruned.map((r) => r.tag_name).sort()).toEqual(["v1.0.0", "v1.3.0-beta.1"]);
  });

  it("overrides empty-assets placeholder 1.0.1 with real 0.1.0 while keeping downgrade guard for real 1.0.1", async () => {
    const emptyStubPayload = {
      formatVersion: 1,
      generatedAt: "2026-12-20T00:00:00.000Z",
      channels: {
        stable: {
          version: "1.0.1",
          tag: "v1.0.1",
          pubDate: "2026-12-20T00:00:00.000Z",
          prerelease: false,
          notes: "- 预置空壳清单",
          releaseUrl: "https://github.com/henjicc/henji-ai-ps/releases/tag/v1.0.1",
          assets: {},
        },
        beta: {
          version: "1.0.1",
          tag: "v1.0.1",
          pubDate: "2026-12-20T00:00:00.000Z",
          prerelease: false,
          notes: "- 预置空壳清单",
          releaseUrl: "https://github.com/henjicc/henji-ai-ps/releases/tag/v1.0.1",
          assets: {},
        },
      },
    };

    const makeRealEntry = (version) => ({
      version,
      tag: `v${version}`,
      pubDate: "2026-12-21T00:00:00.000Z",
      prerelease: false,
      notes: `- 正式发布 v${version}`,
      releaseUrl: `https://github.com/henjicc/henji-ai-ps/releases/tag/v${version}`,
      assets: {
        "windows-x86_64": {
          filename: `HenjiAI-PS_${version}_windows-x64-installer.exe`,
          sizeBytes: 1024 * 1024,
          sha256: "a".repeat(64),
          urls: [
            `https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/v${version}/HenjiAI-PS_${version}_windows-x64-installer.exe`,
            `https://github.com/henjicc/henji-ai-ps/releases/download/v${version}/HenjiAI-PS_${version}_windows-x64-installer.exe`,
          ],
        },
      },
    });

    // Empty placeholder has no valid assets and must not generate a fake latest.js.
    expect(hasValidAssets(emptyStubPayload.channels.stable)).toBe(false);
    expect(buildSiteLatestScript(emptyStubPayload)).toBeNull();

    // Real 0.1.0 cleanly overrides empty placeholder 1.0.1 in both stable and beta channels.
    const real010 = makeRealEntry("0.1.0");
    const overridden = mergeReleaseIntoManifest(
      emptyStubPayload,
      real010,
      "2026-12-21T00:00:00.000Z",
    );
    expect(overridden.channels.stable.version).toBe("0.1.0");
    expect(overridden.channels.beta.version).toBe("0.1.0");
    const latestJs = buildSiteLatestScript(overridden);
    expect(latestJs).toContain('"version":"0.1.0"');

    // Real 1.0.1 with valid assets keeps downgrade protection when 0.1.0 is merged.
    const real101Payload = {
      formatVersion: 1,
      generatedAt: "2026-12-20T00:00:00.000Z",
      channels: {
        stable: makeRealEntry("1.0.1"),
        beta: makeRealEntry("1.0.1"),
      },
    };
    expect(hasValidAssets(real101Payload.channels.stable)).toBe(true);
    const guarded = mergeReleaseIntoManifest(
      real101Payload,
      real010,
      "2026-12-21T00:00:00.000Z",
    );
    expect(guarded.channels.stable.version).toBe("1.0.1");
    expect(guarded.channels.beta.version).toBe("1.0.1");

    // loadExistingManifestPayload sanitizes an online empty stub and prefers a valid mirror when present.
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const spki = publicKey.export({ type: "spki", format: "der" });
    const pubB64 = spki.subarray(spki.length - 32).toString("base64");

    const signedStub = signManifestPayload(
      { ...emptyStubPayload, generatedAt: "2026-12-22T00:00:00.000Z" },
      privPem,
      UPDATER_KEY_ID,
    );
    const loadedStubOnly = await loadExistingManifestPayload({
      publicKeyBase64: pubB64,
      candidates: ["https://henjihenji.com/t/henji-ai-ps/update.json"],
      fetchImpl: async () => new Response(JSON.stringify(signedStub), { status: 200 }),
    });
    expect(loadedStubOnly.channels.stable).toBeNull();
    expect(loadedStubOnly.channels.beta).toBeNull();
    expect(shouldAdvanceStableLatest("0.1.0", loadedStubOnly.channels.stable?.version || null)).toBe(
      true,
    );

    const signedReal009 = signManifestPayload(
      {
        formatVersion: 1,
        generatedAt: "2026-12-19T00:00:00.000Z",
        channels: {
          stable: makeRealEntry("0.0.9"),
          beta: null,
        },
      },
      privPem,
      UPDATER_KEY_ID,
    );
    const loadedPreferValid = await loadExistingManifestPayload({
      publicKeyBase64: pubB64,
      candidates: [
        "https://henjihenji.com/t/henji-ai-ps/update.json",
        "https://github.com/henjicc/henji-ai-ps/releases/download/update-manifest/update.json",
      ],
      fetchImpl: async (url) => {
        if (String(url).includes("henjihenji.com")) {
          return new Response(JSON.stringify(signedStub), { status: 200 });
        }
        return new Response(JSON.stringify(signedReal009), { status: 200 });
      },
    });
    expect(loadedPreferValid.channels.stable?.version).toBe("0.0.9");
  });
});
