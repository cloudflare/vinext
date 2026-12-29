export default {
  cacheComponents: true,
  // Like a locale prefix, takes every path no route matches, including the
  // build's request for the 404 page, to another path no route matches.
  async rewrites() {
    return { afterFiles: [{ source: "/:path*", destination: "/en/:path*" }] };
  },
};
