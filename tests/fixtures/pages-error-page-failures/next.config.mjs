// A cacheable policy reaches the error response before its hooks run.
export default {
  async headers() {
    return [
      { source: "/", headers: [{ key: "Cache-Control", value: "public, max-age=3600" }] },
      {
        source: "/not-found-page",
        headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
      },
      {
        source: "/static-not-found-page",
        headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
      },
    ];
  },
};
