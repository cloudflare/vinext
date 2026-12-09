/**
 * Next.js config for the app-basic test fixture.
 *
 * This config serves both Vitest integration tests (app-router.test.ts)
 * and Playwright E2E tests (config-redirect.spec.ts, routing-misc.spec.ts).
 *
 * IMPORTANT: The Vitest test previously wrote a temporary next.config.mjs.
 * Since next.config.ts takes priority over .mjs, this file must include
 * all redirects/rewrites/headers that those tests expect.
 */
import type { NextConfig } from "vinext";

// Used by Vitest: app-router-dev-server.test.ts, app-router-production-server.test.ts. Proxies
// /external-headers/<phase>/* to the local upstream whose port the test sends.
const externalHeadersRewrite = (phase: string) => ({
  source: `/external-headers/${phase}/:path*`,
  has: [{ type: "header" as const, key: "x-test-upstream-port", value: "(?<upstreamPort>\\d+)" }],
  destination: "http://127.0.0.1::upstreamPort/:path*",
});

const nextConfig: NextConfig = {
  ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
    ? {
        basePath: "/docs",
        i18n: { locales: ["en", "fr"], defaultLocale: "en" },
      }
    : {}),
  // Used by E2E: nextjs-compat/gesture-transitions.spec.ts — enabled
  // fixture-wide solely for that spec (the only observable effect is the
  // optional `experimental_gesturePush` method being attached). Note this
  // means the fixture does NOT represent the default (gate-off) config, so
  // don't assert the method's absence against this fixture.
  experimental: {
    gestureTransition: true,
    // Used by E2E: app-router/instrumentation-client-transition-events.spec.ts —
    // onRouterTransitionStart receives a start event instead of null, so the
    // fixture does NOT represent the default (null event) config.
    instrumentationClientRouterTransitionEvents: true,
    // Used by E2E: optimize-imports-client-barrel.spec.ts — a "use client"
    // barrel whose imports SSR rewrites to the modules that define them.
    // optimize-imports-resolution.spec.ts — barrels resolved like Vite resolves
    // them: by export condition order and from each importer's installed copy.
    optimizePackageImports: ["fake-client-barrel", "fake-copy-barrel", "fake-export-order-barrel"],
  },

  // Used by Vitest: app-router-production-server.test.ts — a next/dynamic()
  // call site inside this package only gets preload metadata when the package
  // is transpiled, matching Turbopack's foreign-code rule.
  //
  // fake-tsconfig-exact-lib stays in the Pages server bundle, so builds into a
  // temporary outDir don't need node_modules next to the output.
  transpilePackages: ["fake-css-module-lib", "fake-tsconfig-exact-lib"],

  // Used by E2E: app-router/instrumentation-client-inject.spec.ts — a
  // CommonJS module that installs its hook after load, and an ESM module whose
  // hook can be made to throw. Ported from Next.js'
  // test/e2e/instrumentation-client-hook/inject fixture.
  instrumentationClientInject: [
    "./instrumentation-client-inject-late-hook.cjs",
    // The same late hook from a CommonJS package, which dev serves through
    // the deps optimizer.
    "fake-instrumentation-inject",
    "./instrumentation-client-inject-throws.js",
  ],

  // Used by E2E: app-router-prod/image-local-patterns.spec.ts — every local
  // path without a query string (the Next.js default), plus one query string
  // the default rejects, so the spec observes the configured list. The SVG
  // query is listed for image-middleware.spec.ts, so that source reaches the
  // content-type check.
  images: {
    localPatterns: [
      { pathname: "/**", search: "" },
      { pathname: "/heart.png", search: "?v=listed" },
      { pathname: "/logo/logo.svg", search: "?.png" },
    ],
    // Small enough for a checked-in source to pass it; logo/too-large-svg.png
    // does. Coverage: tests/e2e/app-router-prod/image-middleware.spec.ts
    maximumResponseBody: 2_000_000,
  },

  // Used by E2E: app-router/use-cache.spec.ts, app-router-prod/use-cache.spec.ts —
  // a custom profile and an overridden built-in read by cacheLife().
  cacheLife: {
    customProfile: { revalidate: 120, expire: 3600 },
    minutes: { stale: 30, revalidate: 90, expire: 1800 },
  },

  // Default is false — trailing slashes are stripped (redirects /about/ → /about)
  // trailingSlash: false,

  // Used by Vitest: nextjs-compat/react-max-headers-length.test.ts — caps the
  // total emitted preload `Link` header length. Env-driven so the test can
  // start a fresh dev server per configured value (matching the upstream
  // fixture's TEST_REACT_MAX_HEADERS_LENGTH switch). Undefined when unset, so
  // the rest of the suite keeps the default behavior.
  reactMaxHeadersLength: process.env.TEST_REACT_MAX_HEADERS_LENGTH
    ? Number.parseInt(process.env.TEST_REACT_MAX_HEADERS_LENGTH, 10)
    : undefined,

  async redirects() {
    return [
      // Used by E2E: external-redirect-host-capture.spec.ts. A request-controlled
      // capture in an external redirect host must not move the Location to
      // another host.
      {
        source: "/redirect-external-host-capture",
        has: [{ type: "query", key: "host", value: "(?<redirectHost>.*)" }],
        destination: "https://:redirectHost.example.com/landing",
        permanent: false,
      },
      // Used by Vitest: app-router.test.ts
      {
        source: "/old-about",
        destination: "/about",
        permanent: true,
      },
      // Used by Vitest: app-router.test.ts (permanent: false → 307)
      {
        source: "/old-blog/:slug",
        destination: "/blog/:slug",
        permanent: false,
      },
      // Used by Vitest: app-router.test.ts — repeated param substitution
      {
        source: "/repeat-redirect/:id",
        destination: "/blog/:id/:id",
        permanent: false,
      },
      // Used by E2E: config-redirect.spec.ts (permanent → 308)
      {
        source: "/config-redirect-source",
        destination: "/about",
        permanent: true,
      },
      // Used by E2E: config-redirect.spec.ts and Vitest:
      // app-router-production-server.test.ts (statusCode answers as is)
      {
        source: "/config-redirect-status-code",
        destination: "/about",
        statusCode: 301,
      },
      // Used by E2E: config-redirect.spec.ts (non-permanent → 307)
      {
        source: "/config-redirect-query",
        destination: "/about?from=config",
        permanent: false,
      },
      // Used by E2E: config-redirect.spec.ts — has cookie condition
      {
        source: "/has-cookie-redirect",
        destination: "/about",
        permanent: false,
        has: [{ type: "cookie", key: "redirect-me" }],
      },
      // Used by E2E: config-redirect.spec.ts — missing cookie condition
      {
        source: "/missing-cookie-redirect",
        destination: "/about",
        permanent: false,
        missing: [{ type: "cookie", key: "stay-here" }],
      },
      // Used by E2E: config-redirect.spec.ts
      {
        source: "/redirect-test-config",
        destination: "/about",
        permanent: false,
      },
      // Used by E2E: config-redirect.spec.ts — source params substituted into
      // a redirect destination query.
      {
        source: "/query-param-redirect/:next",
        destination: "/about?next=/:next&safe=1",
        permanent: false,
      },
      // Used by E2E: config-redirect.spec.ts — a decoded query capture at the
      // start of a local destination must not become protocol-relative.
      {
        source: "/query-capture-redirect",
        destination: "/:to",
        permanent: false,
        has: [{ type: "query", key: "to", value: "(?<to>.*)" }],
      },
      // Used by E2E: config-redirect.spec.ts — a captured control character is
      // percent-encoded the same way in every request mode.
      {
        source: "/control-capture-redirect",
        destination: "/target/:x",
        permanent: false,
        has: [{ type: "query", key: "x", value: "(?<x>[\\s\\S]*)" }],
      },
      // Used by E2E: config-redirect.spec.ts — non-ASCII destination characters
      // are percent-encoded and the template is parsed like a URL in the
      // Location header.
      {
        source: "/non-ascii-redirect/:slug",
        destination: "/blog/치과-:slug#섹션",
        permanent: true,
      },
      {
        source: "/non-ascii-query-redirect",
        destination: "/about?from=서울",
        permanent: false,
      },
      {
        source: "/normalized-redirect/:slug",
        destination: "/x/./y/../../blog/:slug?",
        permanent: false,
      },
      {
        source: "/non-ascii-external-redirect",
        destination: "https://한국.example/치과",
        permanent: false,
      },
      // Ported from Next.js v16.2.6:
      // test/e2e/app-dir/rsc-query-routing/next.config.js
      {
        source: "/nextjs-compat/rsc-query-routing/redirect/source",
        destination: "/nextjs-compat/rsc-query-routing/redirect/dest",
        permanent: true,
      },
      // Used by E2E: app-router-encoded-basepath-i18n/config-redirect.spec.ts —
      // the basePath and locale prefix the destination template before it is
      // parsed, so dot segments resolve against them.
      {
        source: "/basepath-dot-redirect",
        destination: "/../outside",
        permanent: false,
      },
      {
        source: "/basepath-root-redirect",
        destination: "/",
        permanent: false,
      },
    ];
  },

  async rewrites() {
    return {
      beforeFiles: [
        externalHeadersRewrite("before-files"),
        // Used by E2E: app-router-prod/image-middleware.spec.ts — a config
        // rewrite to the image endpoint serves the destination's query.
        {
          source: "/config-image-rewrite",
          destination: "/_next/image?url=%2Fheart.png&w=640&q=75",
        },
        // Used by E2E: config-redirect.spec.ts — a source param substituted
        // into a destination query value must stay one value.
        {
          source: "/query-param-rewrite/:term",
          destination: "/nextjs-compat/search-params-key?q=:term&fixed=1",
        },
        {
          source: "/route-cache-choice",
          destination: "/route-cache-identity/about",
          has: [{ type: "query", key: "view", value: "about" }],
        },
        {
          source: "/route-cache-choice",
          destination: "/route-cache-identity/nested/about",
          has: [{ type: "query", key: "view", value: "nested" }],
        },
        {
          source: "/route-cache-rewrite/:slug*",
          destination: "/route-handler-cache-identity/:slug*",
        },
        // Encoded App Page params must have the same canonical representation
        // on direct requests and config rewrites. In i18n mode the `/en/...`
        // sources are `locale: false`: like Next.js, a localized source is
        // prefixed again (`/:nextInternalLocale(en|fr)/en/...`) and never
        // matches the default-locale request `/en/...`.
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity/rewrite/:path*"
            : "/encoded-parity/rewrite/:path*",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          destination: "/encoded-parity/page/:path*",
        },
        // Used by E2E: app-router-encoded-basepath-i18n — every rewrite phase
        // serializes a literal non-ASCII destination like Next.js, but keeps a
        // substituted `..` capture verbatim instead of resolving it.
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/before"
            : "/encoded-parity-pages/before",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          destination: "/encoded-parity-café",
        },
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/before-dynamic"
            : "/encoded-parity-pages/before-dynamic",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          destination: "/pages-to-app/café",
        },
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/before-capture"
            : "/encoded-parity-pages/before-capture",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          has: [{ type: "query", key: "n", value: "(?<n>.*)" }],
          destination: "/pages-to-app/:n",
        },
        // Used by Vitest: app-router.test.ts
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/rewrite-about"
            : "/rewrite-about",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          destination: "/about",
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
        // Used by Vitest: app-router.test.ts — repeated param substitution
        {
          source: "/repeat-rewrite/:slug",
          destination: "/docs/:slug/:slug",
        },
        // Used by Vitest: app-router.test.ts (external proxy credential stripping)
        // Only active when TEST_EXTERNAL_PROXY_TARGET env var is set.
        ...(process.env.TEST_EXTERNAL_PROXY_TARGET
          ? [
              {
                source: "/proxy-external-test/:path*",
                destination: `${process.env.TEST_EXTERNAL_PROXY_TARGET}/:path*`,
              },
            ]
          : []),
        // Used by Vitest: app-router.test.ts — beforeFiles rewrite gated on a
        // cookie injected by middleware. In App Router order, beforeFiles runs
        // after middleware, so it should see middleware-injected cookies.
        {
          source: "/mw-gated-before",
          has: [{ type: "cookie", key: "mw-before-user" }],
          destination: "/about",
        },
        // Used by Vitest: app-router-next-config-dev.test.ts — unused source
        // params must be appended to the destination query and exposed through
        // App Router searchParams, matching Next.js prepareDestination.
        {
          source: "/rewrite-search-param/:term",
          destination: "/search?q=from-rewrite",
        },
        // Used by Playwright: app-router-prod/static-hydration.spec.ts — a
        // client page's searchParams come from the rewritten query.
        {
          source: "/client-page-search-params/rewritten/:q",
          destination: "/client-page-search-params?q=:q",
        },
        {
          source: "/client-page-search-params/delayed-rewritten/:q",
          destination: "/client-page-search-params/delayed?q=:q",
        },
        {
          source: "/client-page-search-params/action",
          has: [{ type: "header", key: "next-action" }],
          destination: "/client-page-search-params/action?q=from-action",
        },
        // Used by Playwright: app-router/client-page-search-params-hmr.spec.ts
        {
          source: "/client-page-search-params/hmr",
          has: [{ type: "cookie", key: "client-page-hmr-q" }],
          destination: "/client-page-search-params/hmr?q=from-cookie",
        },
        // Used by E2E: app-router/interception-rewritten-source.spec.ts — a
        // member page that beforeFiles rewrites to an unmatched path, which an
        // afterFiles rule routes back to the member page.
        {
          source: "/gated-members/:id",
          has: [{ type: "cookie", key: "gated-detour" }],
          destination: "/gated-detour/:id",
        },
      ],
      afterFiles: [
        {
          source: "/rewrite-destination-after/app/:slug",
          destination: "/rewrite-destination-app/:slug",
        },
        {
          source: "/rewrite-destination-after/pages/:slug",
          destination: "/rewrite-destination-pages/:slug",
        },
        externalHeadersRewrite("after-files"),
        // Used by E2E: app-router-prod/pages-prefetch-as-app-route.spec.ts — a
        // config rewrite onto the Pages route the client router filter flags.
        {
          source: "/prefetch-flagged-pretty",
          destination: "/prefetch-flagged-prefix",
        },
        // Used by E2E: app-router-encoded-basepath-i18n (see beforeFiles).
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/after"
            : "/encoded-parity-pages/after",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          destination: "/encoded-parity-café",
        },
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/after-dynamic"
            : "/encoded-parity-pages/after-dynamic",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          destination: "/pages-to-app/café",
        },
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/after-capture"
            : "/encoded-parity-pages/after-capture",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          has: [{ type: "query", key: "n", value: "(?<n>.*)" }],
          destination: "/pages-to-app/:n",
        },
        // Used by Vitest: app-router.test.ts
        { source: "/after-rewrite-about", destination: "/about" },
        // Used by E2E: app-router/isr.spec.ts — a rewrite onto a dynamic
        // metadata route is served and keyed like its decoded destination.
        {
          source: "/metadata-rewrite-card/:slug",
          destination: "/metadata-rewrite-key/:slug/opengraph-image",
        },
        {
          source: "/metadata-rewrite-icon/:slug/:id",
          destination: "/metadata-rewrite-key/:slug/icon/:id",
        },
        // Used by E2E: app-router-prod/multipart-late-routing.spec.ts
        { source: "/after-files-upload", destination: "/api/methods" },
        // Used by E2E: app-router-prod/server-action-late-routing.spec.ts
        { source: "/after-files-revalidate", destination: "/nextjs-compat/action-revalidate" },
        // Ported from Next.js: test/e2e/app-dir/revalidate-path-with-rewrites/next.config.js
        // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/revalidate-path-with-rewrites/next.config.js
        {
          source: "/static",
          destination:
            process.env.__NEXT_CACHE_COMPONENTS === "true"
              ? "/cache-components/static"
              : "/legacy/static",
        },
        {
          source: "/dynamic",
          destination:
            process.env.__NEXT_CACHE_COMPONENTS === "true"
              ? "/cache-components/dynamic"
              : "/legacy/dynamic",
        },
        // Used by E2E: config-redirect.spec.ts
        { source: "/config-rewrite", destination: "/" },
        // Used by Vitest: nextjs-compat/hooks.test.ts — usePathname should
        // return the CANONICAL URL after a config rewrite, not the internal
        // rewrite target. Ported from Next.js test/e2e/app-dir/hooks/next.config.js
        // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/hooks/next.config.js
        {
          source: "/rewritten-use-pathname",
          destination: "/nextjs-compat/hooks-search",
        },
        // Ported from Next.js v16.2.6:
        // test/e2e/app-dir/rsc-query-routing/next.config.js
        {
          source: "/nextjs-compat/rsc-query-routing/rewrite/source",
          destination: "/nextjs-compat/rsc-query-routing/rewrite/dest",
        },
        // Used by E2E: app-router/interception-rewritten-source.spec.ts — a
        // member page intercepts /photos/[id], but clients without the pass
        // cookie are served the login page instead.
        {
          source: "/gated-members/:id",
          missing: [{ type: "cookie", key: "gated-pass" }],
          destination: "/gated-login",
        },
        {
          source: "/gated-detour/:id",
          destination: "/gated-members/:id",
        },
      ],
      fallback: [
        {
          source: "/rewrite-destination-fallback/app/:slug",
          destination: "/rewrite-destination-app/:slug",
        },
        {
          source: "/rewrite-destination-fallback/pages/:slug",
          destination: "/rewrite-destination-pages/:slug",
        },
        externalHeadersRewrite("fallback"),
        // Used by E2E: app-router-prod/multipart-late-routing.spec.ts
        { source: "/fallback-upload", destination: "/api/methods" },
        // Used by E2E: nextjs-compat/segment-cache-dynamic-params.spec.ts. A
        // dynamicParams = false miss resumes routing with these rewrites.
        {
          source: "/nextjs-compat/dynamic-params-fallback/:slug",
          destination: "/nextjs-compat/dynamic-params-fallback-target/:slug",
        },
        {
          source: "/nextjs-compat/dynamic-params-fallback/:slug/data",
          destination: "/nextjs-compat/dynamic-params-fallback-target/:slug",
        },
        // Used by E2E: app-router-prod/server-action-late-routing.spec.ts
        { source: "/fallback-revalidate", destination: "/nextjs-compat/action-revalidate" },
        // Used by E2E: app-router-encoded-basepath-i18n (see beforeFiles).
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/fallback"
            : "/encoded-parity-pages/fallback",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          destination: "/encoded-parity-café",
        },
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/fallback-dynamic"
            : "/encoded-parity-pages/fallback-dynamic",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          destination: "/pages-to-app/café",
        },
        {
          source: process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N
            ? "/en/encoded-parity-pages/fallback-capture"
            : "/encoded-parity-pages/fallback-capture",
          ...(process.env.VINEXT_ENCODED_PATH_BASEPATH_I18N ? { locale: false as const } : {}),
          has: [{ type: "query", key: "n", value: "(?<n>.*)" }],
          destination: "/pages-to-app/:n",
        },
        // Used by Vitest: app-router.test.ts — fallback rewrite gated on a
        // cookie injected by middleware. Fallback runs after middleware and
        // after a 404 from route matching, so it should see middleware-injected
        // cookies. /mw-gated-fallback has no real page, so it falls through.
        {
          source: "/mw-gated-fallback",
          has: [{ type: "cookie", key: "mw-fallback-user" }],
          destination: "/about",
        },
        // Used by Vitest: app-router.test.ts — mixed app/pages fallback rewrite
        // gated on a middleware-injected cookie, targeting a Pages route.
        {
          source: "/mw-gated-fallback-pages",
          has: [{ type: "cookie", key: "mw-pages-fallback-user" }],
          destination: "/pages-header-override-delete",
        },
        // Used by hybrid App+Pages dev and production tests: the Pages
        // pipeline sees the unmatched /api source first, then hands the
        // internal fallback destination to the App route handler.
        {
          source: "/api/pages-fallback-to-app/:path*",
          has: [{ type: "cookie", key: "mw-api-fallback-user" }],
          destination: "/api/fallback-rewrite-target/:path*?from=fallback",
        },
      ],
    };
  },

  async headers() {
    return [
      // Used by Playwright: app-router-prod/image-source-cache-control.spec.ts
      {
        source: "/image-source-cache-policy.png",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
      // Used by Vitest: app-router-dev-server.test.ts, app-router-production-server.test.ts.
      // An unmatched path's 404 keeps its never-cache policy over this rule.
      {
        source: "/subresource-404/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
      // Used by Vitest: app-router-production-server.test.ts
      {
        source: "/action-cache-control/config-policy",
        headers: [{ key: "Cache-Control", value: "public, s-maxage=300" }],
      },
      // Used by Vitest: app-router-dev-server.test.ts, app-router-production-server.test.ts
      {
        source: "/external-headers/:path*",
        headers: [
          { key: "Set-Cookie", value: "config-cookie=1; Path=/" },
          { key: "x-config-header", value: "1" },
        ],
      },
      // Used by Vitest: app-router-dev-server.test.ts, app-router-production-server.test.ts
      {
        source: "/api/config-cookie",
        headers: [{ key: "Set-Cookie", value: "config-cookie=1; Path=/" }],
      },
      {
        source: "/config-cookie-redirect",
        headers: [{ key: "Set-Cookie", value: "config-cookie=1; Path=/" }],
      },
      {
        source: "/config-cookie-response",
        headers: [{ key: "Set-Cookie", value: "config-cookie=1; Path=/" }],
      },
      // Used by E2E: app-router-prod/image-middleware.spec.ts
      {
        source: "/_next/image",
        headers: [
          { key: "Content-Security-Policy", value: "config-csp" },
          { key: "Content-Type", value: "text/x-config-image" },
          { key: "X-Mw-Image-Endpoint", value: "config" },
        ],
      },
      // Used by Vitest: app-router-production-server.test.ts — collisions with
      // Route Handler headers resolve like Next.js on each runtime.
      {
        source: "/api/config-header-collision/:path*",
        headers: [
          { key: "X-Config-Collision", value: "config" },
          { key: "WWW-Authenticate", value: "Bearer realm=config" },
          { key: "Vary", value: "X-Config" },
          { key: "X-Nextjs-Cache", value: "config" },
        ],
      },
      // Used by Vitest: app-router-production-server.test.ts — redirects that
      // application code returns carry config headers like Next.js; the
      // redirects() rule on /old-about does not.
      ...[
        "/redirect-test",
        "/permanent-redirect-test",
        "/nextjs-compat/api/redirect-response",
        "/response-redirect-test",
        "/nextjs-compat/action-progressive",
        "/api/pages-redirect",
        "/old-about",
      ].map((source) => ({
        source,
        headers: [{ key: "X-Redirect-Config-Header", value: "1" }],
      })),
      // Used by Vitest: app-router.test.ts
      {
        source: "/api/(.*)",
        headers: [{ key: "X-Custom-Header", value: "vinext-app" }],
      },
      // Used by Vitest: app-router.test.ts
      {
        source: "/about",
        headers: [
          { key: "X-Page-Header", value: "about-page" },
          { key: "X-Action-Header-Collision", value: "target" },
        ],
      },
      // Server-action redirect parity: source headers are forwarded into the
      // internal target GET and retained unless the target replaces them.
      {
        source: "/nextjs-compat/action-redirect-middleware",
        headers: [
          { key: "X-Action-Source-Only", value: "yes" },
          { key: "X-Action-Header-Collision", value: "source" },
        ],
      },
      // Regression for #2788: this discovery Link must coexist with the
      // React preload Link emitted by app/config-link-preload/page.tsx.
      // Both rules match intentionally: Next.js keeps the last non-cookie
      // config value before middleware and framework response headers run.
      {
        source: "/config-link-preload",
        headers: [{ key: "Link", value: '</superseded>; rel="describedby"' }],
      },
      {
        source: "/config-link-preload",
        headers: [
          {
            key: "Link",
            value: '</llms.txt>; rel="describedby"; type="text/plain"',
          },
        ],
      },
      // Used by E2E: config-redirect.spec.ts — has/missing on headers rules
      {
        source: "/about",
        has: [{ type: "header", key: "x-user-tier", value: "pro" }],
        missing: [{ type: "cookie", key: "no-config-header" }],
        headers: [{ key: "X-Conditional-Header", value: "enabled" }],
      },
      // Used by E2E: config-redirect.spec.ts — has query condition
      {
        source: "/about",
        has: [{ type: "query", key: "preview", value: "1" }],
        headers: [{ key: "X-Preview-Header", value: "true" }],
      },
      // Used by E2E: config-redirect.spec.ts — path-to-regexp modifiers and
      // nested regex groups in header sources match like Next.js.
      {
        source: "/dashboard/:path*",
        headers: [{ key: "X-Dashboard-Path-Star", value: "1" }],
      },
      {
        source: "/dashboard/:path+",
        headers: [{ key: "X-Dashboard-Path-Plus", value: "1" }],
      },
      {
        source: "/dashboard/:section?",
        headers: [{ key: "X-Dashboard-Optional", value: "1" }],
      },
      {
        source: "/dashboard/((?!missing).*)",
        headers: [{ key: "X-Dashboard-Lookahead", value: "1" }],
      },
      // Used by E2E: config-redirect.spec.ts — matched params are substituted
      // into header keys and values like Next.js.
      {
        source: "/blog/:slug",
        headers: [
          { key: "X-Blog-Slug", value: "slug=:slug" },
          { key: "X-Blog-:slug", value: "1" },
        ],
      },
      {
        source: "/dashboard/:path*",
        has: [{ type: "query", key: "ref", value: "(?<ref>[a-z]+)" }],
        headers: [{ key: "X-Dashboard-Params", value: ":path* via :ref" }],
      },
      // Used by E2E: config-redirect.spec.ts (catch-all for e2e header test)
      {
        source: "/(.*)",
        headers: [{ key: "X-E2E-Header", value: "vinext-e2e" }],
      },
      // Used by E2E: config-redirect.spec.ts — middleware header override test
      // Middleware sets e2e-headers=middleware; this config rule sets e2e-headers=next.config.js.
      // Middleware always wins (matching Next.js behavior), so middleware's value takes precedence.
      {
        source: "/(.*)",
        headers: [{ key: "e2e-headers", value: "next.config.js" }],
      },
    ];
  },
};

export default nextConfig;
