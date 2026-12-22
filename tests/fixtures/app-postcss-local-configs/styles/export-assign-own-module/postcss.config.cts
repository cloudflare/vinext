// A TypeScript CommonJS export assignment in a config that binds its own
// `module`: SWC renames that binding, so the assignment still sets the
// CommonJS module's exports.
const module = { exports: { plugins: [] } };

export = {
  plugins: [
    {
      postcssPlugin: "export-assign-own-module",
      Declaration: {
        color(decl: { value: string }) {
          if (decl.value === "red")
            decl.value = module.exports.plugins.length === 0 ? "indigo" : "red";
        },
      },
    },
  ],
};
