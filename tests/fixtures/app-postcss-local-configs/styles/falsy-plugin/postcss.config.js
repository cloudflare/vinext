// An array entry that isn't a plugin. PostCSS rejects it under Turbopack, which
// passes array entries through unchanged.
module.exports = {
  plugins: [false],
};
