// The same config rewrites under `output: "export"`. `next build` applies no
// rewrites to an export (export/index.ts), so each listed path is exported by
// its own page and the destination's getStaticPaths still runs once.
export default {
  output: "export",
  async rewrites() {
    return {
      beforeFiles: [{ source: "/rewrite-before/:slug", destination: "/rewrite-to/:slug" }],
      afterFiles: [{ source: "/rewrite-after/:slug", destination: "/rewrite-to/:slug" }],
      fallback: [],
    };
  },
};
