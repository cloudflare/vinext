// Names itself after the options it was created with.
module.exports = (...args) => ({
  postcssPlugin: `options-plugin:${JSON.stringify(args)}`,
  Once() {},
});
module.exports.postcss = true;
