// A `.cts` config that loads its plugin with a TypeScript import-equals
// declaration, which TypeScript compiles to `const plugin = require(...)`.
import plugin = require("../postcss-plugin.js");

module.exports = { plugins: [plugin({ color: "salmon" })] };
