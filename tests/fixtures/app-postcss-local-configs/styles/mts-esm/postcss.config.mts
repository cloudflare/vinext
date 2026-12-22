// An ES module TypeScript config, which has no CommonJS globals.
const esm =
  typeof require === "undefined" && typeof module === "undefined" && typeof exports === "undefined";

export default {
  plugins: [
    {
      postcssPlugin: "mts-config-esm-scope",
      Declaration: {
        color(decl: { value: string }) {
          if (decl.value === "red") decl.value = esm ? "wheat" : "crimson";
        },
      },
    },
  ],
};
