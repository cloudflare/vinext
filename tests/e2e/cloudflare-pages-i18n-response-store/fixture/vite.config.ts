// @ts-nocheck
// The isolated fixture borrows the Response Store demo's dependencies at server startup.
import { cloudflare } from "@cloudflare/vite-plugin";
import { responseStoreAdapter } from "@vinext/cloudflare/cache/response-store-adapter";
import { defineConfig } from "vite";
import vinext from "vinext";

export default defineConfig({
  plugins: [vinext({ cache: responseStoreAdapter({ mode: "self-contained" }) }), cloudflare()],
});
