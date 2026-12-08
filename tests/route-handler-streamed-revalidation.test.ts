/**
 * #4162: a revalidation a streamed Route Handler body makes after its first
 * chunk still invalidates the data cache, so a later request regenerates.
 *
 * vinext starts the data-cache invalidation when `revalidateTag()` is called
 * (`scheduleTagInvalidation` in shims/cache.ts), not at a flush before the
 * response, so nothing queued after the first chunk is dropped. Next.js reached
 * the same guarantee by flushing new invalidations when the response closes
 * (vercel/next.js#100448).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { setHeadersAccessPhase } from "../packages/vinext/src/shims/headers.js";
import { executeAppRouteHandler } from "../packages/vinext/src/server/app-route-handler-execution.js";
import {
  MemoryCacheHandler,
  setDataCacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { cacheTag, revalidateTag } from "../packages/vinext/src/shims/cache.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

afterEach(() => setDataCacheHandler(new MemoryCacheHandler()));

describe("revalidation from a streamed route handler body (#4162)", () => {
  it("invalidates data a later request reads, when called after the first chunk", async () => {
    setDataCacheHandler(new MemoryCacheHandler());
    let executions = 0;
    const cached = registerCachedFunction(async () => {
      cacheTag("from-stream");
      return `value:${++executions}`;
    }, "test:streamed-route-handler-revalidation");

    await expect(runWithRequestContext(createRequestContext(), () => cached())).resolves.toBe(
      "value:1",
    );

    let didUseDynamic = false;
    const encoder = new TextEncoder();
    const response = await runWithRequestContext(createRequestContext(), () =>
      executeAppRouteHandler({
        buildPageCacheTags(pathname, extraTags) {
          return [pathname, ...extraTags];
        },
        cleanPathname: "/api/stream",
        clearRequestContext() {},
        consumeDynamicUsage() {
          const used = didUseDynamic;
          didUseDynamic = false;
          return used;
        },
        executionContext: null,
        getAndClearPendingCookies() {
          return [];
        },
        getCollectedFetchTags() {
          return [];
        },
        getDraftModeCookieHeader() {
          return null;
        },
        // A dynamic handler streams its body instead of completing it first.
        handler: { dynamic: "force-dynamic" },
        handlerFn() {
          let sentFirstChunk = false;
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (!sentFirstChunk) {
                  sentFirstChunk = true;
                  controller.enqueue(encoder.encode("first;"));
                  return;
                }
                await new Promise((resolve) => setTimeout(resolve, 0));
                revalidateTag("from-stream");
                controller.enqueue(encoder.encode("last"));
                controller.close();
              },
            }),
          );
        },
        isAutoHead: false,
        isProduction: true,
        isrRouteKey(pathname) {
          return "route:" + pathname;
        },
        async isrSet() {},
        markDynamicUsage() {
          didUseDynamic = true;
        },
        method: "GET",
        middlewareContext: { headers: null, status: null },
        params: {},
        reportRequestError() {},
        request: new Request("https://example.com/api/stream"),
        revalidateSeconds: null,
        routePattern: "/api/stream",
        setHeadersAccessPhase,
      }),
    );

    await expect(response.text()).resolves.toBe("first;last");
    // Let the invalidation the body started settle.
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(runWithRequestContext(createRequestContext(), () => cached())).resolves.toBe(
      "value:2",
    );
  });
});
