// A `.cts` config that reads CommonJS globals and declares the names of
// vinext's CommonJS interop helpers itself.
const __vinextCjsModule = "a";
const __vinextInitialExports = "b";
const __vinextCreateRequire = "c";
void [__vinextCjsModule, __vinextInitialExports, __vinextCreateRequire];

module.exports = {
  plugins: [require("../postcss-plugin.js")({ color: "olive" })],
};
