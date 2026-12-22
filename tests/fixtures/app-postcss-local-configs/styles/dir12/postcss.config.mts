// An ES module TypeScript config with its own `module` binding, whose
// `module.exports` is not CommonJS's.
const module: { exports: { color?: string } } = { exports: {} };
module.exports.color = "gold";

export default {
  plugins: [
    {
      postcssPlugin: "ts-config-local-module",
      Declaration: {
        color(decl: { value: string }) {
          if (decl.value === "red") decl.value = module.exports.color!;
        },
      },
    },
  ],
};
