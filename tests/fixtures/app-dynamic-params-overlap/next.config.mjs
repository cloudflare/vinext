// A same-pattern rewrite: the catch-all lists `aliased`, whose request is
// rewritten to a path the closed `isr-overlap/[slug]` rejects, so the
// catch-all answers it past that rejection under the rewritten path.
export default {
  async rewrites() {
    return {
      beforeFiles: [{ source: "/isr-overlap/aliased", destination: "/isr-overlap/rewrite-target" }],
      afterFiles: [],
      fallback: [],
    };
  },
};
