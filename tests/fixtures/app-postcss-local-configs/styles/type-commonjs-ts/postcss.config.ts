// A `.ts` config under `"type": "commonjs"`: its import doesn't make it an
// ES module, so its top-level `this` is `module.exports`.
import plugin from "../postcss-plugin.js";

this.plugins = [plugin({ color: "orange" })];
