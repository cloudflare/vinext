// A `.ts` config under `"type": "module"`, with no import or export: it is
// an ES module, so its top-level `this` is `undefined`.
const plugin = require("../postcss-plugin.js");

const esm = this === undefined;

module.exports = { plugins: [plugin({ color: esm ? "gold" : "crimson" })] };
