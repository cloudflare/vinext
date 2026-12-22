// A JavaScript ES module config that imports a TypeScript module Node can't
// run natively. Turbopack runs `.mjs` configs through its module pipeline.
import { Color } from "./color.ts";

export default {
  plugins: [
    {
      postcssPlugin: "mjs-config-ts-import",
      Declaration: {
        color(decl) {
          if (decl.value === "red") decl.value = Color.Coral;
        },
      },
    },
  ],
};
