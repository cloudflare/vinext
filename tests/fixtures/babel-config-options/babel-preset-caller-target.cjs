// Replaces `__BABEL_TARGET__` with the `target` Babel's caller reports.
module.exports = function presetCallerTarget(api) {
  api.assertVersion(7);
  const target = api.caller((caller) => caller?.target);
  return {
    plugins: [
      ({ types }) => ({
        name: "inline-caller-target",
        visitor: {
          Identifier(path) {
            if (path.node.name === "__BABEL_TARGET__") {
              path.replaceWith(types.stringLiteral(String(target)));
            }
          },
        },
      }),
    ],
  };
};
