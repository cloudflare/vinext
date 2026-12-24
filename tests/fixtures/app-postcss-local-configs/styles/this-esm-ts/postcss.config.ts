// A `.ts` config with ES module syntax: its top-level `this` is `undefined`.
import plugin from "../postcss-plugin.js";

const esm = this === undefined;

export default {
  plugins: [plugin({ color: esm ? "plum" : "crimson" })],
};
