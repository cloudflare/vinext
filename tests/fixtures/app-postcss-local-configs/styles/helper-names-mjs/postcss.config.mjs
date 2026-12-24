// An ES module config that exports, directly and through `export *`, values
// shaped like a CommonJS wrapper besides its default export, which is its
// config.
import plugin from "../postcss-plugin.js";

export * from "./wrapper-shaped.mjs";
export const __vinext_cjs_exports = { exports: { plugins: [] } };
export const __vinext_cjs_initial_exports = {};

export default {
  plugins: [plugin({ color: "orchid" })],
};
