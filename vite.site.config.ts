import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dirname = fileURLToPath(new URL(".", import.meta.url));
const pkgVersion = (
  JSON.parse(readFileSync(resolve(dirname, "package.json"), "utf8")) as {
    version: string;
  }
).version;

interface WorkflowManifestAsset {
  workflows?: Array<{
    id?: string;
    template?: {
      file?: string;
      uiFile?: string;
    };
  }>;
}

// Single source of truth: publish curated ComfyUI workflow JSON assets directly
// from installer/assets into site/dist/workflows without duplicating tracked copies.
function copyCuratedWorkflowsPlugin(): Plugin {
  const manifestSrc = resolve(
    dirname,
    "installer/assets/workflows-manifest.json",
  );
  const templatesSrcDir = resolve(dirname, "installer/assets/templates");
  let isSsr = false;
  let outDir = resolve(dirname, "site/dist");

  return {
    name: "henji-ai-ps-site-workflows",
    apply: "build",
    configResolved(config) {
      isSsr = Boolean(config.build.ssr);
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      if (isSsr) return;

      const manifest = JSON.parse(
        readFileSync(manifestSrc, "utf8"),
      ) as WorkflowManifestAsset;
      if (
        !Array.isArray(manifest.workflows) ||
        manifest.workflows.length === 0
      ) {
        throw new Error(
          `Curated workflow manifest is empty or invalid: ${manifestSrc}`,
        );
      }

      const targetWorkflowsDir = resolve(outDir, "workflows");
      const targetTemplatesDir = resolve(targetWorkflowsDir, "templates");
      rmSync(targetWorkflowsDir, { recursive: true, force: true });
      mkdirSync(targetTemplatesDir, { recursive: true });

      copyFileSync(
        manifestSrc,
        resolve(targetWorkflowsDir, "workflows-manifest.json"),
      );

      const templateFiles = readdirSync(templatesSrcDir, {
        withFileTypes: true,
      })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => entry.name)
        .sort();

      const copiedRelativePaths = new Set<string>();
      for (const fileName of templateFiles) {
        const srcPath = resolve(templatesSrcDir, fileName);
        JSON.parse(readFileSync(srcPath, "utf8"));
        copyFileSync(srcPath, resolve(targetTemplatesDir, fileName));
        copiedRelativePaths.add(`templates/${fileName}`);
      }

      for (const workflow of manifest.workflows) {
        for (const relPath of [
          workflow.template?.file,
          workflow.template?.uiFile,
        ]) {
          if (typeof relPath === "string" && relPath.length > 0) {
            if (!copiedRelativePaths.has(relPath)) {
              throw new Error(
                `Workflow "${workflow.id ?? "unknown"}" references missing template "${relPath}"`,
              );
            }
          }
        }
      }
    },
  };
}

export default defineConfig({
  root: resolve(dirname, "site"),
  base: "/t/henji-ai-ps/",
  plugins: [
    react(),
    {
      name: "henji-ai-ps-site-version-html",
      transformIndexHtml(html) {
        return html.replaceAll("%HENJI_PS_VERSION%", pkgVersion);
      },
    },
    copyCuratedWorkflowsPlugin(),
  ],
  define: {
    __HENJI_PS_FALLBACK_VERSION__: JSON.stringify(pkgVersion),
  },
  resolve: {
    alias: {
      "@site": resolve(dirname, "site/src"),
    },
  },
  clearScreen: false,
  server: {
    port: 5176,
    strictPort: true,
  },
  preview: {
    port: 5176,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
