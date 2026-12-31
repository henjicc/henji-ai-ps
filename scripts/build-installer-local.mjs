#!/usr/bin/env node
/**
 * Canonical local builder for the HenjiAI-PS desktop Manager + Companion.
 *
 * Guarantees local builds stay 100% in sync with:
 *   1. `installer/internal/psbridge/bridge_manifest.json` (auto-downloads & SHA-256-verifies pinned HenjiBridge)
 *   2. `package.json` version (injected via `-ldflags` and Windows PE version resource)
 *   3. Embedded payloads (`embed_companion_ui`, `embed_companion`, `embed_bridge`, `mygo_nowebview`),
 *      matching `.github/workflows/release.yml` so stale disk files can never cause runtime SHA-256 failures.
 *
 * Usage:
 *   node scripts/build-installer-local.mjs [--skip-companion] [--sync-only]
 */

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const installerDir = path.join(rootDir, "installer");
const payloadDir = path.join(installerDir, "payload");
const buildDir = path.join(installerDir, "build");
const companionPayloadDir = path.join(installerDir, "cmd", "companion", "payload");

const args = new Set(process.argv.slice(2));
const skipCompanion = args.has("--skip-companion");
const syncOnly = args.has("--sync-only");

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex").toLowerCase();
}

function run(cmd, cmdArgs, opts = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    stdio: "inherit",
    shell: false,
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} ${cmdArgs.join(" ")} exited with code ${res.status}`);
  }
}

function runPnpm(pnpmArgs, opts = {}) {
  if (process.platform === "win32") {
    // Node >= 18.20.2 / 20.12.2 / 22.x rejects spawning .cmd with shell: false (EINVAL);
    // invoking via cmd.exe avoids both EINVAL and Node's DEP0190 shell: true warning.
    run(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "pnpm", ...pnpmArgs], opts);
    return;
  }
  run("pnpm", pnpmArgs, opts);
}

function readManifest() {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const manifestPath = path.join(installerDir, "internal", "psbridge", "bridge_manifest.json");
  const bridge = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const isWin = process.platform === "win32";
  const isMac = process.platform === "darwin";
  if (!isWin && !isMac) {
    throw new Error(`Unsupported host platform for local desktop build: ${process.platform}`);
  }
  const goArch = process.arch === "arm64" ? "arm64" : "amd64";
  const assetKey = isMac ? "darwin-universal" : `windows-${goArch}`;
  const asset = bridge.assets?.[assetKey];
  if (!bridge.repository || !bridge.version || !asset?.filename || !asset?.sha256) {
    throw new Error(`bridge_manifest.json missing required fields for ${assetKey}`);
  }
  return {
    version: pkg.version,
    isWin,
    isMac,
    goos: isWin ? "windows" : "darwin",
    goarch: goArch,
    bridgeRepo: bridge.repository.replace(/\/+$/, ""),
    bridgeVersion: bridge.version,
    bridgeFile: asset.filename,
    bridgeSha256: asset.sha256.toLowerCase().trim(),
  };
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
}

async function ensurePinnedBridge(cfg) {
  fs.mkdirSync(payloadDir, { recursive: true });
  fs.mkdirSync(buildDir, { recursive: true });

  const targetPayload = path.join(payloadDir, cfg.bridgeFile);
  const targetBuild = path.join(buildDir, cfg.bridgeFile);

  const hasValidPayload = fs.existsSync(targetPayload) && sha256File(targetPayload) === cfg.bridgeSha256;
  if (!hasValidPayload) {
    // Check if buildDir already holds the exact pinned file.
    if (fs.existsSync(targetBuild) && sha256File(targetBuild) === cfg.bridgeSha256) {
      fs.copyFileSync(targetBuild, targetPayload);
      console.log(`[bridge] reused verified ${cfg.bridgeFile} (v${cfg.bridgeVersion}) from installer/build`);
    } else {
      console.log(`[bridge] syncing pinned ${cfg.bridgeFile} v${cfg.bridgeVersion}...`);
      const repoSlug = cfg.bridgeRepo.replace(/^https?:\/\/github\.com\//i, "");
      const tag = `v${cfg.bridgeVersion}`;
      let downloaded = false;

      // Prefer gh CLI when authenticated (works well in corporate/proxy networks).
      try {
        execFileSync(
          "gh",
          ["release", "download", tag, "-R", repoSlug, "-p", cfg.bridgeFile, "-D", payloadDir, "--clobber"],
          { stdio: "inherit" },
        );
        downloaded = fs.existsSync(targetPayload);
      } catch {
        downloaded = false;
      }

      if (!downloaded) {
        const url = `${cfg.bridgeRepo}/releases/download/${tag}/${cfg.bridgeFile}`;
        console.log(`[bridge] downloading ${url}`);
        await downloadFile(url, targetPayload);
      }
    }
  }

  const gotHash = sha256File(targetPayload);
  if (gotHash !== cfg.bridgeSha256) {
    fs.rmSync(targetPayload, { force: true });
    throw new Error(
      `[bridge] SHA-256 mismatch for ${cfg.bridgeFile}: expected ${cfg.bridgeSha256}, got ${gotHash}`,
    );
  }

  // Keep installer/build/<bridgeFile> synchronized so stale files can never linger on disk.
  if (!fs.existsSync(targetBuild) || sha256File(targetBuild) !== cfg.bridgeSha256) {
    fs.copyFileSync(targetPayload, targetBuild);
  }
  console.log(`[bridge] verified ${cfg.bridgeFile} v${cfg.bridgeVersion} (${gotHash.slice(0, 12)}…)`);
}

function ensureCompanionInputs(cfg) {
  const qjsGzName = cfg.isWin ? "henji_qjs.dll.gz" : "libhenji_qjs.dylib.gz";
  const qjsGz = path.join(companionPayloadDir, qjsGzName);
  if (!fs.existsSync(qjsGz)) {
    throw new Error(
      `Missing ${path.relative(rootDir, qjsGz)}. Run \`pnpm qjs:build\` first to build the QuickJS-NG native library.`,
    );
  }

  const hostBundleGz = path.join(companionPayloadDir, "host-bundle.js.gz");
  // Remove any stale bundle before rebuilding so a failed build cannot leave old scripts behind.
  fs.rmSync(hostBundleGz, { force: true });
  console.log("[companion] rebuilding host-bundle.js.gz via pnpm companion:build...");
  runPnpm(["companion:build"], {
    cwd: rootDir,
    env: { ...process.env, MODE: "package" },
  });
}

function buildCompanion(cfg) {
  const compBinName = cfg.isWin ? "henji-companion.exe" : "henji-companion";
  const compPayloadGz = path.join(payloadDir, `${compBinName}.gz`);
  const compBuildBin = path.join(buildDir, compBinName);

  if (skipCompanion && fs.existsSync(compPayloadGz)) {
    console.log(`[companion] --skip-companion: reusing ${path.basename(compPayloadGz)}`);
    return;
  }

  ensureCompanionInputs(cfg);

  const env = {
    ...process.env,
    CGO_ENABLED: "0",
    GOOS: cfg.goos,
    GOARCH: cfg.goarch,
  };

  const sysoPath = path.join(installerDir, "cmd", "companion", `rsrc_windows_${cfg.goarch}.syso`);
  try {
    if (cfg.isWin) {
      run(
        "go",
        [
          "run",
          "-tags",
          "mygo_nowebview",
          "./cmd/gen-winres",
          "-arch",
          cfg.goarch,
          "-name",
          "痕迹 AI",
          "-slug",
          "henji-companion",
          "-identifier",
          "com.henjicc.henji-ai-ps.companion",
          "-version",
          cfg.version,
          "-doc-icon=false",
          "-out",
          path.relative(installerDir, sysoPath),
        ],
        { cwd: installerDir, env },
      );
    }

    const ldflags = cfg.isWin ? "-s -w -H=windowsgui" : "-s -w";
    console.log(`[companion] building ${compBinName} (v${cfg.version})...`);
    run(
      "go",
      [
        "build",
        "-tags",
        "mygo_nowebview,embed_companion_ui",
        `-ldflags=${ldflags}`,
        "-o",
        compBuildBin,
        "./cmd/companion",
      ],
      { cwd: installerDir, env },
    );

    const raw = fs.readFileSync(compBuildBin);
    const gz = zlib.gzipSync(raw, { level: 9 });
    fs.writeFileSync(compPayloadGz, gz);
    console.log(
      `[companion] gzipped ${(raw.length / 1048576).toFixed(2)} MB -> ${(gz.length / 1048576).toFixed(2)} MB`,
    );
  } finally {
    fs.rmSync(sysoPath, { force: true });
  }
}

function buildManager(cfg) {
  const outName = cfg.isWin ? "HenjiAI-PS.exe" : "HenjiAI-PS";
  const outPath = path.join(buildDir, outName);
  const env = {
    ...process.env,
    CGO_ENABLED: "0",
    GOOS: cfg.goos,
    GOARCH: cfg.goarch,
  };

  const sysoPath = path.join(installerDir, `rsrc_windows_${cfg.goarch}.syso`);
  try {
    if (cfg.isWin) {
      run(
        "go",
        [
          "run",
          "-tags",
          "mygo_nowebview",
          "./cmd/gen-winres",
          "-arch",
          cfg.goarch,
          "-version",
          cfg.version,
          "-out",
          path.basename(sysoPath),
        ],
        { cwd: installerDir, env },
      );
    }

    const ldflags = cfg.isWin
      ? `-s -w -H=windowsgui -X github.com/henjicc/henji-ai-ps/installer/internal/ui.AppVersion=${cfg.version}`
      : `-s -w -X github.com/henjicc/henji-ai-ps/installer/internal/ui.AppVersion=${cfg.version}`;

    console.log(`[manager] building ${outName} v${cfg.version} (embedded bridge + companion + on-demand login webview)...`);
    run(
      "go",
      [
        "build",
        "-tags",
        "embed_companion,embed_bridge",
        `-ldflags=${ldflags}`,
        "-o",
        outPath,
        ".",
      ],
      { cwd: installerDir, env },
    );
    const sz = fs.statSync(outPath).size;
    console.log(`[manager] ready: ${path.relative(rootDir, outPath)} (${(sz / 1048576).toFixed(2)} MB)`);
  } finally {
    fs.rmSync(sysoPath, { force: true });
  }
}

const cfg = readManifest();
await ensurePinnedBridge(cfg);
if (!syncOnly) {
  buildCompanion(cfg);
  buildManager(cfg);
}
