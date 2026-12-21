import type { NextConfig } from "next";

// No cacheComponents: it rejects the `runtime` segment config the edge Route
// Handler needs, which is why this app is separate from multi-stage-http.
export default {
  async headers() {
    return [
      {
        source: "/api/config-header-collision/:path*",
        headers: [
          { key: "X-Config-Collision", value: "config" },
          { key: "WWW-Authenticate", value: "Bearer realm=config" },
        ],
      },
    ];
  },
} satisfies NextConfig;
