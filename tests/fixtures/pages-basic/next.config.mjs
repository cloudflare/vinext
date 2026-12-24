// Used by Vitest: pages-router.test.ts. Proxies
// /external-headers/<phase>/* to the local upstream whose port the test sends.
const externalHeadersRewrite = (phase) => ({
  source: `/external-headers/${phase}/:path*`,
  has: [{ type: "header", key: "x-test-upstream-port", value: "(?<upstreamPort>\\d+)" }],
  destination: "http://127.0.0.1::upstreamPort/:path*",
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  pageExtensions: ["js", "jsx", "ts", "tsx", "mdx"],
  generateBuildId: () => "test-build-id",
  env: {
    CUSTOM_VAR: "hello-from-config",
  },
  experimental: {
    allowedRevalidateHeaderKeys: ["x-revalidate-token"],
  },
  // Used by E2E: pages-router-prod/image-local-patterns.spec.ts — every local
  // path without a query string (the Next.js default), plus one query string
  // the default rejects, so the spec observes the configured list. The SVG
  // query is listed for image-middleware.spec.ts, so that source reaches the
  // content-type check.
  images: {
    localPatterns: [
      { pathname: "/**", search: "" },
      { pathname: "/heart.png", search: "?v=listed" },
      { pathname: "/heart.png", search: "?etag=staged" },
      { pathname: "/logo.svg", search: "?.png" },
    ],
  },
  async redirects() {
    return [
      // Used by Vitest: pages-router.test.ts — an image source at a build
      // asset URL stays immutable after it redirects.
      {
        source: "/_next/static/media/image-source-alias.png",
        destination: "/heart.png",
        permanent: false,
      },
      // Outside the build's media output, the same redirect keeps the
      // must-revalidate policy, as Next.js' `isStatic` covers media only.
      {
        source: "/_next/static/image-source-alias.png",
        destination: "/heart.png",
        permanent: false,
      },
      {
        source: "/old-about",
        destination: "/about",
        permanent: true,
      },
      // Used by Vitest: pages-router.test.ts (statusCode answers as is)
      {
        source: "/status-code-redirect",
        destination: "/about",
        statusCode: 301,
      },
      {
        source: "/repeat-redirect/:id",
        destination: "/docs/:id/:id",
        permanent: false,
      },
      {
        source: "/redirect-before-middleware-rewrite",
        destination: "/about",
        permanent: false,
      },
      {
        source: "/redirect-before-middleware-response",
        destination: "/about",
        permanent: false,
      },
      // Used by E2E: pages-router-prod/config-query-params.spec.ts — source
      // params substituted into a redirect destination query.
      {
        source: "/query-param-redirect/:next",
        destination: "/about?next=/:next&safe=1",
        permanent: false,
      },
      // Used by E2E: pages-router-prod/config-query-params.spec.ts — a decoded
      // query capture at the start of a local destination must not become
      // protocol-relative.
      {
        source: "/query-capture-redirect",
        destination: "/:to",
        permanent: false,
        has: [{ type: "query", key: "to", value: "(?<to>.*)" }],
      },
      // Used by E2E: pages-router-prod/config-query-params.spec.ts — a captured control character is
      // percent-encoded the same way in every request mode.
      {
        source: "/control-capture-redirect",
        destination: "/target/:x",
        permanent: false,
        has: [{ type: "query", key: "x", value: "(?<x>[\\s\\S]*)" }],
      },
      // Used by E2E: pages-router-prod/config-query-params.spec.ts — non-ASCII
      // destination characters are percent-encoded and the template is parsed
      // like a URL in the Location header.
      {
        source: "/non-ascii-redirect/:slug",
        destination: "/docs/치과/:slug#섹션",
        permanent: true,
      },
      {
        source: "/non-ascii-query-redirect",
        destination: "/about?from=서울",
        permanent: false,
      },
      {
        source: "/normalized-redirect/:slug",
        destination: "/x/./y/../../docs/:slug?",
        permanent: false,
      },
      {
        source: "/non-ascii-external-redirect",
        destination: "https://한국.example/치과",
        permanent: false,
      },
      // Used by E2E: pages-router-prod/redirect-conditions.spec.ts — header and
      // cookie condition values are server-only and must stay out of the
      // public client bundle.
      {
        source: "/server-condition-redirect/header",
        destination: "/about",
        permanent: false,
        has: [
          {
            type: "header",
            key: "x-redirect-capability",
            value: "header-capability-5f0c2e",
          },
        ],
      },
      {
        source: "/server-condition-redirect/shadowed",
        destination: "/about",
        permanent: false,
        has: [
          {
            type: "cookie",
            key: "redirect-capability",
            value: "cookie-capability-9a41d7",
          },
        ],
      },
      {
        source: "/server-condition-redirect/shadowed",
        destination: "/nav-test",
        permanent: false,
      },
      {
        source: "/server-condition-redirect/component-only",
        destination: "/about",
        permanent: false,
        has: [
          {
            type: "cookie",
            key: "redirect-capability",
            value: "cookie-capability-9a41d7",
          },
        ],
      },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: [
        externalHeadersRewrite("before-files"),
        {
          source: "/before-rewrite",
          destination: "/about",
        },
        {
          source: "/repeat-rewrite/:id",
          destination: "/docs/:id/:id",
        },
        // Used by E2E: pages-router-prod/config-query-params.spec.ts — a source
        // param substituted into a destination query value must stay one value
        // on the server and in the client router's beforeFiles rewrite resolution.
        {
          source: "/query-param-rewrite/:term",
          destination: "/ssr-query?q=:term&fixed=1",
        },
        // The `api` prefix keeps this source outside the fixture middleware
        // matcher, so a soft navigation takes its query from the client
        // router's own rewrite resolution instead of a middleware data probe.
        {
          source: "/api-query-param-rewrite/:term",
          destination: "/rewrite-navigation/0/destination?q=:term&fixed=1",
        },
        {
          source: "/rewrite-navigation/:id",
          destination: "/rewrite-navigation/:id/destination",
        },
        // Ported from Next.js:
        // test/e2e/use-router-with-rewrites/use-router-with-rewrites.test.ts
        // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/use-router-with-rewrites/use-router-with-rewrites.test.ts
        {
          source: "/rewrite-navigation-same/1",
          destination: "/rewrite-navigation-same/001",
        },
        {
          source: "/rewrite-navigation-same/2",
          destination: "/rewrite-navigation-same/002",
        },
        {
          source: "/rewrite-navigation-same/3",
          destination: "/rewrite-navigation-same/003",
        },
        // Used by E2E: external-rewrite-host-capture.spec.ts. A request-controlled
        // capture in an external destination host must not be able to
        // retarget the proxy.
        {
          source: "/proxy-external-host-capture",
          has: [{ type: "query", key: "host", value: "(?<proxyHost>.*)" }],
          destination: "http://:proxyHost.invalid/host-capture",
        },
        // Used by E2E: external-rewrite-host-capture.spec.ts. A request-controlled
        // capture in an external destination path must stay inside that path
        // and keep the destination's own query.
        {
          source: "/proxy-external-path-capture",
          has: [
            { type: "header", key: "x-test-upstream-port", value: "(?<upstreamPort>\\d+)" },
            { type: "query", key: "file", value: "(?<file>.*)" },
          ],
          destination: "http://127.0.0.1::upstreamPort/public/:file?revision=published",
        },
        // Used by Vitest: pages-router.test.ts — beforeFiles rewrite gated on
        // a cookie injected by middleware. Middleware injects mw-before-user=1
        // when ?mw-auth is present. The beforeFiles rewrite should see this
        // cookie because beforeFiles runs after middleware per Next.js docs.
        {
          source: "/mw-gated-before",
          has: [{ type: "cookie", key: "mw-before-user" }],
          destination: "/about",
        },
      ],
      afterFiles: [
        externalHeadersRewrite("after-files"),
        {
          source: "/after-rewrite",
          destination: "/about",
        },
        {
          source: "/nav-test",
          destination: "/about",
        },
        // Used by Vitest: pages-router.test.ts — afterFiles rewrite gated on
        // a cookie injected by middleware. Middleware injects mw-user=1 via
        // x-middleware-request-cookie when ?mw-auth is present. The afterFiles
        // rewrite should see this cookie because afterFiles runs after middleware.
        {
          source: "/mw-gated-rewrite",
          has: [{ type: "cookie", key: "mw-user" }],
          destination: "/about",
        },
      ],
      fallback: [
        externalHeadersRewrite("fallback"),
        {
          source: "/fallback-rewrite",
          destination: "/about",
        },
      ],
    };
  },
  async headers() {
    return [
      // Used by Vitest: pages-router.test.ts. The image endpoint encodes a
      // public file's staged ETag.
      {
        source: "/heart.png",
        has: [{ type: "query", key: "etag", value: "staged" }],
        headers: [{ key: "ETag", value: '"staged-source-etag"' }],
      },
      // Used by Vitest: pages-router.test.ts. Only an image replaces the
      // staged representation headers; an error keeps Content-Type and
      // Content-Encoding. Content-Range is kept on both.
      {
        source: "/_next/image",
        has: [{ type: "header", key: "x-representation-headers" }],
        headers: [
          { key: "Content-Encoding", value: "gzip" },
          { key: "Content-Range", value: "bytes 0-1/2" },
          { key: "Content-Type", value: "text/x-config" },
          { key: "X-Config-Image", value: "1" },
        ],
      },
      // Used by Vitest: pages-router.test.ts
      {
        source: "/external-headers/:path*",
        headers: [
          { key: "Set-Cookie", value: "config-cookie=1; Path=/" },
          { key: "x-config-header", value: "1" },
        ],
      },
      // Used by Vitest: pages-router.test.ts
      ...["/config-cookie-page", "/config-cookie-redirect", "/config-cookie-response"].map(
        (source) => ({
          source,
          headers: [{ key: "Set-Cookie", value: "config-cookie=1; Path=/" }],
        }),
      ),
      // Used by Vitest: pages-router.test.ts, and Playwright:
      // pages-router-prod/initial-props-cache-control.spec.ts. A config
      // Cache-Control replaces the getServerSideProps default on redirect and
      // notFound exits, and the getInitialProps default, as in Next.js.
      ...["/gssp-redirect", "/gssp-not-found", "/nav-compat-gip/cache-policy"].map((source) => ({
        source,
        has: [{ type: "query", key: "config-cache-control" }],
        headers: [{ key: "Cache-Control", value: "public, max-age=60" }],
      })),
      // Used by Playwright: pages-router-prod/image-bypass-types.spec.ts. Like
      // Next.js, /_next/image keeps a source max-age above minimumCacheTTL.
      {
        source: "/vinext-image.jxl",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
      // Used by Vitest: pages-router.test.ts. An unmatched path's 404 keeps
      // its never-cache policy over this rule.
      {
        source: "/subresource-404/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
      {
        source: "/storage-policy/short-browser",
        headers: [{ key: "Cache-Control", value: "public, max-age=1" }],
      },
      {
        source: "/storage-policy/long-browser",
        headers: [{ key: "Cache-Control", value: "private, max-age=300" }],
      },
      {
        source: "/storage-policy/no-store",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },

      // Used by Playwright: tests/e2e/pages-api-config-headers.ts. The API
      // handler reads, extends and replaces these before they reach the response.
      {
        source: "/api/config-headers",
        headers: [
          { key: "Link", value: '</sitemap.xml>; rel="sitemap"' },
          { key: "x-config-override", value: "config" },
          { key: "x-config-untouched", value: "config" },
          { key: "Set-Cookie", value: "config-cookie=1; Path=/" },
        ],
      },
      {
        source: "/api/(.*)",
        headers: [
          {
            key: "X-Custom-Header",
            value: "vinext",
          },
        ],
      },
      // Used by Vitest: pages-router.test.ts — has/missing conditions on headers
      // Ported from PR #47 by @ibruno
      {
        source: "/about",
        has: [{ type: "cookie", key: "logged-in" }],
        headers: [{ key: "X-Auth-Only-Header", value: "1" }],
      },
      {
        source: "/about",
        missing: [{ type: "cookie", key: "logged-in" }],
        headers: [{ key: "X-Guest-Only-Header", value: "1" }],
      },
      {
        source: "/about",
        headers: [{ key: "X-Page-Header", value: "about-page" }],
      },
      // Test that Vary headers from config are additive (append, not replace)
      {
        source: "/ssr",
        headers: [{ key: "Vary", value: "Accept-Language" }],
      },
      {
        source: "/headers-before-middleware-rewrite",
        headers: [{ key: "X-Rewrite-Source-Header", value: "1" }],
      },
    ];
  },
};

export default nextConfig;
