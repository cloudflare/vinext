// CommonJS PostCSS plugin. Under "type": "module" Node classifies this .js
// file as ESM, so loading it natively throws "module is not defined".
const plugin = () => ({
  postcssPlugin: "local-cjs-plugin",
  Declaration: {
    color(decl) {
      if (decl.value === "red") decl.value = "green";
    },
  },
});
plugin.postcss = true;
module.exports = plugin;
