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
      ".uxp-smoke/**",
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
);
