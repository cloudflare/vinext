import {
  createWorkersResponseStore,
  type ResponseStoreInvalidateOptions,
  type ResponseStorePurgeOptions,
  type ResponseStoreRefreshOptions,
  type SerializableValue,
  type WorkersResponseStoreEnv,
  type WorkersResponseStore,
  type WorkersResponseStoreOptions,
} from "@cloudflare/workers-response-store";

type FixtureRevalidatorOptions = {
  body?: string;
  bodyPrefix?: string;
  cacheControl?: string;
  cacheTags?: string[];
  delayMs?: number;
  fail?: boolean;
  /** Date the response from when regeneration started. */
  generatedAt?: boolean;
  failOnce?: boolean;
  /** Stream the body, then fail before it ends. */
  failMidBody?: boolean;
};

const DEFAULT_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=60";
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

// Fixture-only state used by E2E assertions.
let regenerationCount = 0;
let activeRegenerationCount = 0;
let maxConcurrentRegenerations = 0;
const activeRegenerationRequests = new Set<string>();
const failedOnce = new Set<string>();

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

// Live E2E retries responses without this header: the edge failed those
// requests before this Worker ran.
function markFixtureResponse(response: Response): Response {
  const marked = new Response(response.body, response);
  marked.headers.set("X-Response-Store-Fixture", "1");
  return marked;
}

function cacheRequest(request: Request, prefix: string): Request {
  const source = new URL(request.url);
  const pathname = source.pathname.slice(prefix.length) || "/";
  const host = request.headers.get("X-Cache-Host") ?? "cache-key.invalid";

  return new Request(`https://${host}${pathname}${source.search}`, { method: "GET" });
}

async function handlePut(request: Request, store: WorkersResponseStore): Promise<Response> {
  const target = cacheRequest(request, "/admin/put");
  const status = Number.parseInt(request.headers.get("X-Response-Status") ?? "200", 10);
  const bodyDelayMs = Number.parseInt(request.headers.get("X-Body-Delay-Ms") ?? "0", 10);

  const headers = new Headers({
    "Cache-Control": request.headers.get("X-Response-Cache-Control") ?? DEFAULT_CACHE_CONTROL,
    "Content-Type": request.headers.get("Content-Type") ?? "application/octet-stream",
  });

  const cacheTags = request.headers.get("X-Response-Cache-Tag");
  const age = request.headers.get("X-Response-Age");
  const cloudflareCacheControl = request.headers.get("X-Response-Cloudflare-CDN-Cache-Control");
  const cdnCacheControl = request.headers.get("X-Response-CDN-Cache-Control");
  const largeHeaderBytes = Number.parseInt(
    request.headers.get("X-Response-Large-Header-Bytes") ?? "0",
    10,
  );

  if (cacheTags) headers.set("Cache-Tag", cacheTags);
  for (const name of ["Content-Digest", "Content-Range", "ETag", "Last-Modified"]) {
    const value = request.headers.get(`X-Response-${name}`);
    if (value) headers.set(name, value);
  }
  if (age) headers.set("Age", age);
  const generatedAt = request.headers.get("X-Generated-At");
  if (generatedAt) headers.set("X-Workers-Response-Store-Generated-At", generatedAt);
  if (cloudflareCacheControl) {
    headers.set("Cloudflare-CDN-Cache-Control", cloudflareCacheControl);
  }
  if (cdnCacheControl) headers.set("CDN-Cache-Control", cdnCacheControl);
  if (largeHeaderBytes > 0) headers.set("X-Large-Response-Header", "x".repeat(largeHeaderBytes));

  let body = request.body;
  if (request.headers.get("X-Body-Failure") === "1") {
    body = new ReadableStream({
      start(controller) {
        controller.error(new Error("Fixture body failure"));
      },
    });
  }
  if (body && bodyDelayMs > 0) {
    const reader = body.getReader();
    let delayed = false;

    body = new ReadableStream({
      async pull(controller) {
        if (!delayed) {
          delayed = true;
          await new Promise((resolve) => setTimeout(resolve, bodyDelayMs));
        }

        const chunk = await reader.read();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
  }
  let teeSibling: ReadableStream | undefined;
  if (body && request.headers.get("X-Tee-Body") === "1") {
    [body, teeSibling] = body.tee();
  }

  const response = new Response(NULL_BODY_STATUSES.has(status) ? null : body, {
    status,
    headers,
  });

  const encodedArgs = request.headers.get("X-Revalidator-Args");
  const args = encodedArgs ? (JSON.parse(encodedArgs) as Record<string, SerializableValue>) : {};
  const revalidator =
    request.headers.get("X-No-Revalidator") === "1"
      ? undefined
      : {
          id: request.headers.get("X-Revalidator-Id") ?? "fixture-render",
          args: [args],
        };

  const result = await store.put(target, response, {
    coalesce: request.headers.get("X-Coalesce") === "1",
    revalidator,
    purgeExisting: request.headers.get("X-Purge-Existing") === "1",
    ...(request.headers.has("X-Replaces-Revision")
      ? { replacesRevision: Number(request.headers.get("X-Replaces-Revision")) }
      : {}),
    ...(request.headers.has("X-Replaces-Tag-Expiration")
      ? {
          replacesTagExpiration: JSON.parse(request.headers.get("X-Replaces-Tag-Expiration")!) as {
            tags: string[];
            expiration: number;
          },
        }
      : {}),
    ...(request.headers.get("X-Expiry-Behavior") === "miss"
      ? { expiryBehavior: "miss" as const }
      : {}),
  });
  await new Response(teeSibling).arrayBuffer();

  return json(result);
}

const responseStoreOptions = {
  async regenerate(input, { env, ctx }): Promise<Response> {
    if (typeof Reflect.get(ctx.exports, "ResponseStoreBinding") !== "function") {
      throw new Error("ResponseStoreBinding is missing from the revalidation context");
    }

    regenerationCount += 1;
    activeRegenerationCount += 1;
    maxConcurrentRegenerations = Math.max(maxConcurrentRegenerations, activeRegenerationCount);
    const requestUrl = new URL(input.request.url);
    const cacheKey = requestUrl.pathname + requestUrl.search;
    activeRegenerationRequests.add(cacheKey);

    const startedAt = Date.now();
    try {
      const options = (input.args[0] ?? {}) as FixtureRevalidatorOptions;
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      if (options.fail) {
        throw new Error("Fixture regeneration failure");
      }

      if (options.failOnce && !failedOnce.has(cacheKey)) {
        failedOnce.add(cacheKey);
        throw new Error("Fixture one-time regeneration failure");
      }

      const body =
        options.body ??
        `${options.bodyPrefix ?? "regenerated"}:${regenerationCount}:${crypto.randomUUID()}`;
      const headers = new Headers({
        "Cache-Control": options.cacheControl ?? DEFAULT_CACHE_CONTROL,
        "Content-Type": "text/plain; charset=utf-8",
        "X-Revalidation-Id": input.id,
        "X-Revalidation-Reason": input.reason,
        "X-Revalidation-Request": cacheKey,
        "X-Revalidation-Observed-Visitor":
          input.request.headers.get("X-Visitor-Secret") ?? "absent",
        "X-Revalidation-Version": env.CF_VERSION_METADATA?.id ?? "missing",
      });

      if (options.cacheTags?.length) {
        headers.set("Cache-Tag", options.cacheTags.join(","));
      }
      if (options.generatedAt) {
        headers.set("X-Workers-Response-Store-Generated-At", String(startedAt));
      }

      if (options.failMidBody) {
        const encoded = new TextEncoder().encode(body);
        return new Response(
          new ReadableStream({
            async pull(controller) {
              controller.enqueue(encoded);
              await new Promise((resolve) => setTimeout(resolve, 10));
              controller.error(new Error("Fixture mid-body regeneration failure"));
            },
          }),
          { headers },
        );
      }

      return new Response(body, { headers });
    } finally {
      activeRegenerationCount -= 1;
      activeRegenerationRequests.delete(cacheKey);
    }
  },
} satisfies WorkersResponseStoreOptions<WorkersResponseStoreEnv>;

const responseStore = createWorkersResponseStore(responseStoreOptions);
const shardedResponseStore = createWorkersResponseStore({ ...responseStoreOptions, shards: 4 });
const batchedResponseStore = createWorkersResponseStore({
  ...responseStoreOptions,
  purgeBatchWindow: 3,
});

function storeForRequest(request: Request): WorkersResponseStore {
  if (request.headers.get("X-Response-Store-Purge-Batch-Window") === "1") {
    return batchedResponseStore;
  }
  return request.headers.get("X-Response-Store-Shards") === "4"
    ? shardedResponseStore
    : responseStore;
}

export const { CacheMetadata, ResponseStoreRevalidator, ResponseStoreBinding } =
  responseStore.entrypoints;

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const store = storeForRequest(request);

  try {
    if (request.method === "GET" && url.pathname === "/") {
      return json({
        name: "workers-response-store",
        status: "ready",
        backing: ["Workers Cache", "R2", "SQLite Durable Object"],
        api: ["fetch", "put", "refresh", "invalidate", "purge"],
        deployment: "single-worker",
        revalidator: "ResponseStoreRevalidator.regenerate",
      });
    }

    if (request.method === "GET" && url.pathname.startsWith("/cache")) {
      return await store.fetch(cacheRequest(request, "/cache"));
    }

    if (request.method === "PUT" && url.pathname.startsWith("/admin/put")) {
      return await handlePut(request, store);
    }

    if (request.method === "POST" && url.pathname === "/admin/refresh") {
      const options = (await request.json()) as ResponseStoreRefreshOptions;
      return json(await store.refresh(options));
    }

    if (request.method === "POST" && url.pathname === "/admin/invalidate") {
      const options = (await request.json()) as ResponseStoreInvalidateOptions;
      return json(await store.invalidate(options));
    }

    if (request.method === "POST" && url.pathname === "/admin/purge") {
      const options = (await request.json()) as ResponseStorePurgeOptions;
      return json(await store.purge(options));
    }

    if (request.method === "POST" && url.pathname === "/admin/tag-expiration") {
      const { tags } = (await request.json()) as { tags: string[] };
      return json({ expiration: await store.getTagExpiration(tags) });
    }

    if (request.method === "GET" && url.pathname === "/admin/stats") {
      return json({ activeRegenerationCount, maxConcurrentRegenerations, regenerationCount });
    }

    if (request.method === "GET" && url.pathname === "/admin/active-regenerations") {
      return json([...activeRegenerationRequests]);
    }

    return new Response("Not found", { status: 404 });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    return markFixtureResponse(await route(request));
  },
} satisfies ExportedHandler<WorkersResponseStoreEnv>;
