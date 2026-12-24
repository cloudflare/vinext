// A CommonJS config Node loads natively. It counts how many times it loads.
globalThis.__reloadJsPostcssConfigLoads = (globalThis.__reloadJsPostcssConfigLoads ?? 0) + 1;

module.exports = {
  plugins: [require("../postcss-plugin.js")({ color: "tan" })],
};
