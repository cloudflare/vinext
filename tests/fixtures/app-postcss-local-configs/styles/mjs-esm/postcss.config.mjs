// An ES module config, which has no CommonJS globals.
const esm =
  typeof require === "undefined" && typeof module === "undefined" && typeof exports === "undefined";

export default {
  plugins: [
    {
      postcssPlugin: "mjs-config-esm-scope",
      Declaration: {
        color(decl) {
          if (decl.value === "red") decl.value = esm ? "wheat" : "crimson";
        },
      },
    },
  ],
};
