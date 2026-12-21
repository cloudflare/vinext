import { readFile } from "node:fs/promises";

// A PostCSS plugin whose own file read fails, for styles/plugin-read.css only.
// Its ENOENT isn't an unresolved `@import`, so it must keep its message.
export default {
  plugins: [
    {
      postcssPlugin: "read-missing-file",
      async Once(_root, { result }) {
        if (result.opts.from?.endsWith("plugin-read.css")) {
          await readFile("plugin-input.txt", "utf-8");
        }
      },
    },
  ],
};
