// Loads only through vinext's CommonJS fallback, then names a plugin that
// doesn't exist.
const options = require("./options.js");

module.exports = { ...options, plugins: { "./does-not-exist.js": {} } };
