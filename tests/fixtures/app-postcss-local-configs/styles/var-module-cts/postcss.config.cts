// A `.cts` config that redeclares the CommonJS wrapper's `module` and
// `require` parameters with `var`, which keeps their values.
var module;
var require = require;
const plugin = require("../postcss-plugin.js");

module.exports = { plugins: [plugin({ color: "coral" })] };
