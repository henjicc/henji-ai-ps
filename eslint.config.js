import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "site/dist/**",
      "public/webview-ui/**",
      "installer/build/**",
      "installer/payload/**",
      "installer/cmd/companion/payload/**",
      "ccx/**",
      "zip/**",
      "node_modules/**",
      "old_version/**",
      ".worktrees/**",
      ".local/**",
      ".local-data/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/ban-ts-comment": "off",
      // UXP host modules (uxp/photoshop/os) are accessed via require() at runtime.
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    // 底层模块不得反向依赖状态、业务编排或界面，见 docs/rules/architecture.md。
    files: ["src/{core,infrastructure,photoshop}/**/*.ts"],
    ignores: ["**/*.spec.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(\\.\\./)+(store|features|webview|webview-bridge)(/|$)",
              message: "底层模块不得依赖上层；改用参数或回调由调用方注入。",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "scripts/**/*.{js,mjs,cjs}",
      "site/scripts/**/*.{js,mjs,cjs}",
      ".claude/hooks/**/*.{js,mjs,cjs}",
    ],
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    // .hjps 扩展运行在独立 QuickJS-NG 沙箱中，仅声明宿主真实提供的全局对象（见 installer/internal/ui/extension_skill.md）。
    files: ["extensions/**/*.js"],
    languageOptions: {
      globals: {
        console: "readonly",
        performance: "readonly",
        queueMicrotask: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        btoa: "readonly",
        atob: "readonly",
        TextEncoder: "readonly",
        TextDecoder: "readonly",
        crypto: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
      },
    },
  },
);
