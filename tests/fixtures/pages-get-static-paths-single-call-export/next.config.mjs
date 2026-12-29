// The same config rewrites under `output: "export"`, where the build must still
// export a page for every listed path, rewritten or not.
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
