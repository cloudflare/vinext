// A CommonJS TypeScript config that sets `exports.plugins`, the shorthand for
// `module.exports.plugins`.
const plugin: (options: { color: string }) => unknown = require("../postcss-plugin.js");

exports.plugins = [plugin({ color: "navy" })];
