import { defineConfig } from "vite";
import vinext from "vinext";

// The inline config replaces next.config.mjs, which turns the Babel config off.
export default defineConfig({
  plugins: [vinext({ nextConfig: {} })],
});
