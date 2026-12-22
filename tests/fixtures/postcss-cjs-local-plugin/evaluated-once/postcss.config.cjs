// Counts its evaluations before it requires a local CommonJS .js plugin that
// "type": "module" makes Node load as ESM. vinext must run it only once.
globalThis.__vinextPostcssConfigEvaluations =
  (globalThis.__vinextPostcssConfigEvaluations ?? 0) + 1;

module.exports = { plugins: [require("./plugin.js")] };
