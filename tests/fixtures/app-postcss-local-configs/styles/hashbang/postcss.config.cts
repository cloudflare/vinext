#!/usr/bin/env node
// A `.cts` config that starts with a hashbang and reads CommonJS globals.
module.exports = {
  plugins: [require("../postcss-plugin.js")({ color: "khaki" })],
};
