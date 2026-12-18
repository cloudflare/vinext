// Found from the project root (this directory) for the "./root-plugin.cjs"
// that the parent directory's postcss.config.json lists, as Next.js resolves
// plugin names from the project, not from the config file's directory.
module.exports = () => ({ postcssPlugin: "inherits-marker", Once() {} });
module.exports.postcss = true;
