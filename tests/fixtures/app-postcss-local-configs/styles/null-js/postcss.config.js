// A null CommonJS export in a `.js` config, which Node imports natively.
// Turbopack's loader falls back to the module namespace, with no plugins.
module.exports = null;
