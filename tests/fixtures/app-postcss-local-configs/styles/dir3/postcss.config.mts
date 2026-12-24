// An ES module TypeScript config. It imports a TypeScript module without an
// extension, and through it syntax Node's type stripping rejects (an enum).
import { Color } from "./color";

export default {
  plugins: [
    {
      postcssPlugin: "ts-config-color",
      Declaration: {
        color(decl: { value: string }) {
          if (decl.value === "red") {
            decl.value = Color.Orange;
          }
        },
      },
    },
  ],
};
