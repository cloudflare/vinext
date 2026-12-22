// A TypeScript config whose plugin, when a test opens a gate on globalThis,
// waits on it before importing a module through the config's runner.
const state: {
  __gatedPostcss?: { reached: () => void; gate: Promise<void> };
} = globalThis;

export default {
  plugins: [
    {
      postcssPlugin: "ts-config-gated-import",
      async Once(root: { walkDecls(prop: string, cb: (decl: { value: string }) => void): void }) {
        const gated = state.__gatedPostcss;
        if (gated) {
          gated.reached();
          await gated.gate;
        }
        const { color } = await import("./helper.ts");
        root.walkDecls("color", (decl) => {
          if (decl.value === "red") decl.value = color;
        });
      },
    },
  ],
};
