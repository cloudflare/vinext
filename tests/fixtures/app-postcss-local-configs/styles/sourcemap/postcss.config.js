// A plugin that shows whether PostCSS was asked for a source map.
module.exports = {
  plugins: [
    {
      postcssPlugin: "sourcemap-option",
      Once(root, { result }) {
        root.walkDecls("color", (decl) => {
          if (decl.value === "red") decl.value = result.opts.map ? "seagreen" : "salmon";
        });
      },
    },
  ],
};
