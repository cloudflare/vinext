// A TypeScript CommonJS export assignment that reads no other CommonJS global.
export = {
  plugins: [
    {
      postcssPlugin: "export-assign-only",
      Declaration: {
        color(decl: { value: string }) {
          if (decl.value === "red") decl.value = "sienna";
        },
      },
    },
  ],
};
