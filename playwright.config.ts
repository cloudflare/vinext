import { defineConfig, type Project } from "@playwright/test";

const appRouterBrowserSpecificTests = "**/app-router/**/*.browser.spec.ts";
const sentryFixture = "./tests/e2e/sentry-nextjs-16-static/fixture";
const appRouterServer = {
  command: "npx vp dev --port 4174",
  cwd: "./tests/fixtures/app-basic",
  port: 4174,
  reuseExistingServer: !process.env.CI,
  timeout: 30_000,
};

// Dedicated server for BFCache/cacheComponents coverage. cacheComponents is an
// opt-in semantic mode that retains inactive route trees as hidden Activity DOM.
// Running it on the shared app-basic fixture would change the DOM contract for
// every unrelated app-router test, so it gets its own isolated fixture instead.
const appRouterBfcacheServer = {
  command: "npx vp dev --port 4183",
  cwd: "./tests/fixtures/app-bfcache",
  port: 4183,
  reuseExistingServer: !process.env.CI,
  timeout: 30_000,
};

// Port of next-intl's App Router playground, built for Workers and served
// through Miniflare. Like upstream, each NEXT_PUBLIC_USE_CASE gets its own build
// and runs only its own spec file. Preview binds IPv4 because the domain specs
// map their hostnames to 127.0.0.1.
function cloudflareNextIntlProject(useCase: string, port: number) {
  // Vite previews share a project lock and a single Wrangler deployment file.
  // Serve each build from its own Worker config and keep its local state separate.
  const outputRoot = useCase === "main" ? "dist" : `.vinext/${useCase}`;
  return {
    testDir: "./tests/e2e",
    testMatch: [`**/cloudflare-next-intl/${useCase}.spec.ts`],
    use: { baseURL: `http://localhost:${port}` },
    server: {
      command: [
        "npx vp build",
        `npx wrangler dev --config ${outputRoot}/server/wrangler.json --persist-to .wrangler/state/${useCase} --ip 127.0.0.1 --port ${port} --inspector-port 0`,
      ].join(" && "),
      cwd: "./tests/fixtures/cf-next-intl",
      port,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { NEXT_PUBLIC_USE_CASE: useCase },
    },
  };
}

/**
 * Each project maps to a single webServer. Some browser-specific projects share
 * a server with the base project, and shared servers are de-duped by port.
 * Browser-specific production tests may opt out with server: null when they own
 * their build/server lifecycle inside the test fixture.
 * When PLAYWRIGHT_PROJECT is set
 * (e.g. in CI matrix jobs), only that project and its server are configured,
 * so each CI runner only starts the one server it needs.
 * Specs matched by isolatedTestMatch run one at a time in a separate
 * `<name>-isolated` project after the rest of the project finishes, whether it
 * passed or not.
 */
const projectServers = {
  "pages-router": {
    testDir: "./tests/e2e/pages-router",
    // Fast Refresh specs write syntax errors into fixture pages on the shared
    // dev server. Vite broadcasts those errors and vinext sends full reloads to
    // every open page, so they must not run alongside other specs.
    isolatedTestMatch: ["**/pages-router/hmr.spec.ts"],
    use: { baseURL: "http://localhost:4173" },
    server: {
      command: "npx vp run vinext#build && npx vp dev --port 4173",
      cwd: "./tests/fixtures/pages-basic",
      port: 4173,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    // The i18n specs share this server, as vinext refuses a second dev server in one directory.
    additionalServers: [
      {
        command:
          "node --no-warnings ../../e2e/link-node-modules.mts ../pages-basic/node_modules && npx vp dev --port 4224",
        cwd: "./tests/fixtures/pages-i18n-public-rewrite",
        port: 4224,
        reuseExistingServer: !process.env.CI,
        timeout: 30_000,
      },
    ],
  },
  "app-router": {
    testDir: "./tests/e2e",
    testMatch: ["**/app-router/**/*.spec.ts", "**/og-image.spec.ts"],
    // Each write to a server component broadcasts rsc:update, and every open
    // page refetches its route, so this spec must not run alongside others.
    // The view transition types spec records every view transition its page
    // starts, so a refetch triggered by another spec's write adds an untyped
    // one and fails it.
    isolatedTestMatch: [
      "**/app-router/hmr-suspense-scroll.spec.ts",
      "**/app-router/interception-rebuild.spec.ts",
      "**/app-router/view-transition-types.spec.ts",
    ],
    testIgnore: [
      appRouterBrowserSpecificTests,
      "**/app-router/nextjs-compat/client-cache.spec.ts",
      "**/app-router/nextjs-compat/prefetch-redirect.spec.ts",
      "**/app-router/nextjs-compat/route-handler-draft-cache.spec.ts",
      "**/app-router/nextjs-compat/segment-cache-client-params.spec.ts",
      "**/app-router/nextjs-compat/segment-cache-revalidation.spec.ts",
      "**/app-router/nextjs-compat/streaming-head-insertion.spec.ts",
      "**/app-router/isr.spec.ts",
    ],
    use: { baseURL: "http://localhost:4174" },
    server: appRouterServer,
  },
  "app-router-isr-prod": {
    testDir: "./tests/e2e",
    testMatch: [
      "app-router/action-bound-args.spec.ts",
      "app-router/isr.spec.ts",
      "app-router/metadata-react-cache.spec.ts",
      "app-router-prod/action-error-sanitization.spec.ts",
      "app-router-prod/ancestor-loading-prefetch.spec.ts",
      "app-router-prod/loading-shell-remount.spec.ts",
      "app-router-prod/special-error-navigation.spec.ts",
      "app-router-prod/rsc-compatibility-id.spec.ts",
      "app-router-prod/action-compatibility-skew.spec.ts",
      "app-router-prod/action-click-reload.spec.ts",
      "app-router-prod/static-hydration.spec.ts",
      "app-router-prod/use-cache.spec.ts",
      "app-router-prod/public-file-encoding.spec.ts",
      "app-router-prod/multipart-late-routing.spec.ts",
      "app-router-prod/server-action-late-routing.spec.ts",
      "app-router-prod/image-middleware.spec.ts",
      "app-router-prod/image-get-image-props.spec.ts",
      "app-router-prod/image-default-qualities.spec.ts",
      "app-router-prod/image-config-chunk.spec.ts",
      "app-router/nextjs-compat/image-lcp.spec.ts",
      "app-router-prod/pages-navigation-chunk.spec.ts",
      "app-router-prod/pages-prefetch-as-app-route.spec.ts",
      "app-router-prod/pages-res-revalidate.spec.ts",
      "app-router-prod/client-reference-groups.spec.ts",
      "app-router-prod/route-manifest-chunk.spec.ts",
      "app-router-prod/client-reference-flight-chunks.spec.ts",
      "app-router-prod/cookie-notice-chunk-names.spec.ts",
      "app-router-prod/same-origin-absolute-href-prefetch.spec.ts",
      "app-router-prod/middleware-rewrite-prefetch.spec.ts",
      "app-router-prod/middleware-external-rewrite-host.spec.ts",
      "app-router-prod/hybrid-route-handler-exposure.spec.ts",
      "app-router-prod/settled-prefetch-suspense.spec.ts",
      "app-router-prod/prefetch-queue-viewport.spec.ts",
      "app-router-prod/prefetched-shell-async-metadata.spec.ts",
      "app-router-prod/soft-nav-rsc-cache.spec.ts",
      "app-router-prod/rsc-miss-document.spec.ts",
      "app-router-prod/every-param-cache.spec.ts",
      "app-router-prod/interception-repeated-navigation-cache.spec.ts",
      "app-router-prod/image-local-patterns.spec.ts",
      "app-router-prod/image-source-cache-control.spec.ts",
      "app-router/font-navigation.spec.ts",
      "app-router/preload-rejection.spec.ts",
      "app-router/external-rewrite-host-capture.spec.ts",
      "app-router/external-redirect-host-capture.spec.ts",
      "app-router/tsconfig-exact-path.spec.ts",
      "app-router/optimize-imports-resolution.spec.ts",
      "app-router/nextjs-compat/segment-cache-dynamic-params.spec.ts",
      "app-router/instrumentation-client-inject.spec.ts",
      "app-router/instrumentation-client-transition-events.spec.ts",
    ],
    use: { baseURL: "http://localhost:4198" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4198",
      cwd: "./tests/fixtures/app-basic",
      port: 4198,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "app-router-client-cache": {
    testDir: "./tests/e2e/app-router/nextjs-compat",
    testMatch: [
      "client-cache.spec.ts",
      "prefetch-redirect.spec.ts",
      "route-handler-draft-cache.spec.ts",
      "segment-cache-client-params.spec.ts",
      "segment-cache-revalidation.spec.ts",
      "streaming-head-insertion.spec.ts",
    ],
    use: { baseURL: "http://localhost:4191" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4191",
      cwd: "./tests/fixtures/app-basic",
      port: 4191,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "app-router-chrome-browser-specific": {
    testDir: "./tests/e2e",
    testMatch: [appRouterBrowserSpecificTests],
    use: {
      browserName: "chromium" as const,
      channel: "chrome" as const,
    },
    server: null,
  },
  "app-router-webkit-browser-specific": {
    testDir: "./tests/e2e",
    testMatch: [appRouterBrowserSpecificTests],
    use: { browserName: "webkit" as const },
    server: null,
  },
  "app-router-bfcache": {
    testDir: "./tests/e2e/app-router-bfcache",
    use: { baseURL: "http://localhost:4183" },
    server: appRouterBfcacheServer,
  },
  // The same BFCache specs against a production build, where Links prefetch
  // and the client runs minified React.
  "app-router-bfcache-prod": {
    testDir: "./tests/e2e/app-router-bfcache",
    use: { baseURL: "http://localhost:4238" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4238",
      cwd: "./tests/fixtures/app-bfcache",
      port: 4238,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  // Cache Components shells resumed in production: the shell is sent as
  // stored and only its holes render.
  "app-router-ppr-resume": {
    testDir: "./tests/e2e/app-router-ppr-resume",
    use: { baseURL: "http://127.0.0.1:4205" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && PORT=4205 node ../../../packages/vinext/dist/cli.js start --port 4205 --hostname 127.0.0.1",
      cwd: "./tests/fixtures/app-ppr-resume",
      port: 4205,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  },
  // experimental.useOffline against a production build, where Links prefetch.
  // Its own fixture: with the flag on, a failed RSC fetch waits for the network
  // instead of falling back to a document load, which other specs rely on.
  "app-router-use-offline": {
    testDir: "./tests/e2e/app-router-use-offline",
    use: { baseURL: "http://localhost:4319" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4319",
      cwd: "./tests/fixtures/app-use-offline",
      port: 4319,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "catch-error": {
    testDir: "./tests/e2e/catch-error",
    use: { baseURL: "http://localhost:4185" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4185",
      cwd: "./tests/fixtures/global-not-found-basic",
      port: 4185,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  },
  "cloudflare-pages-router": {
    testDir: "./tests/e2e",
    testMatch: [
      "**/cloudflare-pages-router/**/*.spec.ts",
      "**/pages-router/instrumentation-startup.spec.ts",
    ],
    use: { baseURL: "http://localhost:4177" },
    server: {
      command: "npx vp build && npx wrangler dev --port 4177",
      cwd: "./examples/pages-router-cloudflare",
      port: 4177,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { VINEXT_E2E_REVALIDATION_PROXY: "1" },
    },
  },
  "pages-router-prod": {
    testDir: "./tests/e2e/pages-router-prod",
    server: {
      // Use node to invoke the CLI directly — npx vinext may not be on PATH
      // in fixture subdirectories since vinext is a workspace dependency.
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4175",
      cwd: "./tests/fixtures/pages-basic",
      port: 4175,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { NEXT_DEPLOYMENT_ID: "pages-production-deployment" },
    },
  },
  "pages-scroll-restoration": {
    testDir: "./tests/e2e/pages-scroll-restoration",
    use: { baseURL: "http://localhost:4185" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4185",
      cwd: "./tests/fixtures/pages-scroll-restoration",
      port: 4185,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  },
  "cloudflare-workers": {
    testDir: "./tests/e2e",
    testMatch: [
      "**/cloudflare-workers/**/*.spec.ts",
      "**/cloudflare-response-store.spec.ts",
      "**/app-router/instrumentation.spec.ts",
      "**/og-image.spec.ts",
    ],
    use: { baseURL: process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4176" },
    server: process.env.VINEXT_E2E_BASE_URL
      ? null
      : {
          // Build app-router-cloudflare with Vite, then serve with wrangler dev (miniflare)
          command:
            "npx vp build && npx wrangler dev --config dist/server/wrangler.json --port 4176",
          cwd: "./examples/app-router-cloudflare",
          port: 4176,
          reuseExistingServer: !process.env.CI,
          timeout: 60_000,
          env: { VINEXT_RESPONSE_STORE_E2E: "1" },
        },
  },
  // The Worker posts Sentry envelopes to its own server through the DSN, and
  // @sentry/nextjs stops waiting for them after 2s. On Windows, `localhost` is
  // both ::1 and 127.0.0.1, the server listens on only one of them, and workerd
  // takes 2s to fail on the other. So the Sentry projects listen on 127.0.0.1
  // and use it in the DSN, and in baseURL so browser envelopes stay same-origin.
  "cloudflare-sentry-app": {
    testDir: "./tests/e2e",
    testMatch: ["**/cloudflare-sentry-app/**/*.spec.ts"],
    use: { baseURL: "http://127.0.0.1:4193" },
    server: {
      // Exercise the built Worker through Miniflare without Wrangler's extra
      // development proxy, which can exit when a browser connection resets.
      command: "npx vp build && npx vp preview --host 127.0.0.1 --port 4193",
      cwd: "./tests/fixtures/cf-sentry-app",
      port: 4193,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { NEXT_PUBLIC_VINEXT_TEST_SENTRY_DSN: "http://public@127.0.0.1:4193/1" },
    },
  },
  "cloudflare-next-intl": cloudflareNextIntlProject("main", 4223),
  "cloudflare-next-intl-locale-prefix-never": cloudflareNextIntlProject(
    "locale-prefix-never",
    4231,
  ),
  "cloudflare-next-intl-trailing-slash": cloudflareNextIntlProject("trailing-slash", 4232),
  "cloudflare-next-intl-base-path": cloudflareNextIntlProject("base-path", 4233),
  "cloudflare-next-intl-domains": cloudflareNextIntlProject("domains", 4234),
  "cloudflare-next-intl-domains-locale-prefix": cloudflareNextIntlProject(
    "domains-locale-prefix",
    4235,
  ),
  "cloudflare-next-intl-locale-cookie-false": cloudflareNextIntlProject(
    "locale-cookie-false",
    4236,
  ),
  // Port of next-intl's canonical App Router example (static rendering with
  // `setRequestLocale`), built for Workers and served through Miniflare.
  "cloudflare-next-intl-example": {
    testDir: "./tests/e2e/cloudflare-next-intl-example",
    use: { baseURL: "http://localhost:4237" },
    server: {
      command: "npx vp build && npx vp preview --port 4237",
      cwd: "./tests/fixtures/cf-next-intl-example",
      port: 4237,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  // 127.0.0.1 throughout, see cloudflare-sentry-app.
  "cloudflare-sentry-app-workers-cache": {
    testDir: "./tests/e2e",
    testMatch: ["**/cloudflare-sentry-app/**/*.spec.ts"],
    grep: /cached RSC payload|response start for an App Page cache hit|trace metadata from static HTML/,
    use: { baseURL: "http://127.0.0.1:4210" },
    server: {
      command:
        "npx vp build && npx wrangler dev --config .vinext/workers-cache/server/wrangler.json --ip 127.0.0.1 --port 4210",
      cwd: "./tests/fixtures/cf-sentry-app",
      port: 4210,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: {
        VINEXT_SENTRY_CACHE: "workers",
        NEXT_PUBLIC_VINEXT_TEST_SENTRY_DSN: "http://public@127.0.0.1:4210/1",
      },
    },
  },
  // 127.0.0.1 throughout, see cloudflare-sentry-app.
  "cloudflare-sentry-pages": {
    testDir: "./tests/e2e",
    testMatch: ["**/cloudflare-sentry-pages/**/*.spec.ts"],
    use: { baseURL: "http://127.0.0.1:4194" },
    server: {
      command: "npx vp build && npx wrangler dev --ip 127.0.0.1 --port 4194",
      cwd: "./tests/fixtures/cf-sentry-pages",
      port: 4194,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { NEXT_PUBLIC_VINEXT_TEST_SENTRY_DSN: "http://public@127.0.0.1:4194/1" },
    },
  },
  "sentry-nextjs-16-static": {
    testDir: `${sentryFixture}/tests`,
    use: { baseURL: "http://localhost:3030" },
    server: {
      // The fixture pins TypeScript 5. Run npx at the workspace root so vp pack
      // resolves the TypeScript 7 compiler it needs for declaration files.
      command: [
        `node -e "fs.accessSync('${sentryFixture}/node_modules')"`,
        "npx vp run vinext#build",
        `cd ${sentryFixture}`,
        "node ../../../../packages/vinext/dist/cli.js build",
        "node ../../../../packages/vinext/dist/cli.js start --port 3030 --hostname ::",
      ].join(" && "),
      cwd: ".",
      port: 3030,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        NEXT_PUBLIC_E2E_TEST_DSN: "http://public@localhost:3031/1",
        PORT: "3030",
        TEST_ENV: "production",
      },
    },
    additionalServers: [
      {
        command: "node event-proxy.mjs",
        cwd: sentryFixture,
        port: 3031,
        reuseExistingServer: false,
        timeout: 30_000,
      },
    ],
  },
  "cloudflare-dev": {
    testDir: "./tests/e2e",
    testMatch: [
      "**/cloudflare-dev/**/*.spec.ts",
      "**/cloudflare-response-store.spec.ts",
      "**/app-router/instrumentation.spec.ts",
      "**/og-image.spec.ts",
    ],
    use: { baseURL: "http://localhost:4178" },
    server: {
      // Run vite dev (not wrangler) against the cloudflare example so that
      // configureServer() is exercised with @cloudflare/vite-plugin loaded.
      command: "npx vp dev --port 4178",
      cwd: "./examples/app-router-cloudflare",
      port: 4178,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { VINEXT_RESPONSE_STORE_E2E: "1" },
    },
  },
  "cloudflare-pages-router-dev": {
    testDir: "./tests/e2e",
    testMatch: [
      "**/cloudflare-pages-router-dev/**/*.spec.ts",
      "**/cloudflare-pages-router/middleware-data-guard.spec.ts",
      "**/pages-router/instrumentation-startup.spec.ts",
    ],
    use: { baseURL: "http://localhost:4179" },
    server: {
      // Cover the Worker request stage with raw `_next/data` URLs reaching
      // middleware; the production project keeps the default config.
      command: "npx vp dev --force --port 4179",
      cwd: "./examples/pages-router-cloudflare",
      port: 4179,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { VINEXT_E2E_SKIP_PROXY_URL_NORMALIZE: "1" },
    },
  },
  "static-export": {
    testDir: "./tests/e2e/static-export",
    use: { baseURL: "http://localhost:4180" },
    server: {
      // Build the static export fixture, then serve the output with a
      // lightweight static file server. No vinext runtime is needed —
      // the output is pure pre-rendered HTML files.
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../tests/e2e/static-export/serve-static.mjs dist/client 4180",
      cwd: "./tests/fixtures/static-export",
      port: 4180,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  },
  "cloudflare-static-assets": {
    testDir: "./tests/e2e/cloudflare-static-assets",
    use: { baseURL: process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4214" },
    server: process.env.VINEXT_E2E_BASE_URL
      ? null
      : {
          // Vite's build lifecycle prerenders and packages the Static Assets cache.
          command:
            "npx vp run vinext#build && npx vp run @vinext/cloudflare#build && npx vp run build && npx vite preview --port 4214",
          cwd: "./examples/static-assets-cache",
          port: 4214,
          reuseExistingServer: !process.env.CI,
          timeout: 180_000,
        },
  },
  "cloudflare-static-assets-pages": {
    testDir: "./tests/e2e/cloudflare-static-assets-pages",
    use: { baseURL: process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4218" },
    // Deployed runs set VINEXT_E2E_I18N_BASE_URL for the companion example.
    server: process.env.VINEXT_E2E_BASE_URL
      ? null
      : {
          // Local builds enable the preview/revalidation test controls.
          command:
            "npx vp run vinext#build && npx vp run @vinext/cloudflare#build && npx vp build && npx wrangler dev --config dist/server/wrangler.json --port 4218",
          cwd: "./examples/static-assets-pages",
          port: 4218,
          reuseExistingServer: !process.env.CI,
          timeout: 180_000,
          env: { VINEXT_E2E_CONTROLS: "1" },
        },
    additionalServers: process.env.VINEXT_E2E_BASE_URL
      ? []
      : [
          {
            command:
              "npx vp run vinext#build && npx vp run @vinext/cloudflare#build && npx vp build && npx wrangler dev --config dist/server/wrangler.json --port 4219",
            cwd: "./examples/static-assets-pages-i18n",
            port: 4219,
            reuseExistingServer: !process.env.CI,
            timeout: 180_000,
          },
        ],
  },
  "cloudflare-static-export": {
    testDir: "./tests/e2e/cloudflare-static-export",
    use: { baseURL: "http://localhost:4215" },
    server: {
      command:
        "node --no-warnings ../../link-node-modules.mts ../../../../examples/app-router-cloudflare/node_modules && npx vp -C ../../../.. run vinext#build && npx vp build && npx wrangler dev --config dist/server/wrangler.json --port 4215",
      cwd: "./tests/e2e/cloudflare-static-export/fixture",
      port: 4215,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "static-export-basepath": {
    testDir: "./tests/e2e/static-export-basepath",
    use: { baseURL: "http://localhost:4203/docs" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../tests/e2e/static-export/serve-static.mjs dist/client 4203",
      cwd: "./tests/fixtures/static-export-basepath",
      port: 4203,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  },
  "app-router-nitro": {
    testDir: "./tests/e2e/app-router-nitro",
    testMatch: ["preview.spec.ts"],
    use: { baseURL: "http://localhost:4216" },
    server: {
      // `vite preview` serves Nitro's own build output. vinext must turn off
      // @vitejs/plugin-rsc's preview handler, which would otherwise import an
      // RSC build from dist/server that Nitro never writes.
      command: "npx vp run vinext#build && npx vp build && npx vp preview --port 4216 --strictPort",
      cwd: "./examples/app-router-nitro",
      port: 4216,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "app-router-nitro-dev": {
    testDir: "./tests/e2e/app-router-nitro",
    testMatch: ["dev.spec.ts"],
    use: { baseURL: "http://localhost:4217" },
    server: {
      command: "npx vp dev --port 4217 --strictPort",
      cwd: "./examples/app-router-nitro",
      port: 4217,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  },
  "pages-router-nitro": {
    testDir: "./tests/e2e/pages-router-nitro",
    use: { baseURL: "http://localhost:4225" },
    server: {
      // Runs Nitro's own Node server, as a node-server deployment does.
      command: "npx vp run vinext#build && npx vp build && node .output/server/index.mjs",
      cwd: "./tests/fixtures/pages-router-nitro",
      port: 4225,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { PORT: "4225" },
    },
  },
  "app-router-nitro-server": {
    testDir: "./tests/e2e/app-router-nitro-server",
    use: { baseURL: "http://localhost:4226" },
    server: {
      // Runs Nitro's own Node server, as a node-server deployment does.
      command: "npx vp run vinext#build && npx vp build && node .output/server/index.mjs",
      cwd: "./tests/fixtures/app-router-nitro-server",
      port: 4226,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { PORT: "4226" },
    },
  },
  "app-with-src": {
    testDir: "./tests/e2e/app-with-src",
    use: { baseURL: "http://localhost:4181" },
    server: {
      command: "npx vp dev --port 4181",
      cwd: "./tests/fixtures/app-with-src",
      port: 4181,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  },
  "standalone-output": {
    testDir: "./tests/e2e/standalone-output",
    use: { baseURL: "http://localhost:4182" },
    server: {
      // Build vinext CLI, then build the fixture, then start the standalone
      // server from an isolated temp directory. Moving it outside the repo
      // prevents Node from resolving missing externals from workspace
      // node_modules and verifies the standalone package is self-contained.
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../e2e/standalone-output/start.mts",
      cwd: "./tests/fixtures/standalone-output",
      port: 4182,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { PORT: "4182" },
    },
  },
  "root-layout-redirect": {
    testDir: "./tests/e2e/root-layout-redirect",
    use: { baseURL: "http://localhost:4184" },
    server: {
      // Build vinext CLI, then build the fixture, then start the production
      // server. This exercises prodOnCaughtError (the fixed code path) rather
      // than devOnCaughtError, which already filtered navigation-signal errors
      // before this PR.
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4184",
      cwd: "./tests/fixtures/root-layout-redirect",
      port: 4184,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  },
  "app-ssr-external": {
    testDir: "./tests/e2e/app-ssr-external",
    use: { baseURL: "http://localhost:4241" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4241",
      cwd: "./tests/fixtures/app-ssr-external",
      port: 4241,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  },
  "use-params-app-pages": {
    testDir: "./tests/e2e/use-params-app-pages",
    use: { baseURL: "http://localhost:4186" },
    server: {
      command:
        "cd ../../.. && npx vp run vinext#build && cd tests/fixtures/use-params-app-pages && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4186 --outDir out",
      cwd: "./tests/fixtures/use-params-app-pages",
      port: 4186,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  },
  "ppr-impact-demo": {
    testDir: "./tests/e2e/ppr-impact-demo",
    use: { baseURL: "http://localhost:4187" },
    server: {
      command:
        "npx vp run vinext#build && npx vp build && node embed-cacheability-manifest.mjs && npx wrangler dev --config dist/server/wrangler.json --port 4187",
      cwd: "./tests/fixtures/ppr-impact-demo",
      port: 4187,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "cacheability-components": {
    testDir: "./tests/e2e/cacheability-components",
    use: { baseURL: "http://localhost:4209" },
    server: {
      command:
        "node --no-warnings ../../link-node-modules.mts ../../../fixtures/ppr-impact-demo/node_modules && npx vp -C ../../../.. run vinext#build && node ../../../../packages/vinext/dist/cli.js build && npx wrangler dev --config dist/server/wrangler.json --port 4209",
      cwd: "./tests/e2e/cacheability-components/fixture",
      port: 4209,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "app-front-redirect-issue": {
    testDir: "./tests/e2e/app-front-redirect-issue",
    use: { baseURL: "http://localhost:4188" },
    server: {
      command:
        "node --no-warnings ../../link-node-modules.mts ../../../fixtures/app-basic/node_modules && npx vp -C ../../../.. run vinext#build && node ../../../../packages/vinext/dist/cli.js build && node ../../../../packages/vinext/dist/cli.js start --port 4188",
      cwd: "./tests/e2e/app-front-redirect-issue/fixture",
      port: 4188,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { NEXT_DEPLOYMENT_ID: "vinext-front-redirect-e2e" },
    },
  },
  "pages-router-basepath-dev": {
    testDir: "./tests/e2e/pages-router-basepath-dev",
    use: { baseURL: "http://localhost:4189" },
    server: {
      command:
        "node --no-warnings ../../e2e/link-node-modules.mts ../pages-basic/node_modules && npx vp dev --port 4189",
      cwd: "./tests/fixtures/pages-basepath-dev",
      port: 4189,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  },
  "pages-router-basepath": {
    // basePath + trailingSlash. Runs in PROD mode (build + start) because
    // vinext's dev server has a Vite html-proxy / basePath incompatibility
    // in inline hydration imports — unrelated to the navigation pipeline
    // under test. Prod skips html-proxy entirely (it uses pre-built
    // `__VINEXT_PAGE_LOADERS__`), so we exercise the same Pages Router
    // navigation code paths users hit in production.
    testDir: "./tests/e2e/pages-router-basepath",
    use: { baseURL: "http://localhost:4190" },
    server: {
      command:
        "node --no-warnings ../../e2e/link-node-modules.mts ../pages-basic/node_modules && npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4190",
      cwd: "./tests/fixtures/pages-basepath-trailing-slash",
      port: 4190,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "app-router-prefetch-searchparams": {
    testDir: "./tests/e2e/app-router-prefetch-searchparams",
    use: { baseURL: "http://localhost:4191" },
    server: {
      command:
        "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4191",
      cwd: "./tests/fixtures/app-basic",
      port: 4191,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "app-router-encoded-basepath-i18n": {
    testDir: "./tests/e2e/app-router-encoded-basepath-i18n",
    use: { baseURL: "http://localhost:4196" },
    server: process.env.VINEXT_BASEPATH_E2E_BASE_URL
      ? undefined
      : {
          command:
            "npx vp run vinext#build && node ../../../packages/vinext/dist/cli.js build && node ../../../packages/vinext/dist/cli.js start --port 4196",
          cwd: "./tests/fixtures/app-basic",
          port: 4196,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          env: { VINEXT_ENCODED_PATH_BASEPATH_I18N: "1" },
        },
  },
  "pages-router-complex": {
    // Compatibility target exercising the convoluted patterns of large,
    // long-lived Pages Router apps (examples/pages-router-complex). The specs
    // document behaviour verified against real Next.js (`pnpm dev:next` in
    // the example). Known vinext gaps are marked test.fixme so the passing
    // compatibility surface remains enforced in CI. Run it with:
    //   PLAYWRIGHT_PROJECT=pages-router-complex pnpm run test:e2e
    testDir: "./tests/e2e/pages-router-complex",
    use: { baseURL: "http://localhost:4199" },
    server: {
      command: "npx vp dev --port 4199",
      cwd: "./examples/pages-router-complex",
      port: 4199,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: {
        ATLAS_PURGE_BEARER: "e2e-purge-token",
        // Parity gap: vinext invokes generateBuildId at dev startup; Next.js
        // only calls it at build time.
        RELEASE_TAG: "e2e",
      },
    },
  },
  "cloudflare-encoded-paths": {
    testDir: "./tests/e2e",
    testMatch: ["cloudflare-encoded-paths/**/*.spec.ts", "cf-app-basic/**/*.spec.ts"],
    use: { baseURL: "http://localhost:4197" },
    server: {
      command: "npx vp build && npx wrangler dev --config dist/server/wrangler.json --port 4197",
      cwd: "./tests/fixtures/cf-app-basic",
      port: 4197,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { CF_APP_BASIC_RUN_WORKER_FIRST: "1" },
    },
  },
  "cloudflare-dev-run-worker-first": {
    testDir: "./tests/e2e",
    testMatch: ["cloudflare-dev-run-worker-first/**/*.spec.ts", "cf-app-basic/**/*.spec.ts"],
    use: { baseURL: "http://localhost:4204" },
    server: {
      // Dev with the runWorkerFirst pattern that `vinext init` generates
      command: "npx vp dev --port 4204",
      cwd: "./tests/fixtures/cf-app-basic",
      port: 4204,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { CF_APP_BASIC_RUN_WORKER_FIRST: "1" },
    },
  },
  "web-worker-vinext": {
    testDir: "./tests/e2e/web-worker",
    use: { baseURL: "http://localhost:4200" },
    server: {
      command:
        "node --no-warnings ../../../link-node-modules.mts ../../../../fixtures/app-basic/node_modules && npx vp -C ../../../../.. run vinext#build && node ../../../../../packages/vinext/dist/cli.js build && node ../../../../../packages/vinext/dist/cli.js start --port 4200",
      cwd: "./tests/e2e/web-worker/fixtures/vinext",
      port: 4200,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "web-worker-cloudflare": {
    testDir: "./tests/e2e/web-worker",
    use: { baseURL: "http://localhost:4201" },
    server: {
      command:
        "node --no-warnings ../../../link-node-modules.mts ../../../../fixtures/cf-app-basic/node_modules && npx vp -C ../../../../.. run vinext#build && npx vp build && npx wrangler dev --config dist/server/wrangler.json --port 4201",
      cwd: "./tests/e2e/web-worker/fixtures/cloudflare",
      port: 4201,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  },
  "module-federation": {
    testDir: "./tests/e2e/module-federation",
    use: { baseURL: "http://localhost:4220" },
    server: {
      command: "npx vp run vinext#build && npx vp build && npx vp preview --port 4220 --strictPort",
      cwd: "./tests/fixtures/module-federation-host",
      port: 4220,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    // Playwright starts web servers in order, so vinext is built before the
    // remote imports vinext/client.
    additionalServers: [
      {
        command: "npx vp build && npx vp preview --port 4221 --strictPort",
        cwd: "./tests/fixtures/module-federation-remote",
        port: 4221,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
      },
    ],
  },
  "module-federation-cloudflare": {
    testDir: "./tests/e2e/module-federation",
    use: { baseURL: "http://localhost:4222" },
    server: {
      command:
        "npx vp run vinext#build && npx vp build --config vite.cloudflare.config.ts && npx wrangler dev --config out/server/wrangler.json --port 4222",
      cwd: "./tests/fixtures/module-federation-host",
      port: 4222,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    additionalServers: [
      {
        command: "npx vp build && npx vp preview --port 4221 --strictPort",
        cwd: "./tests/fixtures/module-federation-remote",
        port: 4221,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
      },
    ],
  },
  "nextjs-worker-cloudflare": {
    testDir: "./tests/e2e/nextjs-worker",
    use: { baseURL: "http://localhost:4202" },
    server: {
      command:
        "node --no-warnings ../../link-node-modules.mts ../../../fixtures/cf-app-basic/node_modules && npx vp -C ../../../.. run vinext#build && npx vp build && npx wrangler dev --config dist/server/wrangler.json --port 4202",
      cwd: "./tests/e2e/nextjs-worker/fixture",
      port: 4202,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { NEXT_DEPLOYMENT_ID: "test-deployment-id" },
    },
  },
};

type ProjectName = keyof typeof projectServers;

const selected = process.env.PLAYWRIGHT_PROJECT;

if (selected && !(selected in projectServers)) {
  throw new Error(
    `Unknown PLAYWRIGHT_PROJECT: "${selected}". ` +
      `Valid: ${Object.keys(projectServers).join(", ")}`,
  );
}

const activeProjects: ProjectName[] = selected
  ? [selected as ProjectName]
  : (Object.keys(projectServers) as ProjectName[]);

if (activeProjects.includes("sentry-nextjs-16-static")) {
  process.env.TEST_ENV = "production";
}

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  retries: 1,
  // GitHub reporter adds inline failure annotations in PR diffs.
  reporter: process.env.CI ? [["list"], ["github"]] : [["list"]],
  use: {
    headless: true,
    // Most projects use Chromium by default. Browser-specific projects override this.
    browserName: "chromium",
  },
  projects: activeProjects.flatMap((name): Project[] => {
    const p = projectServers[name];
    const isolatedTestMatch = "isolatedTestMatch" in p ? p.isolatedTestMatch : [];
    const testIgnore = [...("testIgnore" in p ? p.testIgnore : []), ...isolatedTestMatch];
    const project = {
      name,
      testDir: p.testDir,
      ...("testMatch" in p ? { testMatch: p.testMatch } : {}),
      ...(testIgnore.length > 0 ? { testIgnore } : {}),
      ...("grep" in p ? { grep: p.grep } : {}),
      ...("use" in p ? { use: p.use } : {}),
    };
    if (isolatedTestMatch.length === 0) return [project];
    // A teardown project runs once its setup project and all of that project's
    // dependents finish, even when they fail, unlike a dependent project.
    const isolatedName = `${name}-isolated`;
    return [
      { ...project, teardown: isolatedName },
      {
        name: isolatedName,
        testDir: p.testDir,
        testMatch: isolatedTestMatch,
        // An isolated spec may write files that the others would see.
        workers: 1,
        ...("use" in p ? { use: p.use } : {}),
      },
    ];
  }),
  webServer: [
    ...new Map(
      activeProjects
        .flatMap((name) => {
          const project = projectServers[name];
          return [
            project.server,
            ...("additionalServers" in project ? project.additionalServers : []),
          ];
        })
        .filter(
          (server): server is NonNullable<(typeof projectServers)[ProjectName]["server"]> =>
            server != null,
        )
        .map((server) => [server.port, server]),
    ).values(),
  ],
});
