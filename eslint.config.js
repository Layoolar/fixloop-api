import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "src/generated/**", "node_modules/**", "coverage/**", "scripts/**"] },
  js.configs.recommended,
  // Runs in shoppers' browsers, as it is.
  { files: ["assets/**"], languageOptions: { sourceType: "script", globals: Object.fromEntries(["window", "document", "location", "localStorage", "crypto", "fetch", "btoa", "URL", "setTimeout", "clearTimeout"].map((g) => [g, "readonly"])) } },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-console": "error",
    },
  },
);
