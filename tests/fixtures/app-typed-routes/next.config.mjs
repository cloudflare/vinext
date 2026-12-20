// Ported from Next.js: test/e2e/app-dir/typed-routes/next.config.js
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/typed-routes/next.config.js
/** @type {import('next').NextConfig} */
const nextConfig = {
  typedRoutes: true,
  async redirects() {
    return [
      {
        source: "/blog/:category/:slug*",
        destination: "/posts/:category/:slug*",
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: [],
      afterFiles: [
        {
          source: "/docs-old/:path+",
          destination: "/docs/:path+",
        },
        {
          source: "/api-legacy/:version/:endpoint*",
          destination: "/api/:version/:endpoint*",
        },
      ],
      fallback: [],
    };
  },
};

export default nextConfig;
