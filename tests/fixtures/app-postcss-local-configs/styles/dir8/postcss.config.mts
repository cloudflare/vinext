// A TypeScript config Node can run, whose plugin imports a TypeScript module
// only when PostCSS runs it.
export default {
  plugins: [
    {
      postcssPlugin: "ts-config-deferred-import",
      async Once(root: { walkDecls(prop: string, cb: (decl: { value: string }) => void): void }) {
        const { color } = await import("./helper.ts");
        root.walkDecls("color", (decl) => {
          if (decl.value === "red") decl.value = color;
        });
      },
    },
  ],
};
