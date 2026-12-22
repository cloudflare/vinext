// A cacheable next.config policy, which the development `no-store` replaces
// on a rendered page and a response user code ends keeps.
const cacheable = [{ key: "Cache-Control", value: "public, max-age=3600" }];

export default {
  async headers() {
    return [
      { source: "/config", headers: cacheable },
      { source: "/ends-response", headers: cacheable },
      // A next.config copy of the page handler's internal marker header.
      {
        source: "/spoofed-marker",
        headers: [...cacheable, { key: "x-vinext-pages-own-cache-control", value: "1" }],
      },
      { source: "/redirect-status", headers: cacheable },
      // A notFound result keeps it while the 404 page's hooks run, unless the
      // source page's `_app.getInitialProps` replaces it.
      { source: "/not-found-config", headers: cacheable },
      { source: "/gsp-not-found-app-policy", headers: cacheable },
      // router-server.ts's 404 case replaces it for a `fallback: false` miss.
      { source: "/fallback-false/unlisted", headers: cacheable },
    ];
  },
};
