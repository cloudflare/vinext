// A `.cts` config that reads CommonJS globals and declares the names of
// vinext's CommonJS interop helpers itself.
const __vinextInitialExports = "a";
const __vinextCreateRequire = "b";
const __vinext_cjs_exports = "c";
const __vinext_cjs_initial_exports = "d";
void [
  __vinextInitialExports,
  __vinextCreateRequire,
  __vinext_cjs_exports,
  __vinext_cjs_initial_exports,
];

module.exports = {
  plugins: [require("../postcss-plugin.js")({ color: "olive" })],
};
