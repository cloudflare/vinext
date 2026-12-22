// A CommonJS TypeScript config that fills `exports.plugins` with a logical
// assignment.
const plugin: (options: { color: string }) => unknown = require("../postcss-plugin.js");

exports.plugins ??= [];
exports.plugins.push(plugin({ color: "maroon" }));
