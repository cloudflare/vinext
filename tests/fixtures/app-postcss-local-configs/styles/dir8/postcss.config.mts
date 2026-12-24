// A TypeScript config Node can run, whose plugin imports a TypeScript module
// only when PostCSS runs it. It counts how many times it loads.
const state: { __dir8PostcssConfigLoads?: number } = globalThis;
state.__dir8PostcssConfigLoads = (state.__dir8PostcssConfigLoads ?? 0) + 1;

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
