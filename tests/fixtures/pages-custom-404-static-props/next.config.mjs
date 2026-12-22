// A cacheable policy reaches the notFound response before its 404 page's hooks
// run.
const cacheable = [{ key: "Cache-Control", value: "public, max-age=3600" }];

export default {
  async headers() {
    return [
      { source: "/gsp-not-found", headers: cacheable },
      { source: "/gssp-not-found", headers: cacheable },
    ];
  },
};
