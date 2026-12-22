// A cacheable next.config policy on the page without a default export, which
// the development server's 500 must not keep.
const cacheable = [{ key: "Cache-Control", value: "public, max-age=3600" }];

export default {
  generateBuildId: () => "test-build-id",
  async headers() {
    return [
      { source: "/no-default-export", headers: cacheable },
      { source: "/_next/data/:buildId/no-default-export.json", headers: cacheable },
    ];
  },
};
