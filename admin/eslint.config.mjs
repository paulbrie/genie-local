import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    // the other instances' builds (APP_DIST_DIR: .next-dev, .next-prod, a test instance's)
    ".next-*/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Spiridush Desktop's Rust build output
    "desktop/src-tauri/target/**",
    "desktop/src-tauri/gen/**",
  ]),
]);

export default eslintConfig;
