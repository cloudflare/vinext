import { readFile } from "node:fs/promises";

// Named like postcss-import's own reader, whose frame tells an unresolved
// `@import` apart from a plugin's read: only that frame in Vite's bundled
// postcss-import.js may count.
async function loadImportContent(file) {
  // Awaited, so this frame is on the read error's async stack.
  return await readFile(file, "utf-8");
}

// A PostCSS plugin whose own file read fails, for styles/plugin-read.css only.
// That stylesheet `@import`s styles/plugin-input.css, which resolves, and the
// plugin then fails to read `plugin-input.css` from the working directory. Its
// ENOENT isn't an unresolved `@import`, so it must keep its message.
export default {
  plugins: [
    {
      postcssPlugin: "read-missing-file",
      async Once(_root, { result }) {
        if (result.opts.from?.endsWith("plugin-read.css")) {
          await loadImportContent("plugin-input.css");
        }
      },
    },
  ],
};
