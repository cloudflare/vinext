// Root PostCSS plugin. It does NOT transform `color`, so the per-directory
// configs' colors show which config ran. It turns `background-color: red`
// into `green`, which shows where the root config ran.
const plugin = () => ({
  postcssPlugin: "root-background",
  Declaration: {
    "background-color"(decl) {
      if (decl.value === "red") {
        decl.value = "green";
      }
    },
  },
});
plugin.postcss = true;
module.exports = plugin;
