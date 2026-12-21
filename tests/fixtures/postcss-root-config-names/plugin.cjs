// Turns `color: red` into the given color.
const plugin = (opts = {}) => ({
  postcssPlugin: "test-root-config-name",
  Declaration: {
    color(decl) {
      if (decl.value === "red") decl.value = opts.color;
    },
  },
});
plugin.postcss = true;
module.exports = plugin;
