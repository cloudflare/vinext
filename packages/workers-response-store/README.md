# Workers Response Store

`@cloudflare/workers-response-store` is a framework-agnostic, programmatic response store for Cloudflare Workers. It combines Workers Cache for edge delivery, R2 for response bodies, and a SQLite Durable Object for strongly consistent metadata, revisions, and tag invalidation.

Use it to add persistent response caching, stale-while-revalidate (SWR), on-demand refresh, invalidation, and purge APIs to a Worker or framework adapter. It supports either a dedicated cache Worker accessed through a service binding or a self-contained Worker deployment.

## Install

```sh
npm install @cloudflare/workers-response-store
```

The examples below use a current compatibility date, `nodejs_compat`, generated Wrangler types, and Workers observability. Create the configured R2 bucket before deploying, then run `wrangler types` after adding the bindings.

## Service-binding setup

Service-binding mode separates cache infrastructure from application code. It is useful for a standalone application as well as for multiple Workers: the cache Worker can be deployed and observed independently, storage bindings stay out of the application Worker, and the same cache service can be reused later without changing the integration API.

The cache Worker owns Workers Cache, R2, and a SQLite Durable Object. Each application Worker keeps its own regeneration callback and passes that version-pinned capability over RPC.

### Cache Worker

Point `main` at the installed service entrypoint:

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "response-store",
  "main": "./node_modules/@cloudflare/workers-response-store/dist/service.js",
  "compatibility_date": "2026-09-16",
  "compatibility_flags": ["nodejs_compat"],
  "workers_dev": false,
  "cache": { "enabled": false },
  "exports": {
    "default": { "type": "worker", "cache": { "enabled": false } },
    "ResponseStoreBinding": { "type": "worker", "cache": { "enabled": true } },
    "CacheMetadata": { "type": "durable-object", "storage": "sqlite" },
  },
  "r2_buckets": [{ "binding": "CACHE_BODIES", "bucket_name": "my-response-bodies" }],
  "durable_objects": {
    "bindings": [{ "name": "CACHE_METADATA", "class_name": "CacheMetadata" }],
  },
  "observability": { "enabled": true },
}
```

Workers Cache stays off for the Worker as a whole and for `default`; only `ResponseStoreBinding` opts in. Entrypoints that are not listed inherit the Worker-wide setting, so enabling it would let Cloudflare serve responses from other entrypoints from cache before the Worker runs.

`CacheMetadata` is a declarative SQLite Durable Object export. Do not also add it to Wrangler `migrations`.

### Application Worker

Bind the application to the uncached `ResponseStoreService` entrypoint and include version metadata:

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "my-app",
  "main": "src/worker.ts",
  "compatibility_date": "2026-09-16",
  "compatibility_flags": ["nodejs_compat"],
  "services": [
    {
      "binding": "RESPONSE_STORE",
      "service": "response-store",
      "entrypoint": "ResponseStoreService",
    },
  ],
  "version_metadata": { "binding": "CF_VERSION_METADATA" },
  "observability": { "enabled": true },
}
```

Create the client and export its generated entrypoints:

```ts
import { createWorkersResponseStoreClient } from "@cloudflare/workers-response-store";

const responseStore = createWorkersResponseStoreClient<Env>({
  regenerate(input, { env, ctx }) {
    return render(input.request, env, ctx, input);
  },
});

export const { ResponseStoreRevalidator, ResponseStoreClient } = responseStore.entrypoints;
```

The client exposes the same read, write, refresh, invalidate, and purge methods as self-contained mode. There is no reverse service binding or circular deployment: deploy the cache Worker, then deploy the application Worker.

## Single-Worker setup

Single-Worker mode keeps the application, cache entrypoint, R2 bucket, and metadata Durable Object in one deployment. Choose it when one deployment and one Wrangler configuration are more useful than independently managed cache infrastructure.

### 1. Create and export the store

```ts
import { createWorkersResponseStore } from "@cloudflare/workers-response-store";

const responseStore = createWorkersResponseStore<Env>({
  regenerate(input, { env, ctx }) {
    return render(input.request, env, ctx, {
      id: input.id,
      args: input.args,
      reason: input.reason,
    });
  },
});

export const { CacheMetadata, ResponseStoreRevalidator, ResponseStoreBinding } =
  responseStore.entrypoints;
```

The named exports must match the Wrangler configuration. `regenerate` is called for SWR, expired entries, missing R2 bodies, and explicit refreshes. Give each stored response a serializable revalidator descriptor so the callback can reconstruct it later.

### 2. Read through and fill the store

```ts
function isResponseStoreMiss(response: Response): boolean {
  return response.status === 404 && response.headers.get("X-Workers-Response-Store") === "MISS";
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "GET") {
      return render(request, env, ctx);
    }

    // Cache identity is the key's pathname + query string. Use a canonical GET
    // request with only information that is safe to share between visitors.
    // This minimal sample keeps the full query, so every query variant gets its
    // own entry. Leave out query parameters the response doesn't depend on, so
    // requests that differ only in them share one entry.
    const cacheRequest = new Request(request.url);
    const cached = await responseStore.fetch(cacheRequest);
    if (!isResponseStoreMiss(cached)) {
      return cached;
    }

    const response = await render(request, env, ctx);
    await responseStore.put(cacheRequest, response.clone(), {
      revalidator: { id: "page", args: [] },
    });
    return response;
  },
} satisfies ExportedHandler<Env>;
```

This is the minimum integration loop. A framework can add its own cacheability rules, vary dimensions, streaming policy, error handling, and mapping from routes to revalidator IDs and arguments.

### 3. Configure Wrangler

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "my-app",
  "main": "src/worker.ts",
  "compatibility_date": "2026-09-16",
  "compatibility_flags": ["nodejs_compat"],
  "cache": { "enabled": false },
  "exports": {
    "default": { "type": "worker", "cache": { "enabled": false } },
    "ResponseStoreBinding": { "type": "worker", "cache": { "enabled": true } },
    "CacheMetadata": { "type": "durable-object", "storage": "sqlite" },
  },
  "r2_buckets": [{ "binding": "CACHE_BODIES", "bucket_name": "my-response-bodies" }],
  "durable_objects": {
    "bindings": [{ "name": "CACHE_METADATA", "class_name": "CacheMetadata" }],
  },
  "version_metadata": { "binding": "CF_VERSION_METADATA" },
  "observability": { "enabled": true },
}
```

Workers Cache stays off for the Worker as a whole and for `default`; only `ResponseStoreBinding` opts in. Entrypoints that are not listed inherit the Worker-wide setting, so enabling it would let Cloudflare serve responses from other entrypoints from cache before the Worker runs.

`CacheMetadata` is a declarative SQLite Durable Object export. Do not also add it to Wrangler `migrations`. Create the configured R2 bucket before deploying, then run `wrangler types` to generate `Env` from the completed configuration.

## API

The object returned by `createWorkersResponseStore()` and `createWorkersResponseStoreClient()` implements the same API:

| Method                                           | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch(request)`                                 | Reads a canonical `GET` cache key. Returns a stored response or a `404` Response Store miss. Unconditional stale reads return immediately and regenerate in the background; Workers Cache conditional revalidations that claim regeneration and hard-expired reads wait for it, unless the entry was stored with `expiryBehavior: "miss"`. A conditional revalidation that loses the claim returns the committed entry while it is inside its stale window, or a `304` when its validators match a 2xx entry; otherwise it fails and Workers Cache keeps its copy. A stale entry without a revalidator is returned as stored. |
| `put(request, response, options?)`               | Stores a response under a canonical `GET` cache key. `options.revalidator` supplies `{ id, args }` for future regeneration. Set `purgeExisting: true` when replacing an entry that may already be in Workers Cache; the purge is skipped for a first write, for a replaced entry once it is stale, or for a purged entry once its edge purge completed (unless a `purge()` or `invalidate()` edge update for it is still queued). Set `expiryBehavior: "miss"` to get a miss instead of a regeneration once the entry expires.                                                                                                |
| `refresh({ tags, pathPrefixes })`                | Regenerates matching entries, then invalidates their prior edge responses: Workers Cache marks them stale and refetches the committed revisions in the background. At least one selector is required.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `invalidate({ tags, pathPrefixes, expire })`     | Marks matching entries stale without regenerating them. Reads keep serving them through their stale-while-revalidate window, capped at `expire` seconds after the call when set, and regenerate them like any stale entry. Like Next.js, an `expire` deadline also caps entries with those tags published before it. Workers Cache refetches the edge responses of entries with a revalidator in the background and purges the others. At least one selector is required.                                                                                                                                                     |
| `purge({ tags, pathPrefixes, purgeEverything })` | Removes matching metadata, records tag invalidations, deletes response bodies, and purges corresponding edge responses. At least one selector or `purgeEverything: true` is required.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `getTagExpiration(tags)`                         | Returns the latest invalidation timestamp for a set of framework-managed soft tags. Most integrations do not need this low-level method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Mutation methods return:

```ts
type ResponseStoreMutationResult = {
  backingStoreUpdated: boolean;
  edgePurgeAccepted: boolean;
};
```

`edgePurgeAccepted` reports whether Workers Cache accepted the edge update: a purge for `put()` and `purge()`, or an invalidation for `refresh()` and `invalidate()` (which purges entries without a revalidator). Local Miniflare does not implement `ctx.cache.invalidate()` yet, so `refresh()` and `invalidate()` purge there instead. With [`purgeBatchWindow`](#batched-edge-purges), it reports that the update was queued for the window's batch, except for `refresh()` and `purgeEverything`, which still send theirs.

### Cache keys

- Keys must be `GET` requests.
- Identity is the key URL's pathname plus query string; scheme and host are ignored. The key doesn't have to be the visitor's URL.
- Every key stores its response and read metadata together in one version-scoped R2 object by default, so fresh hits and misses do not query the metadata Durable Object. No special key format is required.
- Build the key from trusted route and vary data. Do not include arbitrary visitor headers or other unbounded input unless it intentionally creates a distinct shared response.
- Leave out query parameters the response doesn't depend on, so requests that differ only in them share one entry.

### Freshness and tags

Freshness is derived from `Cloudflare-CDN-Cache-Control`, then `CDN-Cache-Control`, then `Cache-Control`. The store preserves an incoming `Age` value and advances it while the response is stored.

Stored responses preserve application-provided validators and include a revision-specific `ETag` when none is provided. A generated `Last-Modified` would conflate revisions written within the same second. Workers Cache sends validators back as `If-None-Match` or `If-Modified-Since` when revalidating. If the backing response is stale and has a revalidator, that invocation claims regeneration and returns the committed response directly to Workers Cache, avoiding a second layer of SWR. If another invocation already holds the claim, or a newer claim replaced this one while it rendered, the invocation returns the committed response instead, while one is readable inside its stale window: the replacement once it is published, else the stale response, which Workers Cache keeps serving and revalidates on its next request without the invocation throwing. Past that window, e.g. after `invalidate({ expire: 0 })`, the revalidation fails and Workers Cache keeps its copy. Fresh backing responses are reused without regeneration. Conditional headers identify revalidation, including foreground expiry; they do not identify background execution specifically.

Set `Cache-Tag` on the response passed to `put()` to associate comma-separated purge tags. `refresh()`, `invalidate()`, and `purge()` also accept pathname prefixes. Tags are matched case-insensitively for invalidation.

The `regenerate` callback receives the stored `id` and `args`, a canonical cache-key request, and one of these reasons:

| Reason    | Trigger                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------- |
| `swr`     | A stale entry inside its SWR window is regenerated, either for an unconditional read or a Workers Cache revalidation. |
| `expired` | The response passed its SWR window and the read must wait.                                                            |
| `missing` | The R2 object exists but its committed response content is unavailable.                                               |
| `manual`  | `refresh()` selected the entry.                                                                                       |

### Response headers

`fetch()` responses include these Response Store protocol headers:

| Header                                        | Value                                   | Meaning                                                                                                                                                                                                   |
| --------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `X-Workers-Response-Store`                    | `MISS`, `BLOB-FRESH`, or `BLOB-STALE`   | Whether metadata was absent or the R2 response was fresh or stale when the binding read it. A miss is a `404` with `Cache-Control: no-store`.                                                             |
| `X-Workers-Response-Store-Revision`           | Non-negative integer                    | The active stored revision returned to the caller. On a miss read from R2, the revision it missed: `0` for a key never written, or that of its tombstone or expired entry; otherwise absent on a miss.    |
| `X-Workers-Response-Store-Binding-Invocation` | UUID                                    | Identifies the binding invocation that loaded the response from R2. Workers Cache reuses the value from its cached fill, making it useful for diagnosing whether the binding ran. It is absent on a miss. |
| `X-Workers-Response-Store-Age-Basis`          | `<created-at-ms>:<initial-age-seconds>` | The response creation timestamp and its original `Age`. Calculate the current age as `initialAgeSeconds + max(0, floor((Date.now() - createdAtMs) / 1000))`.                                              |

These headers describe the Response Store binding result, not the current Workers Cache edge state; use `CF-Cache-Status` for the latter. An adapter may consume and remove protocol headers before returning an application response.

## Performance

Workers Cache hits bypass the Response Store binding Worker, R2, and every metadata Durable Object. The backing store and sharding path run only when Workers Cache invokes the binding for a miss or update.

### Metadata sharding

Metadata sharding is opt-in:

```ts
const responseStore = createWorkersResponseStore<Env>({
  shards: 16,
  regenerate,
});
```

`shards` must be an integer greater than one. Without it, all version-scoped metadata uses the original single Durable Object.

Each cache key and all its revisions, claims, and pending objects route to one deterministic shard. Refresh, invalidation, and purge fan out across every shard, while tag invalidation timestamps are replicated so publication fencing and soft-tag checks remain correct. Soft-tag reads select a stable replica to distribute load.

Changing the shard count selects a new metadata and R2 layout. Treat it as a cache-cold deployment change, not an in-place scaling control.

### Metadata location

Both deployment modes accept a Durable Object location hint:

```ts
const responseStore = createWorkersResponseStore<Env>({
  locationHint: "weur",
  regenerate,
});
```

Use the same `locationHint` option with `createWorkersResponseStoreClient()` in service-binding mode. The hint is best-effort and only affects the first creation of each metadata Durable Object. Existing objects never move when this option changes, so roll out a changed hint as a cache-cold deployment and choose it alongside the R2 bucket's location.

### Batched edge purges

Workers Cache purges and invalidations always use the Free-tier [purge rate limits](https://developers.cloudflare.com/workers/cache/purge/#rate-limits): 5 requests a minute, with a burst of 25 and up to 100 tags per request, shared by every Worker in the account. An application that invalidates often can exhaust them. A refused `put()` purge leaves the replaced response at the edge until its edge `max-age` ends; `invalidate()` and `purge()` retry a refused update about once a minute.

To spend fewer requests, collect edge updates for a window of seconds:

```ts
const responseStore = createWorkersResponseStore<Env>({
  purgeBatchWindow: 60,
  regenerate,
});
```

`purgeBatchWindow` must be a positive integer, and works in both deployment modes. With it, `put()`, `invalidate()`, and `purge()` update R2 and the metadata as before, but queue their edge purges and invalidations in the metadata Durable Object instead of sending them. When the window opened by the first of them ends, or an earlier metadata alarm runs, it sends everything queued in as few requests as it can: purges and invalidations are separate requests of up to 100 tags each. A refused request is retried about once a minute, so it is eventually sent; requests that went through aren't sent again. Edge responses can therefore stay fresh for up to the window (plus any retries) after the call that changed them; the Response Store itself serves the change at once to any read that reaches it. Each metadata shard sends its own batch. `refresh()` and `purge({ purgeEverything: true })` still send their edge update at once.

## Storage and operational behavior

```text
application Worker
  └─ ResponseStoreBinding (Workers Cache enabled)
       ├─ cache hit ───────────────► stored Response
       └─ cache miss
            ├─ response + read metadata ─► R2
            ├─ write coordination/revisions ─► SQLite Durable Object
            └─ regeneration ───────► application callback
```

- Responses use `runtime-cache/<version-id>/r2-v2/[shards-<count>/]<digest>/active`. The layout segment isolates this R2-backed implementation from older cache-Worker versions during service-binding rollbacks and rolling deployments.
- SQLite revisions and conditional publication prevent slow writes from replacing newer writes or resurrecting purged entries. User RPC, R2, and cache-purge I/O run outside SQLite transactions.
- R2 takes about one write per second to an object, so concurrent writers of a key back off with jitter between conditional writes and retry R2's retryable errors (`10001`, `10043`, `10054`, `10058`), up to five attempts each, before a write fails.
- Purging replaces the active R2 object with a higher-revision tombstone. A later put can replace that tombstone, but an older delayed write cannot recreate purged content. Once the tombstone's edge purge completed, that put needs no edge purge of its own: the edge holds no copy of the key. A read that fetched the purged response before the purge and stored it at the edge after it can leave that copy there until it goes stale, as with any purge racing a cache fill.
- R2 tombstones are durably queued in SQLite and drained in bounded batches. A failed R2 operation leaves its tombstone queued so a later purge can retry it instead of losing the anti-resurrection fence.
- Invalidation rewrites each matching R2 object as a stale copy under a higher revision through the same queue, so a write reserved before the invalidation cannot publish over it. If R2 does not hold the entry's committed revision yet, the key is tombstoned instead.
- An unconditional read of stale R2 content returns immediately while `ctx.waitUntil()` runs one claimed regeneration. A conditional Workers Cache revalidation that claims regeneration instead waits for it and returns the committed replacement in that same invocation. One that loses the claim returns without waiting while a committed entry is readable inside its stale window: the replacement once it is published, else the stale entry, or a `304` when its validators match a 2xx entry. Otherwise it fails, and Workers Cache keeps its copy.
- An entry stored without a revalidator is served stale through its stale-while-revalidate window until its writer replaces it; nothing regenerates it. Its edge copy gets no stale-while-revalidate or stale-if-error window and expires when the entry goes stale. Until that replacement, every stale read reaches the binding and R2 instead of Workers Cache.
- An edge copy's freshness is rounded down, so it never goes stale later than its entry. A `put()` replacing a stale entry therefore needs no edge purge, unless an `invalidate()` made it stale and its edge update is still queued: an edge copy without a revalidator has expired, and Workers Cache revalidates one with a revalidator on its next read, which returns the replacement. The skip assumes the edge holds only that entry's own copy: if an earlier, longer-lived copy outlived a refused purge (a shorter freshness than the entry it replaced), Workers Cache can serve that copy until it expires, or until Workers Cache revalidates it. As when the Store regenerates an entry itself, which never purges, an edge copy with a revalidator gets Workers Cache's default [stale-if-error](https://developers.cloudflare.com/workers/cache/configuration/#serve-stale-on-error-with-stale-if-error): while revalidating it with the binding fails, the edge keeps serving the replaced copy instead of an error.
- Hard-expired responses are never served. Reads wait for regeneration and therefore require a stored revalidator descriptor, unless the entry was stored with `expiryBehavior: "miss"`: such a read returns a Response Store miss and starts no regeneration, so the caller regenerates the value itself. `refresh()` still regenerates the entry through its revalidator.
- A failed regeneration (the callback throws, or its response body fails partway) re-stores the entry it was replacing, as Next.js does: fresh again for its `revalidate` clamped to 3–30 seconds (3 seconds for a one-year lifetime, which is how vinext stores `revalidate = false`), and servable for at least 3 more seconds or its original lifetime, whichever is longer. Reads serve it, and the next regeneration starts once that window ends. A read that waited for the failed regeneration still receives its error. The re-store moves the entry to a new revision, so writes reserved before it cannot publish over it, and a write reserved after the failed regeneration, a purge or an invalidation is left alone. Its R2 object is rewritten with the new freshness like an `invalidate()` rewrite, and retried by the alarm if that fails. Until that retry lands, a read that finds the R2 copy past its stale window serves the same body with the metadata's freshness instead of regenerating. The response keeps its headers and `Age`: the edge copy's lifetime comes from the `Cloudflare-CDN-Cache-Control` the binding derives from the re-store's freshness, which Cloudflare's cache doesn't reduce by `Age`. Entries whose policy forbids reuse (`private`, `no-store`, `no-cache`, or a zero lifetime with no stale window), and regenerations of a body R2 no longer holds, are not re-stored, so every read still regenerates them.
- Abandoned write reservations are retained for one hour before alarm-driven cleanup fences them from later publication. Response bodies are written only after Durable Object publication, so this cleanup does not perform R2 operations.
- RPC-transferred response bodies are buffered before R2 writes because transferred streams do not retain the fixed-length marker required by R2's single-part put API. Account for Worker memory limits when choosing maximum response sizes.
- Service-binding callbacks remain pinned to the application Worker version that supplied the revalidator capability.

### Version retention and cleanup

Backing data is scoped by the application Worker version ID. A new deployment therefore starts with a cold backing layout while retaining prior versions for rollback. Deploying a new version does not delete the old version's R2 objects or metadata Durable Objects, and the library does not currently run cross-version garbage collection.

This is deployment compatibility, not an in-place object-layout migration. Every invocation remains partitioned by its application Worker version ID. In self-contained mode, a newly deployed application version starts cold and leaves the previous version's data available for rollback. In service-binding mode, upgrading only the cache Worker keeps the existing application version IDs but treats entries in the previous R2 layout as cold misses; existing clients refill them through the unchanged API, and legacy cache-key formats remain valid ordinary keys. The old R2 objects are retained until that application version is cleaned up. Do not manually assign one application version ID to unrelated deployments.

Keep every version that can still receive traffic or be rolled back to. When a version is permanently retired:

1. If it is still addressable, call `purge({ purgeEverything: true })` through that version to tombstone its metadata and active R2 response objects. This also requests a broad edge-cache purge, so other versions may need to refill.
2. Delete any remaining objects under its R2 prefix: `runtime-cache/<version-id>/` contains every storage layout and shard count for that application version.
3. If you need to reclaim the retired metadata Durable Object's SQLite storage, use an application-owned administrative path to call `deleteAll()` on each known object. The current layout is named `<version-id>:r2-v2` without sharding, or `<version-id>:r2-v2:metadata-shard:<index>-of-<count>` for each shard. Older layouts may have additional objects. This cleanup is outside the package API.

Do not delete the shared Durable Object namespace while active versions use it. Avoid an age-only R2 lifecycle rule unless it is guaranteed to outlive every valid response and rollback window; explicit retired-version prefixes avoid deleting old but still-active cache entries.

Runnable single-Worker and service-binding integrations are available under `example/` in this package's source repository.
