/** @type {import('vinext').NextConfig} */
export default {
  output: "export",
  basePath: "/docs",
  trailingSlash: false,
  // Next.js's export calls each handler directly, so these never replace a
  // handler's body. A redirect or rewrite of a handler's path must not write
  // its own answer under the handler's filename.
  async redirects() {
    return [{ source: "/api/redirected", destination: "/", permanent: false }];
  },
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/api/rewritten", destination: "/" },
        // The destination handler throws: its error isn't this handler's.
        { source: "/api/rewritten-to-throws", destination: "/api/throws-at-request" },
      ],
    };
  },
};
