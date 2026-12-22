// A CommonJS TypeScript config that defines a non-enumerable property on
// `module.exports`.
const plugin: (options: { color: string }) => unknown = require("../postcss-plugin.js");

Object.defineProperty(module.exports, "plugins", { value: [plugin({ color: "sienna" })] });
