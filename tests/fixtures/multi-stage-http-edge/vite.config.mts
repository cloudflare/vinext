import { defineConfig } from "vite-plus";
import vinext from "../../../packages/vinext/dist/index.js";
import { httpStageCacheAdapter } from "../multi-stage-http/http-stage-cache";

export default defineConfig({
  build: { manifest: true },
  plugins: [
    vinext({ cache: { cdn: httpStageCacheAdapter(new URL("./", import.meta.url)) } }),
    { name: "independent-http-stage-host" },
  ],
});
