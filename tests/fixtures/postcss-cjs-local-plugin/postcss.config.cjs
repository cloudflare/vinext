// What `vinext init` leaves behind: a CommonJS config renamed to .cjs in a
// "type": "module" package, still requiring a local CommonJS .js plugin.
module.exports = { plugins: [require("./postcss-plugin.js")] };
