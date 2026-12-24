// A module whose exports are a Promise of a factory, not a factory.
module.exports = Promise.resolve(() => ({ postcssPlugin: "thenable-export" }));
