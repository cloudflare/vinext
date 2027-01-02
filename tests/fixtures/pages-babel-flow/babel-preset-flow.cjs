// Stand-in for @babel/preset-flow, which the workspace doesn't install: it
// enables Babel's Flow parser plugin and removes the Flow type syntax.
module.exports = function presetFlow(api) {
  api.assertVersion(7);
  return {
    plugins: [
      {
        name: "strip-flow-types",
        manipulateOptions(_options, parserOptions) {
          parserOptions.plugins.push("flow");
        },
        visitor: {
          Flow(path) {
            path.remove();
          },
        },
      },
    ],
  };
};
