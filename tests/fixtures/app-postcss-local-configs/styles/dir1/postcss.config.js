// Counts how many times it loads, so a test can check a build loads it once.
globalThis.__dir1PostcssConfigLoads = (globalThis.__dir1PostcssConfigLoads ?? 0) + 1;

module.exports = {
  plugins: [require("../postcss-plugin.js")({ color: "blue" })],
};
