import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import vinext from "vinext";
import { nitro } from "nitro/vite";

export default defineConfig({
  plugins: [
    vinext({
      images: {
        optimizer: { adapter: fileURLToPath(new URL("./image-optimizer.ts", import.meta.url)) },
      },
    }),
    nitro(),
  ],
});
