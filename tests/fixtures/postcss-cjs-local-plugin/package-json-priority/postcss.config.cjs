// postcss-load-config loads the "postcss" field of package.json before this
// file, so this one is never used.
module.exports = { plugins: [require("./plugin.js")] };
