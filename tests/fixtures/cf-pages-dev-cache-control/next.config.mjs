// A cacheable next.config policy, which the development `no-store` replaces
// on a rendered page and a response user code ends keeps.
const cacheable = [{ key: "Cache-Control", value: "public, max-age=3600" }];

export default {
  async headers() {
    return [
      { source: "/config", headers: cacheable },
      { source: "/ends-response", headers: cacheable },
      { source: "/spoofed-marker", headers: cacheable },
      { source: "/redirect-status", headers: cacheable },
    ];
  },
};
