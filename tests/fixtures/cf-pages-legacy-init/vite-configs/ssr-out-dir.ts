import { defineConfig } from "vite";

export default defineConfig({
  environments: { ssr: { build: { outDir: "build/worker" } } },
  plugins: [],
});
