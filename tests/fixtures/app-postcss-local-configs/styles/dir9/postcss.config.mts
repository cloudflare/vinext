// An ES module TypeScript config that imports a binding named `exports`, which
// is not CommonJS's `exports`.
import { exports } from "./values";

exports.color = "silver";

export default {
  plugins: [
    {
      postcssPlugin: "ts-config-imported-exports",
      Declaration: {
        color(decl: { value: string }) {
          if (decl.value === "red") decl.value = exports.color!;
        },
      },
    },
  ],
};
