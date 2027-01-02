// Only the postcss.config.json in this directory lists this plugin.
module.exports = () => ({ postcssPlugin: "search-dir-marker", Once() {} });
module.exports.postcss = true;
