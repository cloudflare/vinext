import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

// next-intl's playground switches routing and next.config options on
// NEXT_PUBLIC_USE_CASE. Parallel builds need separate outputs and Vite locks.
const useCase = process.env.NEXT_PUBLIC_USE_CASE || "main";
const outputRoot = useCase === "main" ? "dist" : `.vinext/${useCase}`;

export default defineConfig({
  cacheDir: `node_modules/.vite/${useCase}`,
  plugins: [
    vinext({
      clientOutDir: `${outputRoot}/client`,
      rscOutDir: `${outputRoot}/server`,
      ssrOutDir: `${outputRoot}/server/ssr`,
    }),
    cloudflare({
      viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
    }),
  ],
  // The domains use cases browse example.de, never.example.com, etc., mapped
  // to the preview server.
  preview: { allowedHosts: true },
});
