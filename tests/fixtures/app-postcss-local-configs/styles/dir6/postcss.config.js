// Prepends a rule to the root it is given, once per run, and applies the
// shared color plugin.
module.exports = {
  plugins: [
    require("../postcss-plugin.js")({ color: "maroon" }),
    {
      postcssPlugin: "test-prepend",
      OnceExit(root, { Rule, Declaration }) {
        root.prepend(
          new Rule({
            selector: ".dir6-prepend",
            nodes: [new Declaration({ prop: "--prepended", value: "1" })],
          }),
        );
      },
    },
  ],
};
