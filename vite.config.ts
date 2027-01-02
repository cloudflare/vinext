import path from "node:path";
import { defineConfig } from "vite-plus";
import { randomUUID } from "node:crypto";
import { createOgHarfbuzzPlugin } from "./packages/vinext/src/plugins/og-harfbuzz.js";

const SHIMS_SRC = path.resolve(import.meta.dirname, "packages/vinext/src/shims");
const VINEXT_SRC = path.resolve(import.meta.dirname, "packages/vinext/src");
const CLOUDFLARE_SRC = path.resolve(import.meta.dirname, "packages/cloudflare/src");
const MSW_SETUP = path.resolve(import.meta.dirname, "tests/_msw/setup.ts");
const FLIGHT_CODEC_SETUP = path.resolve(import.meta.dirname, "tests/_setup/flight-codec.ts");

// Resolve own-workspace sources directly in tests so the vinext <->
// @vinext/cloudflare dependency edge points at source (single module instance,
// no prior build required). Shared by both test projects below.
const WORKSPACE_SRC_ALIAS = {
  "vinext/shims": SHIMS_SRC,
  "vinext/internal": VINEXT_SRC,
  "@vinext/cloudflare/internal": CLOUDFLARE_SRC,
  "@vinext/cloudflare/cache": path.resolve(import.meta.dirname, "packages/cloudflare/src/cache"),
  "@vinext/cloudflare/images": path.resolve(import.meta.dirname, "packages/cloudflare/src/images"),
};

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  fmt: {
    printWidth: 100,
    tabWidth: 2,
    useTabs: false,
    semi: true,
    singleQuote: false,
    trailingComma: "all",
    ignorePatterns: [
      // Kept byte-for-byte comparable with Sentry's upstream Next.js fixture.
      "tests/e2e/sentry-nextjs-16-static/fixture/**",
      "tests/fixtures/ecosystem/**",
      // Ported from next-intl's playground; kept in upstream style for diffing.
      "tests/fixtures/cf-next-intl/**",
      "tests/e2e/cloudflare-next-intl/**",
      "tests/fixtures/cf-next-intl-example/**",
      "tests/e2e/cloudflare-next-intl-example/**",
      "examples/**",
      "packages/types/next/upstream/**",
      // Flow syntax, which only the fixture's Babel config can parse.
      "tests/fixtures/app-babel-flow-private/app/_components/page.js",
      "tests/fixtures/app-babel-flow-worker/app/flow-worker.js",
      "tests/fixtures/pages-babel-flow/lib/mycomponent.js",
      "tests/fixtures/pages-babel-flow/pages/api/flow.js",
      "tests/fixtures/pages-babel-flow/linked/flow-linked-lib/index.js",
      "tests/fixtures/pages-babel-flow-route/pages/index.js",
      "tests/fixtures/pages-babel-flow-linked-route/real-pages/index.js",
      "tests/fixtures/pages-babel-flow-linked-file/real/index.js",
      "tests/fixtures/pages-babel-flow-linked-file/real/retargeted.js",
      "tests/fixtures/pages-babel-flow-linked-middleware/real/middleware.js",
      "tests/fixtures/pages-babel-flow-linked-middleware/real/retargeted.js",
      // Keep escaped identifiers that formatting would rewrite.
      "tests/fixtures/app-cache-components-segment-config/app/escaped-identifier/**",
      "tests/fixtures/app-prefetch-segment-config-invalid/app/escaped-identifier/**",
    ],
  },
  lint: {
    ignorePatterns: [
      "fixtures/ecosystem/**",
      // Kept byte-for-byte comparable with Sentry's upstream Next.js fixture.
      "tests/e2e/sentry-nextjs-16-static/fixture/**",
      "tests/fixtures/**",
      "tests/fixtures/ecosystem/**",
      "examples/**",
      "packages/types/next/upstream/**",
    ],
    options: {
      typeAware: true,
      typeCheck: true,
      denyWarnings: true,
    },
    plugins: ["typescript", "unicorn", "import", "react"],
    jsPlugins: [
      "./oxlint-plugins/prefer-import-alias.ts",
      "./oxlint-plugins/prefer-shared-utils.ts",
      "./oxlint-plugins/vinext.ts",
    ],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "typescript/consistent-type-definitions": ["error", "type"],
      "@typescript-eslint/no-unsafe-function-type": "error",
      "@typescript-eslint/no-unused-vars": "error",
      "@typescript-eslint/no-redeclare": "error",
      "@typescript-eslint/no-implied-eval": "error",

      "unicorn/prefer-node-protocol": "error",

      "import/first": "error",
      "import/no-duplicates": "error",

      "no-new-func": "error",
      "no-implied-eval": "error",
      "arrow-body-style": ["error", "as-needed"],

      "react/exhaustive-deps": "error",
      "react/no-array-index-key": "error",
      "react/rules-of-hooks": "error",
      "react/self-closing-comp": "error",
      "vinext-utils/prefer-shared-utils": "error",
      "vinext/no-shell-true": "error",
    },
    overrides: [
      {
        // Repository rails for package source (tests and scripts are exempt).
        files: ["packages/*/src/**/*.{ts,tsx}"],
        rules: {
          "vinext/no-json-parse-assertion": "error",
          "vinext/no-silent-catch": "error",
        },
      },
      {
        // Server runtime modules. The browser-only modules in server/ are
        // exempt below; tests/oxlint-vinext-rules.test.ts checks that every
        // module only the app-browser-* modules import is on that list.
        files: ["packages/vinext/src/server/**/*.{ts,tsx}"],
        rules: {
          "vinext/no-client-hooks-in-server-runtime": "error",
        },
      },
      {
        files: [
          "packages/vinext/src/server/app-browser-*.{ts,tsx}",
          "packages/vinext/src/server/app-hydration-cache-publication.ts",
          "packages/vinext/src/server/app-inline-css-client.ts",
          "packages/vinext/src/server/app-optimistic-routing.ts",
          "packages/vinext/src/server/app-retained-elements.ts",
          "packages/vinext/src/server/app-visited-response-cache.ts",
        ],
        rules: {
          "vinext/no-client-hooks-in-server-runtime": "off",
        },
      },
      {
        files: ["**.spec.ts", "**.test.ts"],
        rules: {
          // Tests use `void` to mark Playwright fixtures and type assertions as used.
          "typescript/no-meaningless-void-operator": "off",
          "@typescript-eslint/no-explicit-any": "off",
          "@typescript-eslint/no-unsafe-function-type": "off",
          "typescript/no-misused-promises": "error",
          "typescript/switch-exhaustiveness-check": "error",
          "import/no-self-import": "error",
          "unicorn/throw-new-error": "error",
          "unicorn/error-message": "error",
        },
      },
      {
        files: ["packages/vinext/src/**/*.{ts,tsx}"],
        rules: {
          "typescript/no-misused-promises": "error",
          "typescript/switch-exhaustiveness-check": "error",
          "typescript/restrict-template-expressions": "error",
          "import/no-self-import": "error",
          "unicorn/throw-new-error": "error",
          "unicorn/error-message": "error",
          // Source path handling goes through pathslash so every join/resolve/
          // relative emits canonical forward-slash output on Windows. Files
          // that genuinely work in native-separator space (build/standalone.ts)
          // disable this inline with a reason.
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "node:path",
                  message: 'Import path from "pathslash" instead (canonical forward-slash output).',
                },
                {
                  name: "path",
                  message: 'Import path from "pathslash" instead (canonical forward-slash output).',
                },
              ],
            },
          ],
        },
      },
      {
        // Forces relative imports of own-package files inside vinext to use
        // the tsconfig path alias (e.g. ../shims/X.js → vinext/shims/X).
        // Originally added for #1001 — bare specifiers keep
        // @vitejs/plugin-rsc's `packageSources` map populated, which avoids
        // the broken absolute-fs-path proxy fallback.
        files: ["packages/vinext/**"],
        rules: {
          "vinext-local/prefer-import-alias": "error",
        },
      },
    ],
  },
  test: {
    // GitHub Actions reporter adds inline failure annotations in PR diffs.
    // Agent reporter suppresses passing test noise when running inside AI agents.
    reporters: process.env.CI ? ["default", "github-actions"] : ["default", "agent"],

    // Shared env for all projects.
    env: {
      // Mirrors the Vite `define` in index.ts that inlines a build-time UUID.
      // Setting it here means tests exercise the same code path as production.
      __VINEXT_DRAFT_SECRET: randomUUID(),
    },

    // Coverage activated only via --coverage flag (or CLI/config override).
    // Istanbul provider is required because vinext source loads through Vite's
    // module runner (helpers.ts:15 imports from packages/vinext/src directly,
    // and integration tests start in-process Vite servers via createServer()).
    // V8 coverage misses code under that runner.
    coverage: {
      provider: "istanbul",
      include: ["packages/vinext/src/**/*.{ts,tsx}"],
      exclude: ["**/*.d.ts", "**/*.test.ts", "**/*.spec.ts"],
      reporter: ["text", "html", "json-summary", "lcov"],
      reportsDirectory: "coverage",
      clean: true,
      skipFull: true,
      // Always emit the report, even if some test files failed. A failing
      // integration test (e.g. timing-sensitive teardown) shouldn't suppress
      // coverage data we already collected.
      reportOnFailure: true,
    },

    projects: [
      {
        plugins: [createOgHarfbuzzPlugin()],
        resolve: {
          alias: WORKSPACE_SRC_ALIAS,
        },
        test: {
          name: "unit",
          server: { deps: { inline: ["@vercel/og"] } },
          setupFiles: [MSW_SETUP, FLIGHT_CODEC_SETUP],
          // `scripts/**` covers the release-tooling unit tests
          // (scripts/create-changeset.test.ts, scripts/version.test.ts), which
          // are pure-logic and have no fixture/server dependencies.
          include: ["tests/**/*.test.ts", "scripts/**/*.test.ts"],
          exclude: [
            "tests/**/node_modules/**",
            "tests/e2e/**",
            // Integration tests spin up Vite dev servers against shared fixture
            // dirs and use per-worker optimizer caches in their own project.
            // When adding a test that calls startFixtureServer() or createServer(),
            // move it here.
            "tests/als-registry-reload.test.ts",
            "tests/app-after-request-apis.test.ts",
            "tests/app-cache-components-segment-config.test.ts",
            "tests/app-cancelled-document-cookies.test.ts",
            "tests/app-cjs-next-default-import.test.ts",
            "tests/app-dynamic-params-overlap.test.ts",
            "tests/client-reference-dedup-internals.test.ts",
            "tests/app-cjs-package-scope.test.ts",
            "tests/app-global-error-dynamic-root-layout.test.ts",
            "tests/app-layout-not-found-route-group.test.ts",
            "tests/app-multiple-root-layouts-not-found.test.ts",
            "tests/app-prefetch-no-default-export.test.ts",
            "tests/app-prefetch-segment-config.test.ts",
            "tests/app-public-file-rewrite.test.ts",
            "tests/app-proxy-headers-live-view.test.ts",
            "tests/app-route-client-preloads-production.test.ts",
            "tests/app-route-handler-react-dom-server.test.ts",
            "tests/app-router-client-preloading.test.ts",
            "tests/app-router-deployment-id.test.ts",
            "tests/app-router-dev-server.test.ts",
            "tests/app-router-dev-externals.test.ts",
            "tests/app-router-external-rewrite.test.ts",
            "tests/app-router-font-google-prod.test.ts",
            "tests/app-router-font-route-isolation.test.ts",
            "tests/app-router-isr-codegen.test.ts",
            "tests/app-router-malformed-url.test.ts",
            "tests/app-router-metadata-routes.test.ts",
            "tests/app-router-middleware-next-request.test.ts",
            "tests/app-router-next-config-codegen.test.ts",
            "tests/app-router-next-config-dev.test.ts",
            "tests/app-router-origin-check.test.ts",
            "tests/app-router-proxy-conventions.test.ts",
            "tests/app-router-production-build.test.ts",
            "tests/app-router-production-server.test.ts",
            "tests/app-router-route-file-collision.test.ts",
            "tests/app-router-rsc-plugin.test.ts",
            "tests/app-router-rsc-renderer.test.ts",
            "tests/app-router-static-export.test.ts",
            "tests/app-router-worker-entry.test.ts",
            "tests/app-rsc-server-chunk-stability.test.ts",
            "tests/app-search-params-gate-production.test.ts",
            "tests/app-ssr-collection-production.test.ts",
            "tests/app-ssr-collection-worker.test.ts",
            "tests/app-undefined-default-export.test.ts",
            "tests/app-unmatched-slot-metadata.test.ts",
            "tests/app-use-cache-private-route-handler.test.ts",
            "tests/api-handler.test.ts",
            "tests/cache-scope-diagnostics.test.ts",
            "tests/cjs-esmodule-default-import.test.ts",
            "tests/cjs-globals-runtime.test.ts",
            "tests/cjs.test.ts",
            "tests/cf-static-export-not-found-worker.test.ts",
            "tests/client-global-define.test.ts",
            "tests/cloudflare-cjs-use-client-package.test.ts",
            "tests/cloudflare-pages-asset-names.test.ts",
            "tests/connection-probe-worker.test.ts",
            "tests/dep-scan-bundled-deps.test.ts",
            "tests/dev-cache-control.test.ts",
            "tests/dev-native-module.test.ts",
            "tests/dev-route-discovery.test.ts",
            "tests/dotenv-dev-restart.test.ts",
            "tests/dynamic-requests-build.test.ts",
            "tests/ecosystem.test.ts",
            "tests/encoded-unreserved-pathname.test.ts",
            "tests/entry-templates.test.ts",
            "tests/esm-externals.test.ts",
            "tests/features.test.ts",
            "tests/favicon-short-circuit.test.ts",
            "tests/fetch-cache-mode-worker.test.ts",
            "tests/forwarded-middleware-context.test.ts",
            "tests/hybrid-fallback-false-next-route.test.ts",
            "tests/hybrid-i18n-api-handoff.test.ts",
            "tests/interception-proxy-locale-integration.test.ts",
            "tests/interception-source-authz-integration.test.ts",
            "tests/skip-trailing-slash-redirect.test.ts",
            "tests/image-optimization-parity.test.ts",
            "tests/image-route-source-worker.test.ts",
            "tests/instrumentation-dev.test.ts",
            "tests/invalid-static-asset-404.test.ts",
            "tests/metadata-empty-social-images.test.ts",
            "tests/metadata-hidden-image-error.test.ts",
            "tests/metadata-page-extensions.test.ts",
            "tests/metadata-parent-file-image.test.ts",
            "tests/jsconfig-base-url.test.ts",
            "tests/babel-config.test.ts",
            "tests/middleware-matcher-auth.test.ts",
            "tests/middleware-status-redirect.test.ts",
            "tests/next-image-alias.test.ts",
            "tests/commonjs-prologue.test.ts",
            "tests/next-shim-default-imports.test.ts",
            "tests/next-intl-cloudflare.test.ts",
            "tests/instrumentation-next-runtime.test.ts",
            "tests/node-modules-css.test.ts",
            "tests/node-request-cancellation.test.ts",
            "tests/og-inline-resolve.test.ts",
            "tests/optimize-deps-jsx-in-js.test.ts",
            "tests/optimize-imports-integration.test.ts",
            "tests/pages-basepath-repeated-segment.test.ts",
            "tests/pages-cjs-dependency.test.ts",
            "tests/pages-document-style-sheet.test.ts",
            "tests/pages-get-static-paths-not-function.test.ts",
            "tests/pages-i18n-prod.test.ts",
            "tests/pages-isr-query-context.test.ts",
            "tests/pages-missing-get-static-props.test.ts",
            "tests/pages-prerender-middleware-redirect.test.ts",
            "tests/pages-prerender-node-serve.test.ts",
            "tests/pages-router-concurrency.test.ts",
            "tests/pages-router-font-route-isolation.test.ts",
            "tests/pages-router-nitro.test.ts",
            "tests/pages-router-worker-entry.test.ts",
            "tests/pages-route-url-query.test.ts",
            "tests/pages-router.test.ts",
            "tests/pages-server-only-use-server.test.ts",
            "tests/pages-styled-jsx.test.ts",
            "tests/process-browser-define.test.ts",
            "tests/postcss-resolve.test.ts",
            "tests/prerender-404-dynamic-root.test.ts",
            "tests/prerender-cdn-adapter.test.ts",
            "tests/prerender-native-module.test.ts",
            "tests/prerender.test.ts",
            "tests/relay-compiler.test.ts",
            "tests/request-retention-worker.test.ts",
            "tests/resolve-alias-false.test.ts",
            "tests/sass-tsconfig-paths.test.ts",
            "tests/split-react-install.test.ts",
            "tests/standalone-workspace-versions.test.ts",
            "tests/static-export.test.ts",
            "tests/tsconfig-path-alias-resolution.test.ts",
            "tests/use-cache-configured-timeout.test.ts",
            "tests/use-cache-hanging.test.ts",
            "tests/use-cache-pure-annotation.test.ts",
            "tests/use-cache-private-dev.test.ts",
            "tests/vite-hmr-websocket.test.ts",
            "tests/websocket-upgrade-worker.test.ts",
            "tests/nextjs-compat/**/*.test.ts",
            // Flaky under parallelism due to 1 MiB buffer allocation pressure.
            "tests/kv-cache-handler.test.ts",
          ],
        },
      },
      {
        plugins: [createOgHarfbuzzPlugin()],
        resolve: {
          alias: WORKSPACE_SRC_ALIAS,
        },
        test: {
          name: "integration",
          server: { deps: { inline: ["@vercel/og"] } },
          env: {
            VINEXT_PARALLEL_INTEGRATION: "true",
          },
          // MSW is intentionally NOT installed in the integration project.
          // Integration tests spin up in-process HTTP servers and fixture
          // dev servers and exercise them via `fetch("http://127.0.0.1:<port>/...")`.
          // The @mswjs/interceptors layer interferes with that loopback
          // traffic in subtle ways even when handlers `passthrough()`
          // (e.g. 5xx response bodies stall, fixture-startup readiness
          // probes time out). MSW's value here is mocking external HTTP
          // for unit tests of fetch wrappers — integration tests already
          // talk to real local servers, not to the network, so the
          // unhandled-request guard buys little. If a future integration
          // test needs to mock an external fetch, wire MSW per-file with
          // `setupServer` rather than reverting this exclusion.
          include: [
            "tests/als-registry-reload.test.ts",
            "tests/app-after-request-apis.test.ts",
            "tests/app-cache-components-segment-config.test.ts",
            "tests/app-cancelled-document-cookies.test.ts",
            "tests/app-cjs-next-default-import.test.ts",
            "tests/app-dynamic-params-overlap.test.ts",
            "tests/client-reference-dedup-internals.test.ts",
            "tests/app-cjs-package-scope.test.ts",
            "tests/app-global-error-dynamic-root-layout.test.ts",
            "tests/app-layout-not-found-route-group.test.ts",
            "tests/app-multiple-root-layouts-not-found.test.ts",
            "tests/app-prefetch-no-default-export.test.ts",
            "tests/app-prefetch-segment-config.test.ts",
            "tests/app-public-file-rewrite.test.ts",
            "tests/app-proxy-headers-live-view.test.ts",
            "tests/app-route-client-preloads-production.test.ts",
            "tests/app-route-handler-react-dom-server.test.ts",
            "tests/app-router-client-preloading.test.ts",
            "tests/app-router-deployment-id.test.ts",
            "tests/app-router-dev-server.test.ts",
            "tests/app-router-dev-externals.test.ts",
            "tests/app-router-external-rewrite.test.ts",
            "tests/app-router-font-google-prod.test.ts",
            "tests/app-router-font-route-isolation.test.ts",
            "tests/app-router-isr-codegen.test.ts",
            "tests/app-router-malformed-url.test.ts",
            "tests/app-router-metadata-routes.test.ts",
            "tests/app-router-middleware-next-request.test.ts",
            "tests/app-router-next-config-codegen.test.ts",
            "tests/app-router-next-config-dev.test.ts",
            "tests/app-router-origin-check.test.ts",
            "tests/app-router-proxy-conventions.test.ts",
            "tests/app-router-production-build.test.ts",
            "tests/app-router-production-server.test.ts",
            "tests/app-router-route-file-collision.test.ts",
            "tests/app-router-rsc-plugin.test.ts",
            "tests/app-router-rsc-renderer.test.ts",
            "tests/app-router-static-export.test.ts",
            "tests/app-router-worker-entry.test.ts",
            "tests/app-rsc-server-chunk-stability.test.ts",
            "tests/app-search-params-gate-production.test.ts",
            "tests/app-ssr-collection-production.test.ts",
            "tests/app-ssr-collection-worker.test.ts",
            "tests/app-undefined-default-export.test.ts",
            "tests/app-unmatched-slot-metadata.test.ts",
            "tests/app-use-cache-private-route-handler.test.ts",
            "tests/api-handler.test.ts",
            "tests/cache-scope-diagnostics.test.ts",
            "tests/cjs-esmodule-default-import.test.ts",
            "tests/cjs-globals-runtime.test.ts",
            "tests/cjs.test.ts",
            "tests/cf-static-export-not-found-worker.test.ts",
            "tests/client-global-define.test.ts",
            "tests/cloudflare-cjs-use-client-package.test.ts",
            "tests/cloudflare-pages-asset-names.test.ts",
            "tests/connection-probe-worker.test.ts",
            "tests/dep-scan-bundled-deps.test.ts",
            "tests/dev-cache-control.test.ts",
            "tests/dev-native-module.test.ts",
            "tests/dev-route-discovery.test.ts",
            "tests/dotenv-dev-restart.test.ts",
            "tests/dynamic-requests-build.test.ts",
            "tests/ecosystem.test.ts",
            "tests/encoded-unreserved-pathname.test.ts",
            "tests/entry-templates.test.ts",
            "tests/esm-externals.test.ts",
            "tests/favicon-short-circuit.test.ts",
            "tests/features.test.ts",
            "tests/fetch-cache-mode-worker.test.ts",
            "tests/forwarded-middleware-context.test.ts",
            "tests/hybrid-fallback-false-next-route.test.ts",
            "tests/hybrid-i18n-api-handoff.test.ts",
            "tests/interception-proxy-locale-integration.test.ts",
            "tests/interception-source-authz-integration.test.ts",
            "tests/skip-trailing-slash-redirect.test.ts",
            "tests/image-optimization-parity.test.ts",
            "tests/image-route-source-worker.test.ts",
            "tests/instrumentation-dev.test.ts",
            "tests/invalid-static-asset-404.test.ts",
            "tests/metadata-empty-social-images.test.ts",
            "tests/metadata-page-extensions.test.ts",
            "tests/jsconfig-base-url.test.ts",
            "tests/babel-config.test.ts",
            "tests/kv-cache-handler.test.ts",
            "tests/metadata-hidden-image-error.test.ts",
            "tests/metadata-parent-file-image.test.ts",
            "tests/middleware-matcher-auth.test.ts",
            "tests/middleware-status-redirect.test.ts",
            "tests/next-image-alias.test.ts",
            "tests/commonjs-prologue.test.ts",
            "tests/next-shim-default-imports.test.ts",
            "tests/next-intl-cloudflare.test.ts",
            "tests/instrumentation-next-runtime.test.ts",
            "tests/node-modules-css.test.ts",
            "tests/node-request-cancellation.test.ts",
            "tests/og-inline-resolve.test.ts",
            "tests/optimize-deps-jsx-in-js.test.ts",
            "tests/optimize-imports-integration.test.ts",
            "tests/pages-basepath-repeated-segment.test.ts",
            "tests/pages-cjs-dependency.test.ts",
            "tests/pages-document-style-sheet.test.ts",
            "tests/pages-get-static-paths-not-function.test.ts",
            "tests/pages-i18n-prod.test.ts",
            "tests/pages-isr-query-context.test.ts",
            "tests/pages-missing-get-static-props.test.ts",
            "tests/pages-prerender-middleware-redirect.test.ts",
            "tests/pages-prerender-node-serve.test.ts",
            "tests/pages-router-concurrency.test.ts",
            "tests/pages-router-font-route-isolation.test.ts",
            "tests/pages-router-nitro.test.ts",
            "tests/pages-router-worker-entry.test.ts",
            "tests/pages-route-url-query.test.ts",
            "tests/pages-router.test.ts",
            "tests/pages-server-only-use-server.test.ts",
            "tests/pages-styled-jsx.test.ts",
            "tests/process-browser-define.test.ts",
            "tests/postcss-resolve.test.ts",
            "tests/prerender-404-dynamic-root.test.ts",
            "tests/prerender-cdn-adapter.test.ts",
            "tests/prerender-native-module.test.ts",
            "tests/prerender.test.ts",
            "tests/relay-compiler.test.ts",
            "tests/request-retention-worker.test.ts",
            "tests/resolve-alias-false.test.ts",
            "tests/sass-tsconfig-paths.test.ts",
            "tests/split-react-install.test.ts",
            "tests/standalone-workspace-versions.test.ts",
            "tests/static-export.test.ts",
            "tests/tsconfig-path-alias-resolution.test.ts",
            "tests/use-cache-configured-timeout.test.ts",
            "tests/use-cache-hanging.test.ts",
            "tests/use-cache-pure-annotation.test.ts",
            "tests/use-cache-private-dev.test.ts",
            "tests/vite-hmr-websocket.test.ts",
            "tests/websocket-upgrade-worker.test.ts",
            "tests/nextjs-compat/**/*.test.ts",
          ],
          testTimeout: 30000,
          fileParallelism: true,
          maxWorkers: 3,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
