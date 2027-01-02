// Rewrites any string literal "partial" to "not-a-prefetch-value", so the
// Babel output has an invalid `prefetch` where the source on disk has a valid one.
module.exports = function invalidPrefetch(api) {
  api.assertVersion(7);
  return {
    name: "invalid-prefetch",
    visitor: {
      StringLiteral(path) {
        if (path.node.value === "partial") path.node.value = "not-a-prefetch-value";
      },
    },
  };
};
