// A same-pattern rewrite: the catch-all lists `aliased`, whose request is
// rewritten to a path the closed `isr-overlap/[slug]` rejects, so the
// catch-all answers it past that rejection under the rewritten path.
export default {
  // `/path/` and `/path` reach a Route Handler as they are, so a cached one
  // keeps an entry for each (isr-api-overlap).
  skipTrailingSlashRedirect: true,
  async rewrites() {
    return {
      beforeFiles: [{ source: "/isr-overlap/aliased", destination: "/isr-overlap/rewrite-target" }],
      afterFiles: [],
      fallback: [],
    };
  },
  // A config header can't forge vinext's prerender markers: the closed
  // route's own listed path is still prerendered, under the path's entry.
  async headers() {
    return [
      {
        source: "/isr-overlap/known",
        headers: [
          { key: "x-vinext-prerender-resumed-route", value: "/isr-overlap/:slug" },
          { key: "x-vinext-prerender-rewritten", value: "1" },
        ],
      },
    ];
  },
};
