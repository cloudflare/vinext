// A plugin whose factory is async: it returns a Promise, not a plugin.
module.exports = async () => ({ postcssPlugin: "async-factory" });
