// A `.cts` config that exports through its top-level `this`, which is
// `module.exports` in a CommonJS module.
const plugin = require("../postcss-plugin.js");

this.plugins = [plugin({ color: "teal" })];
