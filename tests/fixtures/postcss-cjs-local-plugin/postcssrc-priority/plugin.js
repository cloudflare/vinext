// CommonJS, which "type": "module" makes Node load as ESM. Only this config
// requires it, so no other test has it in Node's module cache.
module.exports = () => ({ postcssPlugin: "never-used" });
module.exports.postcss = true;
