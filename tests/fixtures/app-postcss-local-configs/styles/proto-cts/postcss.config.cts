// A `.cts` config that only replaces the prototype of `module.exports`,
// whose `plugins` the loader then reads through it.
const plugin = require("../postcss-plugin.js");

Object.setPrototypeOf(module.exports, { plugins: [plugin({ color: "linen" })] });
