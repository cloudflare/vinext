// Ports the loader setups of Next.js's test/e2e/app-dir/webpack-loader-*,
// turbopack-loader-config and webpack-loader-conditions suites.
import path from "node:path";

export default {
  // Asset URLs carry the deployment suffix in dev and build.
  deploymentId: "loaders-test",
  turbopack: {
    rules: {
      // A raw loader gets and returns a Buffer (webpack-loader-binary). It is
      // CommonJS in a `"type": "module"` scope, as `vinext init` leaves them.
      "*.bin.txt": { loaders: ["./loaders/module-scope/byte-count.js"], as: "*.js" },
      // Loader output keeps the module's own type (webpack-loader-ts-transform).
      "*.test-file.ts": ["./loaders/typescript.cjs"],
      // this.target and this.mode (webpack-loader-misc).
      "*.misc-test.js": { loaders: ["./loaders/target-mode.cjs"] },
      // browser / foreign conditions and loader options (webpack-loader-conditions).
      "*.cond.js": [
        {
          condition: { all: ["browser", "foreign"] },
          loaders: [{ loader: "./loaders/options.cjs", options: { browser: true, foreign: true } }],
        },
        {
          condition: { all: ["browser", { not: "foreign" }] },
          loaders: [{ loader: "./loaders/options.cjs", options: { browser: true } }],
        },
        {
          condition: { not: { any: ["browser", "foreign"] } },
          loaders: [{ loader: "./loaders/options.cjs", options: { default: true } }],
        },
      ],
      // Query conditions (webpack-loader-resource-query).
      "*.words": [
        { condition: { query: "?reverse" }, loaders: ["./loaders/reverse.cjs"], as: "*.js" },
        { condition: { query: /\?upper/ }, loaders: ["./loaders/upper.cjs"], as: "*.js" },
        // A user's own `t` parameter is part of the query (Vite's is 13 digits).
        { condition: { query: "?t=custom" }, loaders: ["./loaders/upper.cjs"], as: "*.js" },
        // Turbopack has no built-in `?raw`: a rule can match it.
        { condition: { query: "?raw" }, loaders: ["./loaders/upper.cjs"], as: "*.js" },
      ],
      // this.resourceQuery, this.getResolve() and this.resolve() (webpack-loader-resolve).
      "*.resolve-test.js": { loaders: ["./loaders/resolve.cjs"] },
      // this.fs (webpack-loader-fs).
      "*.fs-test.js": { loaders: ["./loaders/fs.cjs"] },
      // Nested conditions over mode, query and content (turbopack-loader-config).
      "stub.js": [
        {
          condition: "foreign",
          loaders: [{ loader: "./loaders/stub.cjs", options: { value: "foreign" } }],
        },
        {
          condition: { not: { content: /export/ } },
          loaders: [{ loader: "./loaders/stub.cjs", options: { value: "missing export" } }],
        },
        {
          condition: {
            all: ["development", { not: { not: { query: /test=hi/, content: /export/ } } }],
          },
          loaders: [{ loader: "./loaders/stub.cjs", options: { value: "stubbed on dev" } }],
        },
        {
          condition: { all: [{ not: "development" }, { query: /test=hi/, content: /export/ }] },
          loaders: [{ loader: "./loaders/stub.cjs", options: { value: "stubbed on prod" } }],
        },
      ],
      // A loader rule takes images from the static image import
      // (webpack-loader-set-environment-variable). The loader takes an
      // absolute path there. The asset rule comes first, so it wins over the
      // `*.svg` loader rule (webpack-loader-module-type).
      "*.asset.svg": { type: "asset" },
      "*.svg": { as: "*.js", loaders: [path.join(import.meta.dirname, "loaders/svg.cjs")] },
      // A rule that makes MDX a script takes it from the MDX compiler.
      "*.mdx": { loaders: ["./loaders/text.cjs"], as: "*.js" },
      // Module types (webpack-loader-module-type, import-meta-glob-text-type).
      "*.data": { type: "bytes" },
      "*.conf": { type: "json" },
      "*.md": { type: "raw" },
      "*.notes": { type: "text" },
      // A rename restarts the matching, so this rule's `type` doesn't apply.
      "*.renamed": { loaders: ["./loaders/text.cjs"], as: "*.js", type: "raw" },
      // Turbopack globs: `*` matches dotfiles, `{a,b}` alternatives.
      "{*.brace,unused-rule}": { loaders: ["./loaders/text.cjs"], as: "*.js" },
      // `as: "*.json"` makes the loader output a JSON module.
      "*.kv": { loaders: ["./loaders/kv.cjs"], as: "*.json" },
      // A logged error fails the module (not imported by the page).
      "*.logged.js": ["./loaders/logger.cjs"],
      // A CSS loader runs ahead of Vite's CSS pipeline.
      "*.tint.css": ["./loaders/tint.cjs"],
      // `data:` URL imports by content type (turbopack-loader-content-type).
      // Only data URLs have one, so no file matches these.
      "*": [
        {
          condition: { contentType: "text/javascript" },
          loaders: ["./loaders/content-js.cjs"],
          as: "*.js",
        },
        // The rename above drops the content type, so this rule doesn't
        // apply to the JavaScript data URL again.
        {
          condition: { contentType: "text/*" },
          loaders: ["./loaders/content-text.cjs"],
          as: "*.js",
        },
        {
          condition: { contentType: /^image\// },
          loaders: ["./loaders/content-image.cjs"],
          as: "*.js",
        },
      ],
    },
  },
  // Like webpack-loader-set-environment-variable, the config also has a
  // webpack() rule. `next build` runs Turbopack, which ignores it, so vinext
  // must not run it either: its loader fails any module it runs on.
  webpack(config) {
    config.module.rules.push({ test: /\.(?:svg|words)$/, use: ["./loaders/webpack-only.cjs"] });
    return config;
  },
};
