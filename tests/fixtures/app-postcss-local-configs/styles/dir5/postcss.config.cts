// A CommonJS TypeScript config: `require` and `module.exports`, with types.
const plugin: (options: { color: string }) => unknown = require("../postcss-plugin.js");

module.exports = {
  plugins: [plugin({ color: "teal" })],
};
