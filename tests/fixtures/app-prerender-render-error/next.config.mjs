/** @type {import('vinext').NextConfig} */
export default {
  async rewrites() {
    return {
      // A static page whose path a rewrite moves to a page that throws.
      // Next.js's export worker renders the source page itself, without
      // request rewrites, so the destination's error fails no build.
      beforeFiles: [
        { source: "/rewrite-source", destination: "/rewrite-target/a" },
        // Only adds a query: the same page renders, and its error fails the
        // build.
        { source: "/query-rewrite", destination: "/query-rewrite?from=rewrite" },
        // Only adds a trailing slash, which App Router matching drops: the
        // same page renders, and its error fails the build.
        { source: "/trailing-slash-rewrite", destination: "/trailing-slash-rewrite/" },
        // Adds a query that the page reads, which leaves it dynamic.
        {
          source: "/query-rewrite-reads-query",
          destination: "/query-rewrite-reads-query?from=rewrite",
        },
      ],
    };
  },
};
