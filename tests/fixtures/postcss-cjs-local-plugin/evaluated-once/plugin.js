// CommonJS, which "type": "module" makes Node load as ESM. Only this config
// requires it, so no other test has it in Node's module cache.
const plugin = () => ({ postcssPlugin: "evaluated-once-plugin" });
plugin.postcss = true;
module.exports = plugin;
