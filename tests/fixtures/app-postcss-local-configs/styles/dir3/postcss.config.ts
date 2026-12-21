// A TypeScript config with syntax Node's type stripping rejects (an enum).
enum Color {
  Orange = "orange",
}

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
