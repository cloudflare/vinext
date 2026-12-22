// An ES module config that exports the names of vinext's CommonJS interop
// sentinels besides its default export, which is its config.
import plugin from "../postcss-plugin.js";

export const __vinext_cjs_exports = { exports: { plugins: [] } };
export const __vinext_cjs_initial_exports = {};

export default {
  plugins: [plugin({ color: "orchid" })],
};
