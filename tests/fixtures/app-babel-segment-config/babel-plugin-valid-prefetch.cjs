// Rewrites any string literal "not-a-prefetch-value" to "auto", so the Babel
// output has a valid `prefetch` where the source on disk has an invalid one.
module.exports = function validPrefetch(api) {
  api.assertVersion(7);
  return {
    name: "valid-prefetch",
    visitor: {
      StringLiteral(path) {
        if (path.node.value === "not-a-prefetch-value") path.node.value = "auto";
      },
    },
  };
};
