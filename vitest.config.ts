import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        kvNamespaces: ["SPEC_CACHE"],
        r2Buckets: ["SPEC_BUCKET"],
        workerLoaders: { LOADER: {} },
        bindings: {
          ADMIN_TOKEN: "test-admin-secret",
          MAX_EXECUTE_REQUESTS: "5",
          MAX_RESPONSE_CHARS: "4000",
        },
      },
    }),
  ],
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/**/*.node.test.ts"],
  },
});
