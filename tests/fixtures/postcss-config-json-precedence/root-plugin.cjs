// Listed by the root postcss.config.json, which a `css.postcss` search
// directory must override.
module.exports = () => ({ postcssPlugin: "root-marker", Once() {} });
module.exports.postcss = true;
