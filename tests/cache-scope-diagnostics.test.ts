// Cache-scope diagnostics must match Next.js canary's centralized messages:
// they name the route, state the prohibited operation and remediation, and
// end with a `Learn more:` link.
// Ported from Next.js: packages/next/src/server/use-cache/use-cache-messages.ts
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/use-cache-messages.ts
// (vercel/next.js#94300, commit e9180eae2afd6794018e206cca2c14adc7fbe1d1)
// Assertions as in test/e2e/app-dir/dynamic-data/dynamic-data.test.ts.
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { APP_FIXTURE_DIR, startFixtureServer } from "./helpers.js";

const NEXT_REQUEST_IN_USE_CACHE = "https://nextjs.org/docs/messages/next-request-in-use-cache";
const UNSTABLE_CACHE_API_DOCS =
  "https://nextjs.org/docs/app/api-reference/functions/unstable_cache";
const USE_CACHE_PRIVATE_API_DOCS =
  "https://nextjs.org/docs/app/api-reference/directives/use-cache-private";
const USE_CACHE_PRIVATE_COMPOSITION =
  "https://nextjs.org/docs/messages/use-cache-private-composition";

describe("cache-scope diagnostics match Next.js", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  it("request APIs inside cache scopes name the route, the fix and the docs", async () => {
    // Next.js names the route by its pattern, not the requested pathname.
    const route = "/nextjs-compat/api/cache-scope-diagnostics/[kind]";
    const response = await fetch(`${baseUrl}/nextjs-compat/api/cache-scope-diagnostics/all`, {
      headers: { cookie: "session=alice", authorization: "Bearer alice" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      headersInUseCache: `Route "${route}": \`headers()\` can't be read inside \`"use cache"\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
      cookiesInUseCache: `Route "${route}": \`cookies()\` can't be read inside \`"use cache"\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
      connectionInUnstableCache: `Route "${route}": \`connection()\` can't be called inside \`unstable_cache()\` because cached functions may run during prerendering, without an incoming request. Call it outside the cached function.\nLearn more: ${UNSTABLE_CACHE_API_DOCS}`,
      // Next.js: connection() in packages/next/src/server/request/connection.ts
      connectionInPrivateCache: `Route "${route}": \`connection()\` can't be called inside \`"use cache: private"\` because private cached functions may run during prefetching, without a navigation request. Call it outside the cached function.\nLearn more: ${USE_CACHE_PRIVATE_API_DOCS}`,
      // Next.js: trackDynamicDraftMode() in packages/next/src/server/request/draft-mode.ts
      draftModeEnableInUseCache: `Route "${route}": \`draftMode().enable()\` can't be called inside \`"use cache"\`. Draft mode can be read inside a cached function, but enabling or disabling it must happen outside.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
      // Next.js: packages/next/src/server/use-cache/use-cache-wrapper.ts
      privateCacheInUnstableCache: `Route "${route}": \`"use cache: private"\` can't be used inside \`unstable_cache()\` because \`unstable_cache()\` uses a shared cache that can't contain private request data. Call the private cached function outside \`unstable_cache()\`.\nLearn more: ${USE_CACHE_PRIVATE_COMPOSITION}`,
      // Next.js: trackDynamic() in packages/next/src/server/route-modules/app-route/module.ts
      // rejects request reads in a private cache too, with the "use cache" message.
      requestUrlInPrivateCache: `Route "${route}": \`request.url\` can't be read inside \`"use cache"\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
      // trackDynamic() throws without recording the error on the cache scope, so
      // a private cached function that catches the read returns normally.
      requestUrlCaughtInPrivateCache: "fallback",
      // connection() and draftMode() keep the first caught violation
      // (`workStore.invalidDynamicUsageError ??= error`), which fails the fill.
      twoCaughtViolationsInPrivateCache: `Route "${route}": \`connection()\` can't be called inside \`"use cache: private"\` because private cached functions may run during prefetching, without a navigation request. Call it outside the cached function.\nLearn more: ${USE_CACHE_PRIVATE_API_DOCS}`,
    });
  }, 60_000);

  it("route handler request reads inside unstable_cache() name the route, the fix and the docs", async () => {
    const route = "/nextjs-compat/api/unstable-cache-request-read";
    const response = await fetch(`${baseUrl}${route}?q=alice`, {
      headers: { cookie: "session=alice", authorization: "Bearer alice" },
    });
    expect(response.status).toBe(200);
    const reads = (await response.json()) as Record<string, { status: string; message?: string }>;
    // Next.js: trackDynamic() in packages/next/src/server/route-modules/app-route/module.ts
    expect(reads.cookies.message).toBe(
      `Route "${route}": \`request.cookies\` can't be read inside \`unstable_cache()\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${UNSTABLE_CACHE_API_DOCS}`,
    );
  }, 60_000);
});
