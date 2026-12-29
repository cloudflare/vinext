// Config rewrites from one listed dynamic page's path to another's. `next
// build` renders each listed path by its page without routing, so the
// destination's getStaticPaths still runs once.
export default {
  async rewrites() {
    return {
      beforeFiles: [{ source: "/rewrite-before/:slug", destination: "/rewrite-to/:slug" }],
      afterFiles: [{ source: "/rewrite-after/:slug", destination: "/rewrite-to/:slug" }],
      fallback: [],
    };
  },
};
