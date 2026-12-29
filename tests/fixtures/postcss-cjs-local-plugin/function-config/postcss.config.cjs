// A function config that require()s a local CommonJS .js file, with an
// object-form plugin entry that postcss-load-config resolves relative to this
// file.
const options = require("./options.js");

module.exports = (ctx) => ({
  ...options,
  env: ctx.env,
  plugins: { "../postcss-plugin.js": {} },
});
