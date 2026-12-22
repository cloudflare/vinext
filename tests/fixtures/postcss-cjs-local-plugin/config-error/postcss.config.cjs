// A config whose own code throws on its first evaluation only. vinext must not
// evaluate it again through its CommonJS fallback, which only helps with a
// local CommonJS .js file loaded as ESM.
globalThis.__vinextPostcssConfigErrorEvaluations =
  (globalThis.__vinextPostcssConfigErrorEvaluations ?? 0) + 1;
if (globalThis.__vinextPostcssConfigErrorEvaluations === 1) {
  throw new Error("config failed on its first evaluation");
}

module.exports = { plugins: [require("../postcss-plugin.js")] };
