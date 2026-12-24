// A guarded `require()` the bundler can't resolve, like sharp's
// `require("@img/sharp-libvips-dev/include")`.
let guarded = null;
try {
  guarded = require("guarded-missing/include");
} catch {
  // Optional.
}
module.exports = guarded;
// CommonJS, unlike ESM, allows a top-level `return`.
if (guarded === null) return;
