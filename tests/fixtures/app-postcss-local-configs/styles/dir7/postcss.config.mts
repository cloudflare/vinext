// An ES module TypeScript config with a local binding named `exports`, which
// is not CommonJS's `exports` and must stay the config's own.
const exports: { color?: string } = {};
exports.color = "olive";

export default {
  plugins: [
    {
      postcssPlugin: "ts-config-local-exports",
      Declaration: {
        color(decl: { value: string }) {
          if (decl.value === "red") decl.value = exports.color!;
        },
      },
    },
  ],
};
