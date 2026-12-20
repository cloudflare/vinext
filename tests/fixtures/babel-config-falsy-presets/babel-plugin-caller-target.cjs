// Replaces the `__BABEL_TARGET__` identifier with the `target` Babel's caller
// reports.
module.exports = function pluginCallerTarget(api) {
  api.assertVersion(7);
  const target = api.caller((caller) => caller?.target);
  return {
    name: "inline-caller-target",
    visitor: {
      Identifier(path) {
        if (path.node.name === "__BABEL_TARGET__") {
          path.replaceWith(api.types.stringLiteral(String(target)));
        }
      },
    },
  };
};
