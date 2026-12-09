// Ports test/e2e/app-dir/webpack-loader-import-module/next.config.js from
// Next.js 16.4.6 (its Turbopack half: `next build` ignores the webpack()
// callback when the config has Turbopack config), plus a rule for the
// callback forms of `this.importModule` and a `type: "asset"` rule for a
// module it imports.
import path from "node:path";

export default {
  turbopack: {
    resolveAlias: {
      "alias-data": "./alias-data.mjs",
      "alias-dep": "./esm-dep.mjs",
    },
    rules: {
      "*.test-file.ts": {
        loaders: [path.join(import.meta.dirname, "test-file-loader.js")],
        as: "*.js",
      },
      "*.custom-data": {
        loaders: [path.join(import.meta.dirname, "text-to-export-loader.js")],
        as: "*.js",
      },
      "*.asset.svg": { type: "asset" },
      "*.callback-test.ts": {
        loaders: [path.join(import.meta.dirname, "callback-loader.js")],
        as: "*.js",
      },
    },
  },
};
