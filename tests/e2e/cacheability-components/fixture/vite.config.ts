// @ts-nocheck
// This isolated non-workspace fixture receives its dependencies from the
// Playwright web-server setup immediately before the production build.
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";
import vinext from "vinext";
import { workersCacheCdnAdapter } from "../../../../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";

// No build prerender: /use-cache-invalid-nesting and
// /use-cache-private-in-unstable-cache compose "use cache: private" in ways
// Next.js rejects, and `next build` fails for them (Next.js
// test/e2e/app-dir/cache-components-errors/use-cache-private.util.ts). These
// specs probe and request every page at runtime, where they answer 500.
export default defineConfig({
  plugins: [
    vinext({ cache: { cdn: workersCacheCdnAdapter() } }),
    cloudflare({
      viteEnvironment: {
        name: "rsc",
        childEnvironments: ["ssr"],
      },
    }),
  ],
});
