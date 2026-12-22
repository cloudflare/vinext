import type { NextConfig } from "next";

// No cacheComponents: it rejects the `runtime` and `dynamicParams` segment
// configs the edge Route Handler and the closed routes need, which is why this
// app is separate from multi-stage-http.
export default {
  async rewrites() {
    return {
      beforeFiles: [],
      afterFiles: [],
      fallback: [{ source: "/fallback-closed/:slug", destination: "/overlap/known" }],
    };
  },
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
