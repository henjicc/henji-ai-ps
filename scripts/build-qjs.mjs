#!/usr/bin/env node
// Build henji_qjs.dll (QuickJS-NG C bridge) with MSVC /O1 /GL /LTCG /MT so the
// resulting DLL depends ONLY on KERNEL32.dll and runs under CGO_ENABLED=0 via syscall.
// Outputs:
//   - installer/build/qjs/henji_qjs.dll
//   - installer/cmd/companion/payload/henji_qjs.dll.gz

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const repoRoot = process.cwd();
const manifestPath = path.join(
  repoRoot,
  "installer/internal/jsruntime/quickjs_manifest.json",
);
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const bridgeSrc = path.join(
  repoRoot,
  "installer/internal/jsruntime/csrc/henji_qjs.c",
);
const srcDir =
  process.env.QJS_SRC_DIR || path.join(repoRoot, ".local/quickjs-ng");
const outDir = path.join(repoRoot, "installer/build/qjs");
const dllOut = path.join(outDir, "henji_qjs.dll");
const payloadDir = path.join(repoRoot, "installer/cmd/companion/payload");
const gzOut = path.join(payloadDir, "henji_qjs.dll.gz");

function ensureSources() {
  if (!fs.existsSync(path.join(srcDir, "quickjs.c"))) {
    fs.mkdirSync(path.dirname(srcDir), { recursive: true });
    console.log(`[build-qjs] Cloning quickjs-ng @ ${manifest.commit.slice(0, 12)}...`);
    execFileSync("git", ["init", srcDir], { stdio: "inherit" });
    execFileSync("git", ["-C", srcDir, "remote", "add", "origin", manifest.repository], {
      stdio: "inherit",
    });
    execFileSync(
      "git",
      ["-C", srcDir, "fetch", "--depth", "1", "origin", manifest.commit],
      { stdio: "inherit" },
    );
    execFileSync("git", ["-C", srcDir, "checkout", "--detach", "FETCH_HEAD"], {
      stdio: "inherit",
    });
  } else {
    const head = execFileSync("git", ["-C", srcDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    if (head !== manifest.commit) {
      console.log(`[build-qjs] Updating cached quickjs-ng -> ${manifest.commit.slice(0, 12)}...`);
      execFileSync(
        "git",
        ["-C", srcDir, "fetch", "--depth", "1", "origin", manifest.commit],
        { stdio: "inherit" },
      );
      execFileSync("git", ["-C", srcDir, "checkout", "--detach", "FETCH_HEAD"], {
        stdio: "inherit",
      });
    }
  }
}

function findVcvars64() {
  if (process.env.VCVARS64_BAT && fs.existsSync(process.env.VCVARS64_BAT)) {
    return process.env.VCVARS64_BAT;
  }
  const vswhere = path.join(
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  );
  if (fs.existsSync(vswhere)) {
    const installPath = execFileSync(
      vswhere,
      [
        "-latest",
        "-products",
        "*",
        "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "-property",
        "installationPath",
      ],
      { encoding: "utf8" },
    ).trim();
    if (installPath) {
      const candidate = path.join(
        installPath,
        "VC",
        "Auxiliary",
        "Build",
        "vcvars64.bat",
      );
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  for (const edition of ["Enterprise", "Professional", "Community", "BuildTools"]) {
    for (const year of ["2022", "2025", "2019"]) {
      for (const pf of [
        process.env.ProgramFiles || "C:\\Program Files",
        process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      ]) {
        const candidate = path.join(
          pf,
          "Microsoft Visual Studio",
          year,
          edition,
          "VC",
          "Auxiliary",
          "Build",
          "vcvars64.bat",
        );
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error(
    "MSVC vcvars64.bat not found. Install Visual Studio C++ Build Tools or set VCVARS64_BAT.",
  );
}

function buildWindowsDll() {
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(payloadDir, { recursive: true });
  const objDir = path.join(outDir, "obj");
  fs.mkdirSync(objDir, { recursive: true });

  const vcvars = findVcvars64();
  const cFiles = [
    bridgeSrc,
    ...manifest.sources.map((s) => path.join(srcDir, s)),
  ];
  const quotedFiles = cFiles.map((f) => `"${f}"`).join(" ");
  const objDirSlash = objDir.replace(/\\/g, "/");
  const batPath = path.join(outDir, "build-qjs-temp.bat");
  const batBody = [
    "@echo off",
    `call "${vcvars}" >nul || exit /b 1`,
    `cl.exe /nologo /O2 /GL /MT /std:c11 /experimental:c11atomics /D_CRT_SECURE_NO_WARNINGS /I"${srcDir}" /Fo"${objDirSlash}/" /LD ${quotedFiles} /link /LTCG /DLL /OPT:REF /OPT:ICF /OUT:"${dllOut}"`,
  ].join("\r\n");
  fs.writeFileSync(batPath, batBody, "utf8");
  let res;
  try {
    res = spawnSync("cmd.exe", ["/d", "/c", batPath], {
      stdio: "inherit",
      cwd: outDir,
    });
  } finally {
    fs.rmSync(batPath, { force: true });
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }

  const raw = fs.readFileSync(dllOut);
  const gz = zlib.gzipSync(raw, { level: 9 });
  fs.writeFileSync(gzOut, gz);
  console.log(
    `[build-qjs] Built ${path.relative(repoRoot, dllOut)} (${(raw.length / 1024).toFixed(1)} KB, gzip ${(gz.length / 1024).toFixed(1)} KB)`,
  );
}

if (process.platform !== "win32") {
  console.error("[build-qjs] Only Windows MSVC build is implemented so far.");
  process.exit(1);
}

ensureSources();
buildWindowsDll();
