import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import {
  fetch as miniflareFetch,
  Miniflare,
  Response as MiniflareResponse,
  type MiniflareOptions,
  type Request as MiniflareRequest,
} from "miniflare";
import { afterEach, beforeEach, describe, test } from "vite-plus/test";
import {
  createRscRequestHeaders,
  createRscRequestUrl,
} from "vinext/internal/server/app-rsc-cache-busting";
import { VINEXT_SPECIAL_ERROR_STATUS_HEADER } from "vinext/internal/server/headers";
import { generateETag } from "vinext/internal/server/http-conditional";

const root = path.resolve(import.meta.dirname, "../../..");
const appOutput = path.join(root, "examples/response-store-demo/dist/server");
const selfContainedAppOutput = path.join(
  root,
  "examples/response-store-demo/.vinext/response-store-self-contained/server",
);
const cacheOutput = path.join(root, "packages/workers-response-store/dist");
const cacheConfigPath = path.join(
  root,
  "examples/response-store-demo/wrangler.response-store.jsonc",
);
const responseStoreShards = 4;

let miniflare: Miniflare;
let workerVersionId: string;
let upstreamRequests = 0;

async function modules(directory: string, entry: string) {
  const files = (await readdir(directory, { recursive: true })).filter((file) =>
    file.endsWith(".js"),
  );
  return Promise.all(
    [entry, ...files.filter((file) => file !== entry)].map(async (file) => ({
      contents: await readFile(path.join(directory, file), "utf8"),
      path: file,
      type: "ESModule" as const,
    })),
  );
}

// The application Worker with the Response Store in the same Worker.
async function selfContainedWorker(): Promise<Miniflare> {
  return new Miniflare({
    unsafeEphemeralDurableObjects: true,
    workers: [
      {
        bindings: {
          CF_VERSION_METADATA: {
            id: crypto.randomUUID(),
            tag: "test",
            timestamp: new Date().toISOString(),
          },
        },
        compatibilityDate: "2026-04-08",
        compatibilityFlags: ["nodejs_compat", "experimental"],
        durableObjects: {
          CACHE_METADATA: { className: "CacheMetadata", useSQLite: true },
        },
        modules: await modules(selfContainedAppOutput, "index.js"),
        name: "app",
        r2Buckets: { CACHE_BODIES: crypto.randomUUID() },
        serviceBindings: { ASSETS: async () => new Response(null, { status: 404 }) },
      },
    ],
  } satisfies MiniflareOptions);
}

async function request(pathname: string, init?: Parameters<Miniflare["dispatchFetch"]>[1]) {
  return miniflare.dispatchFetch(`https://app.test${pathname}`, init);
}

function htmlValue(html: string, testId: string): string {
  const value = html.match(new RegExp(`data-testid="${testId}"[^>]*>([^<]+)`))?.[1];
  assert.ok(value, `missing ${testId} in response`);
  return value;
}

async function cacheStatus(pathname: string): Promise<{ body: string; status: string | null }> {
  const response = await request(pathname);
  assert.equal(response.status, 200);
  return { body: await response.text(), status: response.headers.get("x-vinext-cache") };
}

async function metadataEntries(): Promise<unknown[][]> {
  const namespace = await miniflare.getDurableObjectNamespace("CACHE_METADATA", "cache");
  return Promise.all(
    Array.from({ length: responseStoreShards }, async (_, index) => {
      const metadata = namespace.getByName(
        `${workerVersionId}:r2-v2:metadata-shard:${index}-of-${responseStoreShards}`,
      );
      const inspect = Reflect.get(metadata, "inspect");
      assert.equal(typeof inspect, "function");
      return (await Reflect.apply(inspect, metadata, [])) as unknown[];
    }),
  );
}

type StoredResponseEntry = {
  activeRevision?: unknown;
  cacheTags?: unknown;
  freshUntil?: unknown;
  objectKey?: unknown;
  responseHeaders?: unknown;
  revalidator?: { id?: unknown };
};

// The stored App page responses whose metadata names the path.
async function responseEntries(pathname: string): Promise<StoredResponseEntry[]> {
  return ((await metadataEntries()).flat() as StoredResponseEntry[]).filter(
    (entry) =>
      entry.revalidator?.id === "vinext:response" && JSON.stringify(entry).includes(pathname),
  );
}

// Every stored metadata entry that names the path, whatever its revalidator,
// so an absence check also catches a malformed entry.
async function storedEntriesNaming(pathname: string): Promise<unknown[]> {
  return (await metadataEntries())
    .flat()
    .filter((entry) => JSON.stringify(entry).includes(pathname));
}

// Writes run in waitUntil after the response returns, so hold the absence
// through the window waitForStoredEntries polls for a publication, checking
// after every delay, including the last.
async function assertNeverStored(pathname: string): Promise<void> {
  assert.deepEqual(await storedEntriesNaming(pathname), []);
  for (let attempt = 0; attempt < 50; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await storedEntriesNaming(pathname), []);
  }
}

// Whether the R2 body backing each entry holds the entry's active revision.
// The store publishes metadata before it uploads the body, and reads MISS
// until the upload lands.
async function bodiesStored(entries: StoredResponseEntry[]): Promise<boolean> {
  const bucket = await miniflare.getR2Bucket("CACHE_BODIES", "cache");
  const stored = await Promise.all(
    entries.map(async (entry) => {
      assert.equal(typeof entry.objectKey, "string", JSON.stringify(entry));
      const object = await bucket.head(entry.objectKey as string);
      return object?.customMetadata?.latestRevision === String(entry.activeRevision);
    }),
  );
  return stored.every(Boolean);
}

// Writes run in waitUntil after the response returns, so poll for them, then
// fail unless exactly `count` entries were published and each body is readable.
async function waitForStoredEntries(
  load: () => Promise<StoredResponseEntry[]>,
  count: number,
): Promise<void> {
  let entries = await load();
  let stored = entries.length >= count && (await bodiesStored(entries));
  for (let attempt = 0; attempt < 50 && !stored; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    entries = await load();
    stored = entries.length >= count && (await bodiesStored(entries));
  }
  assert.equal(entries.length, count, JSON.stringify(entries));
  assert.ok(stored, `R2 bodies not stored for ${JSON.stringify(entries)}`);
}

async function waitForResponseEntries(pathname: string, count: number): Promise<void> {
  await waitForStoredEntries(() => responseEntries(pathname), count);
}

// A stale read schedules regeneration in waitUntil and the Store publishes it
// some time after, so read again until `regenerated` holds instead of
// assuming it lands within a fixed delay. Returns the last value and how many
// reads it took, for tests that count renders.
async function readUntilRegenerated<T>(
  read: () => Promise<T>,
  regenerated: (value: T) => boolean,
): Promise<{ reads: number; value: T }> {
  let value = await read();
  let reads = 1;
  for (; reads < 100 && !regenerated(value); reads++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return { reads, value };
}

beforeEach(async () => {
  workerVersionId = crypto.randomUUID();
  upstreamRequests = 0;
  const compatibility = {
    compatibilityDate: "2026-04-08",
    compatibilityFlags: ["nodejs_compat", "experimental"],
  };
  miniflare = new Miniflare({
    unsafeEphemeralDurableObjects: true,
    workers: [
      {
        ...compatibility,
        bindings: {
          CF_VERSION_METADATA: {
            id: workerVersionId,
            tag: "test",
            timestamp: new Date().toISOString(),
          },
        },
        modules: await modules(appOutput, "index.js"),
        name: "app",
        // Answers the demo's https://upstream.test fetches and counts them.
        outboundService: (outbound: MiniflareRequest) => {
          if (new URL(outbound.url).hostname !== "upstream.test") return miniflareFetch(outbound);
          upstreamRequests += 1;
          return new MiniflareResponse(`upstream:${upstreamRequests}`);
        },
        serviceBindings: {
          ASSETS: async () => new Response(null, { status: 404 }),
          RESPONSE_STORE: { entrypoint: "ResponseStoreService", name: "cache" },
        },
      },
      {
        ...compatibility,
        durableObjects: {
          CACHE_METADATA: { className: "CacheMetadata", useSQLite: true },
        },
        modules: await modules(cacheOutput, "service.js"),
        name: "cache",
        r2Buckets: { CACHE_BODIES: crypto.randomUUID() },
      },
    ],
  } satisfies MiniflareOptions);
});

afterEach(async () => {
  await miniflare.dispose();
});

describe("Cloudflare Workers Response Store adapter", () => {
  test("stores an admitted metadata 404 as a response entry and replays its status", async () => {
    const pathname = "/metadata-storage/status-404/opengraph-image";
    const first = await request(pathname);
    assert.equal(first.status, 404, await first.clone().text());
    assert.equal(first.headers.get("cache-control"), "private, max-age=300");
    assert.equal(first.headers.get("x-vinext-cache"), "MISS");
    const renderId = first.headers.get("x-render-id");
    await first.arrayBuffer();
    // Require a real response entry and R2 body; an inner ISR hit is insufficient.
    await waitForResponseEntries(pathname, 1);
    const hit = await request(pathname);
    assert.equal(hit.status, 404);
    assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
    assert.equal(hit.headers.get("cache-control"), "private, max-age=300");
    assert.equal(hit.headers.get("x-render-id"), renderId);
    await hit.arrayBuffer();
    const head = await request(pathname, { method: "HEAD" });
    assert.equal(head.status, 404);
    assert.equal(await head.text(), "");
    // Response Store keys GET and HEAD invocations separately.
    await waitForResponseEntries(pathname, 2);
    const headHit = await request(pathname, { method: "HEAD" });
    assert.equal(headHit.status, 404);
    assert.equal(headHit.headers.get("x-vinext-cache"), "HIT");
    assert.equal(await headHit.text(), "");
  });

  test("builds both deployment modes with their configured metadata location hints", async () => {
    const serviceBinding = (await modules(appOutput, "index.js"))
      .map(({ contents }) => contents)
      .join("\n");
    const selfContained = (await modules(selfContainedAppOutput, "index.js"))
      .map(({ contents }) => contents)
      .join("\n");

    assert.match(serviceBinding, /options:\{locationHint:[`"']wnam[`"'],shards:4\}/);
    assert.match(selfContained, /options:\{locationHint:[`"']weur[`"'],shards:4\}/);
  });

  test("does not invoke Response Store for a force-dynamic route", async () => {
    let responseStoreRequests = 0;
    const isolated = new Miniflare({
      workers: [
        {
          bindings: {
            CF_VERSION_METADATA: {
              id: crypto.randomUUID(),
              tag: "test",
              timestamp: new Date().toISOString(),
            },
          },
          compatibilityDate: "2026-04-08",
          compatibilityFlags: ["nodejs_compat", "experimental"],
          modules: await modules(appOutput, "index.js"),
          name: "app",
          serviceBindings: {
            ASSETS: async () => new Response(null, { status: 404 }),
            RESPONSE_STORE: async () => {
              responseStoreRequests++;
              return new Response("Response Store must not be invoked", { status: 500 });
            },
          },
        },
      ],
    } satisfies MiniflareOptions);

    try {
      const first = await isolated.dispatchFetch("https://app.test/force-dynamic");
      const firstBody = await first.text();
      const second = await isolated.dispatchFetch("https://app.test/force-dynamic");
      const secondBody = await second.text();

      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(first.headers.get("x-vinext-cache"), "BYPASS");
      assert.equal(second.headers.get("x-vinext-cache"), "BYPASS");
      assert.notEqual(
        htmlValue(firstBody, "force-dynamic-render-id"),
        htmlValue(secondBody, "force-dynamic-render-id"),
      );
      assert.equal(responseStoreRequests, 0);
    } finally {
      await isolated.dispose();
    }
  });

  // Response Store failures are handled by the adapter, like storage read failures in
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/incremental-cache/file-system-cache.ts
  test.each([
    ["response", "throw"],
    ["response", "500"],
    ["data", "throw"],
    ["data", "503"],
  ])("renders through a %s lookup outage (%s) and recovers", async (stage, failure) => {
    const isolated = new Miniflare({
      unsafeEphemeralDurableObjects: true,
      workers: [
        {
          compatibilityDate: "2026-04-08",
          compatibilityFlags: ["nodejs_compat", "experimental"],
          bindings: { CF_VERSION_METADATA: { id: crypto.randomUUID() } },
          modules: await modules(appOutput, "index.js"),
          name: "app",
          serviceBindings: {
            ASSETS: async () => new Response(null, { status: 404 }),
            RESPONSE_STORE: { entrypoint: "FaultyResponseStore", name: "cache" },
          },
        },
        {
          compatibilityDate: "2026-04-08",
          compatibilityFlags: ["nodejs_compat", "experimental"],
          durableObjects: { CACHE_METADATA: { className: "CacheMetadata", useSQLite: true } },
          name: "cache",
          r2Buckets: { CACHE_BODIES: crypto.randomUUID() },
          modules: [
            {
              type: "ESModule",
              path: "outage.js",
              contents: `
                import { ResponseStoreService, CacheMetadata, ResponseStoreBinding } from "./service.js";
                export { CacheMetadata, ResponseStoreBinding };
                let unavailable = true;
                export class FaultyResponseStore extends ResponseStoreService {
                  read(request, invocation) {
                    const isData = new URL(request.url).hostname === "vinext-data-cache.invalid";
                    if (unavailable && isData === ${stage === "data"}) {
                      ${failure === "throw" ? 'throw new Error("Durable Object is overloaded. Requests queued for too long.");' : `return new Response("store unavailable", { status: ${failure} });`}
                    }
                    return super.read(request, invocation);
                  }
                  put(request, response, options, invocation) {
                    if (unavailable && ${stage === "response"}) {
                      throw new Error("Durable Object is overloaded. Requests queued for too long.");
                    }
                    return super.put(request, response, options, invocation);
                  }
                }
                export default { fetch() { unavailable = false; return new Response("recovered"); } };
              `,
            },
            ...(await modules(cacheOutput, "service.js")),
          ],
        },
      ],
    } satisfies MiniflareOptions);

    try {
      const url = `https://app.test/${stage === "data" ? "use-cache" : "api/now"}`;
      const first = await isolated.dispatchFetch(url);
      const body = await first.text();
      assert.equal(first.status, 200, body);
      if (stage === "data") assert.ok(htmlValue(body, "use-cache-value"));
      else {
        assert.ok(JSON.parse(body).renderId);
        assert.equal(first.headers.get("x-vinext-cache"), "MISS");
      }

      await (await isolated.getWorker("cache")).fetch("https://cache.test/recover");
      const recovered = await isolated.dispatchFetch(url);
      const recoveredBody = await recovered.text();
      assert.equal(recovered.status, 200, recoveredBody);
      if (stage === "data") {
        assert.equal(
          htmlValue(recoveredBody, "use-cache-value"),
          htmlValue(body, "use-cache-value"),
        );
      } else {
        assert.equal(recovered.headers.get("x-vinext-cache"), "MISS");
        const hit = await isolated.dispatchFetch(url);
        assert.equal(hit.status, 200);
        assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
        assert.equal(await hit.text(), recoveredBody);
      }
    } finally {
      await isolated.dispose();
    }
  });

  test("stores a static page with no revalidate source until it is revalidated", async () => {
    const first = await cacheStatus("/static-default");
    const second = await cacheStatus("/static-default");
    assert.equal(first.status, "MISS");
    assert.equal(second.status, "HIT");
    assert.equal(
      htmlValue(second.body, "static-default-render-id"),
      htmlValue(first.body, "static-default-render-id"),
    );

    const rscInit = { headers: { Accept: "text/x-component", RSC: "1" } };
    const firstRsc = await request("/static-default?_rsc=", rscInit);
    await firstRsc.arrayBuffer();
    const secondRsc = await request("/static-default?_rsc=", rscInit);
    await secondRsc.arrayBuffer();
    assert.equal(secondRsc.status, 200);
    assert.equal(secondRsc.headers.get("x-vinext-cache"), "HIT");
  });

  // Next.js keys its response cache by pathname, so one entry answers every
  // host an app serves:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/templates/app-page.ts
  test("shares one App Router entry across the hosts an app serves", async () => {
    type Init = Parameters<Miniflare["dispatchFetch"]>[1];
    const onHost = (host: string, pathname: string, init?: Init) =>
      miniflare.dispatchFetch(`https://${host}${pathname}`, init);
    const rscInit = { headers: { Accept: "text/x-component", RSC: "1" } };
    // A page's document stores its RSC payload too, and an RSC miss stores its
    // document. A special error's RSC render has no document to store.
    const entries: Array<[string, Init | undefined, number, number]> = [
      ["/static-default", undefined, 200, 2],
      ["/cached/host-shared-rsc?_rsc=", rscInit, 200, 2],
      ["/api/host-shared", undefined, 200, 1],
      ["/metadata-storage/status-404/opengraph-image", undefined, 404, 1],
      ["/special-error/absolute-redirect?_rsc=", rscInit, 200, 1],
    ];
    for (const [pathname, init, status, stored] of entries) {
      const entryPath = new URL(pathname, "https://app.test").pathname;
      const before = (await responseEntries(entryPath)).length;
      const fill = await onHost("tenant-a.test", pathname, init);
      const fillBody = await fill.text();
      assert.equal(fill.status, status, `${pathname}: ${fillBody}`);
      assert.equal(fill.headers.get("x-vinext-cache"), "MISS", pathname);
      await waitForStoredEntries(() => responseEntries(entryPath), before + stored);

      for (const host of ["tenant-b.test", "tenant-b.test:8443"]) {
        const hit = await onHost(host, pathname, init);
        assert.equal(hit.status, status, pathname);
        assert.equal(hit.headers.get("x-vinext-cache"), "HIT", `${host}${pathname}`);
        assert.equal(await hit.text(), fillBody, `${host}${pathname}`);
      }
    }

    // The shared redirect keeps the absolute target the page wrote.
    const redirect = await onHost(
      "tenant-b.test",
      "/special-error/absolute-redirect?_rsc=",
      rscInit,
    );
    assert.match(
      await redirect.text(),
      /NEXT_REDIRECT;;https%3A%2F%2Ftenant-a\.test%2Fstatic-default/,
    );
  });

  // Next.js sends the target a route handler's redirect() received, so the
  // entry every host shares stores no host.
  test("stores a route handler redirect with the target it received", async () => {
    const before = (await responseEntries("/api/host-redirect")).length;
    const fill = await miniflare.dispatchFetch("https://tenant-a.test/api/host-redirect", {
      redirect: "manual",
    });
    await fill.arrayBuffer();
    assert.equal(fill.status, 307);
    assert.equal(fill.headers.get("location"), "/static-default");
    await waitForStoredEntries(() => responseEntries("/api/host-redirect"), before + 1);
    const [entry] = (await responseEntries("/api/host-redirect")).slice(-1);
    assert.ok(entry);
    assert.deepEqual(
      (entry.responseHeaders as Array<[string, string]>).find(([name]) => name === "location"),
      ["location", "/static-default"],
    );
    const hit = await miniflare.dispatchFetch("https://tenant-b.test/api/host-redirect", {
      redirect: "manual",
    });
    await hit.arrayBuffer();
    assert.equal(hit.status, 307);
    assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
    assert.equal(hit.headers.get("location"), "/static-default");
  });

  // Next.js keys a static Pages page, and its data, by path too:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-modules/pages/pages-handler.ts
  test("shares one static Pages entry across the hosts an app serves", async () => {
    const onHost = (host: string, pathname: string) =>
      miniflare.dispatchFetch(`https://${host}${pathname}`);
    const fillAndShare = async (pathname: string): Promise<string> => {
      const before = (await responseEntries(pathname)).length;
      const fill = await onHost("tenant-c.test", pathname);
      const fillBody = await fill.text();
      assert.equal(fill.status, 200, `${pathname}: ${fillBody}`);
      assert.equal(fill.headers.get("x-vinext-cache"), "MISS", pathname);
      await waitForStoredEntries(() => responseEntries(pathname), before + 1);

      for (const host of ["tenant-d.test", "tenant-d.test:8443"]) {
        const hit = await onHost(host, pathname);
        assert.equal(hit.status, 200, pathname);
        assert.equal(hit.headers.get("x-vinext-cache"), "HIT", `${host}${pathname}`);
        assert.equal(await hit.text(), fillBody, `${host}${pathname}`);
      }
      return fillBody;
    };

    const html = await fillAndShare("/host-shared-static");
    const buildId = html.match(/"buildId":"([^"]+)"/)?.[1];
    assert.ok(buildId, "missing the Pages buildId");
    await fillAndShare(`/_next/data/${buildId}/host-shared-static.json`);
    await fillAndShare("/host-shared-auto");
  });

  // Next.js renders a page whose getInitialProps runs per request and sends
  // its explicit policy, which a CDN stores per host, so each host fills and
  // stores its own entry.
  test("stores a getInitialProps page per host", async () => {
    for (const host of ["tenant-a.test", "tenant-b.test"]) {
      const before = (await responseEntries("/host-echo-initial")).length;
      const fill = await miniflare.dispatchFetch(`https://${host}/host-echo-initial`);
      const body = await fill.text();
      assert.equal(fill.status, 200, body);
      assert.equal(fill.headers.get("x-vinext-cache"), "MISS", host);
      assert.ok(htmlValue(body, "host"));
      await waitForStoredEntries(() => responseEntries("/host-echo-initial"), before + 1);
    }
    for (const host of ["tenant-a.test", "tenant-b.test"]) {
      const hit = await miniflare.dispatchFetch(`https://${host}/host-echo-initial`);
      await hit.text();
      assert.equal(hit.headers.get("x-vinext-cache"), "HIT", host);
    }
  });

  // Next.js gives a getInitialProps the request's host, so a regeneration of
  // an entry stored per host renders with the host that filled it.
  test("regenerates a per-host getInitialProps page with its own host", async () => {
    const url = `https://tenant-a.test/host-echo-stale?run=${crypto.randomUUID()}`;
    const before = (await responseEntries("/host-echo-stale")).length;
    const fill = await miniflare.dispatchFetch(url);
    const filled = await fill.text();
    assert.equal(fill.headers.get("x-vinext-cache"), "MISS");
    // Miniflare sends its own address as the Host header, where a deployed
    // Worker's request names its URL's host.
    assert.ok(htmlValue(filled, "host"));
    await waitForStoredEntries(() => responseEntries("/host-echo-stale"), before + 1);

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    let regenerated = filled;
    for (let attempt = 0; attempt < 20; attempt++) {
      regenerated = await (await miniflare.dispatchFetch(url)).text();
      if (htmlValue(regenerated, "render-id") !== htmlValue(filled, "render-id")) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.notEqual(htmlValue(regenerated, "render-id"), htmlValue(filled, "render-id"));
    assert.equal(htmlValue(regenerated, "host"), "tenant-a.test");
  }, 15_000);

  // An imported wrapper's getInitialProps is only seen once the page renders,
  // after its key was shared across hosts, so the render isn't stored.
  test("never stores a page whose getInitialProps only the render sees", async () => {
    const hosts = ["tenant-a.test", "tenant-b.test", "tenant-a.test", "tenant-b.test"];
    for (const host of hosts) {
      const response = await miniflare.dispatchFetch(`https://${host}/host-echo-wrapped`);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT", host);
      assert.ok(htmlValue(body, "host"));
    }
    await assertNeverStored("/host-echo-wrapped");
  }, 15_000);

  test("never shares a route handler response that read the host", async () => {
    const hosts = ["tenant-a.test", "tenant-b.test", "tenant-a.test", "tenant-b.test"];
    for (const host of hosts) {
      const response = await miniflare.dispatchFetch(`https://${host}/api/host-echo`);
      assert.equal(response.status, 200);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT", host);
      assert.equal(((await response.json()) as { host: string }).host, host);
    }
    await assertNeverStored("/api/host-echo");
  }, 15_000);

  test("never shares a page that read the host under a public config policy", async () => {
    const hosts = ["tenant-a.test", "tenant-b.test", "tenant-a.test", "tenant-b.test"];
    for (const host of hosts) {
      const response = await miniflare.dispatchFetch(`https://${host}/config-policy-host`);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT", host);
      assert.ok(htmlValue(body, "host"));
    }
    await assertNeverStored("/config-policy-host");
  }, 15_000);

  test("never shares a route handler redirect that read the host", async () => {
    const hosts = ["tenant-a.test", "tenant-b.test", "tenant-a.test", "tenant-b.test"];
    for (const host of hosts) {
      const response = await miniflare.dispatchFetch(`https://${host}/api/redirect-to-host`, {
        redirect: "manual",
      });
      await response.arrayBuffer();
      assert.equal(response.status, 307);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT", host);
      assert.equal(response.headers.get("location"), `/static-default?from=${host}`);
    }
    await assertNeverStored("/api/redirect-to-host");
  }, 15_000);

  test("never stores a dynamic-segment route without generateStaticParams", async () => {
    const first = await request("/dynamic-segment/a");
    const firstBody = await first.text();
    const second = await request("/dynamic-segment/a");
    const secondBody = await second.text();
    const rsc = await request("/dynamic-segment/a?_rsc=", {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    await rsc.text();

    for (const response of [first, second, rsc]) {
      assert.equal(response.status, 200);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT");
      assert.equal(
        response.headers.get("cache-control"),
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    }
    assert.notEqual(
      htmlValue(firstBody, "dynamic-segment-render-id"),
      htmlValue(secondBody, "dynamic-segment-render-id"),
    );
    assert.doesNotMatch(JSON.stringify((await metadataEntries()).flat()), /dynamic-segment/);
  });

  test("shares one App page entry across queries and recomposes RSC params and path", async () => {
    const pathname = "/cached/query-identity";
    const [firstQuery, secondQuery] = [crypto.randomUUID(), crypto.randomUUID()];
    const first = await cacheStatus(`${pathname}?q=${firstQuery}`);
    const second = await cacheStatus(`${pathname}?utm_source=${secondQuery}`);
    assert.equal(first.status, "MISS");
    assert.equal(second.status, "HIT");
    assert.equal(htmlValue(second.body, "rendered-at"), htmlValue(first.body, "rendered-at"));
    assert.doesNotMatch(second.body, new RegExp(firstQuery));

    // The HTML miss stored the page's RSC payload beside its document.
    await waitForResponseEntries(pathname, 2);
    const rscInit = { headers: { Accept: "text/x-component", RSC: "1" } };
    const firstRsc = await request(`${pathname}?q=${firstQuery}&_rsc`, rscInit);
    const firstRscBody = await firstRsc.text();
    const secondRsc = await request(`${pathname}?q=${secondQuery}&_rsc`, rscInit);
    assert.equal(firstRsc.headers.get("x-vinext-cache"), "HIT");
    assert.equal(secondRsc.headers.get("x-vinext-cache"), "HIT");
    assert.equal(await secondRsc.text(), firstRscBody);
    const params = encodeURIComponent(JSON.stringify({ slug: "query-identity" }));
    for (const [response, query] of [
      [firstRsc, firstQuery],
      [secondRsc, secondQuery],
    ] as const) {
      assert.equal(response.headers.get("x-vinext-params"), params);
      assert.equal(
        response.headers.get("x-vinext-rendered-path-and-search"),
        encodeURIComponent(`${pathname}?q=${query}`),
      );
    }

    const routeEntries = (await metadataEntries())
      .flat()
      .map((entry) => JSON.stringify(entry))
      .filter((entry) => entry.includes('"vinext:response"') && entry.includes(pathname));
    assert.equal(routeEntries.length, 2, JSON.stringify(routeEntries));
    for (const entry of routeEntries) {
      assert.doesNotMatch(entry, new RegExp(`${firstQuery}|${secondQuery}`));
    }
  });

  // Next.js keys a route handler, metadata routes included, by its pathname,
  // so neither the query nor an RSC selector header adds an entry.
  test("shares one route handler and metadata route entry across queries and RSC selectors", async () => {
    const selectorHeaders = [
      {},
      { "Next-Url": `/${crypto.randomUUID()}` },
      { "Next-Router-State-Tree": crypto.randomUUID() },
      { Accept: "text/x-component", RSC: "1" },
      { "X-Vinext-Mounted-Slots": crypto.randomUUID() },
    ];
    for (const [pathname, status] of [
      ["/api/host-shared", 200],
      ["/metadata-storage/status-404/opengraph-image", 404],
    ] as const) {
      const queries = selectorHeaders.map(() => crypto.randomUUID());
      const bodies: string[] = [];
      const statuses: Array<string | null> = [];
      for (const [index, headers] of selectorHeaders.entries()) {
        const response = await request(`${pathname}?q=${queries[index]}`, { headers });
        assert.equal(response.status, status, pathname);
        statuses.push(response.headers.get("x-vinext-cache"));
        const renderId = response.headers.get("x-render-id");
        const body = await response.text();
        bodies.push(renderId ?? body);
        if (index === 0) await waitForResponseEntries(pathname, 1);
      }
      assert.deepEqual(statuses, ["MISS", "HIT", "HIT", "HIT", "HIT"], pathname);
      assert.equal(new Set(bodies).size, 1, pathname);
      await waitForResponseEntries(pathname, 1);
      const [entry] = await responseEntries(pathname);
      for (const query of queries) assert.doesNotMatch(JSON.stringify(entry), new RegExp(query));
    }

    // A handler filled from a query regenerates in the background into its
    // one entry.
    const fill = await cacheStatus(`/api/now?q=${crypto.randomUUID()}`);
    assert.equal(fill.status, "MISS");
    const fillId = JSON.parse(fill.body).renderId as string;
    await waitForResponseEntries("/api/now", 1);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const stale = await cacheStatus(`/api/now?q=${crypto.randomUUID()}`);
    assert.equal(JSON.parse(stale.body).renderId, fillId);
    const { value: fresh } = await readUntilRegenerated(
      () => cacheStatus("/api/now"),
      (result) => JSON.parse(result.body).renderId !== fillId,
    );
    assert.equal(fresh.status, "HIT");
    assert.notEqual(JSON.parse(fresh.body).renderId, fillId);
    await waitForResponseEntries("/api/now", 1);
  }, 15_000);

  // Next.js stores a page's notFound() with its 404 and answers a Link's
  // segment prefetch of it with a 200, so the router renders the fallback
  // without loading the document. The prefetch shares the navigation's entry.
  test("sends a stored notFound() page's RSC entry to a Link's segment prefetch as a 200", async () => {
    const pathname = "/special-error/not-found";
    const navigationHeaders = { Accept: "text/x-component", RSC: "1" };
    // A client navigation's URL, whose cache identity the prefetch shares.
    const miss = await request(`${pathname}?_rsc`, { headers: navigationHeaders });
    await miss.arrayBuffer();
    await waitForResponseEntries(pathname, 1);

    const navigation = await request(`${pathname}?_rsc`, { headers: navigationHeaders });
    assert.equal(navigation.status, 404);
    assert.equal(navigation.headers.get("x-vinext-cache"), "HIT");
    assert.equal(navigation.headers.get(VINEXT_SPECIAL_ERROR_STATUS_HEADER), null);
    assert.match(await navigation.text(), /NEXT_HTTP_ERROR_FALLBACK;404/);

    const prefetchHeaders = new Headers({
      ...navigationHeaders,
      "Next-Router-Prefetch": "1",
      "Next-Router-Segment-Prefetch": "/__PAGE__",
    });
    const prefetch = await request(await createRscRequestUrl(pathname, prefetchHeaders), {
      headers: Object.fromEntries(prefetchHeaders),
    });
    assert.equal(prefetch.status, 200);
    assert.equal(prefetch.headers.get("x-vinext-cache"), "HIT");
    assert.equal(prefetch.headers.get(VINEXT_SPECIAL_ERROR_STATUS_HEADER), null);
    assert.match(await prefetch.text(), /NEXT_HTTP_ERROR_FALLBACK;404/);
  });

  // With Cache Components, a Link's search-param prefetch of a static route
  // renders the page with an empty query, as Next.js's static prefetch of a
  // page segment never varies on search params (vary-path.ts). So every query
  // shares the page's own entry.
  test("serves a static page's dynamic-shell prefetch from its navigation entry", async () => {
    const pathname = "/static-default";
    const prefetch = async (search: string, nextUrl: string) => {
      const headers = createRscRequestHeaders({
        nextUrl,
        prefetchRouterState: { pathAndSearch: nextUrl, routeId: "route:/" },
        renderMode: "prefetch-dynamic-shell",
      });
      headers.set("Next-Router-Segment-Prefetch", "1");
      return request(await createRscRequestUrl(`${pathname}${search}`, headers), {
        headers: Object.fromEntries(headers),
      });
    };

    const fill = await prefetch("?tab=1", "/");
    assert.equal(fill.status, 200);
    const fillBody = await fill.text();
    assert.match(fillBody, /static-default-render-id/);
    await waitForResponseEntries(pathname, 2);

    for (const [search, nextUrl] of [
      ["?tab=1", "/"],
      ["?tab=2", "/cached/local"],
    ] as const) {
      const hit = await prefetch(search, nextUrl);
      assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
      assert.equal(await hit.text(), fillBody);
    }
    const navigation = await request(`${pathname}?_rsc=`, {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    assert.equal(navigation.headers.get("x-vinext-cache"), "HIT");
    assert.equal(await navigation.text(), fillBody);
  });

  // Next.js answers a pre-PPR prefetch with no loading boundary with only the
  // router state and runs no layout (walkTreeWithFlightRouterState()), so a
  // static route's shell runs none either.
  test("runs no layout for a static page's loading-shell prefetch without a loading boundary", async () => {
    const pathname = "/static-default";
    const headers = createRscRequestHeaders({
      nextUrl: "/",
      prefetchRouterState: { pathAndSearch: "/", routeId: "route:/" },
      renderMode: "prefetch-loading-shell",
    });
    headers.set("Next-Router-Segment-Prefetch", "1");
    const response = await request(await createRscRequestUrl(pathname, headers), {
      headers: Object.fromEntries(headers),
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /route:\/static-default/);
    assert.doesNotMatch(body, /"lang":"en"/);
    assert.doesNotMatch(body, /Demo deployments/);
    assert.doesNotMatch(body, /static-default-render-id/);
  });

  // An html-limited bot blocks on metadata, so generateMetadata()'s notFound()
  // rejects the shell. As in Next.js, its 404 is stored and served to every
  // user agent.
  test("stores the 404 an html-limited bot gets from generateMetadata()'s notFound()", async () => {
    const pathname = "/special-error/metadata-not-found";
    const miss = await request(pathname, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; Twitterbot/1.0)" },
    });
    assert.equal(miss.status, 404);
    await miss.arrayBuffer();
    await waitForResponseEntries(pathname, 2);

    const hit = await request(pathname);
    assert.equal(hit.status, 404);
    assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
    await hit.arrayBuffer();
  });

  test("serves a request without a query from the entries a canary query filled", async () => {
    const pathname = "/static-default";
    const canary = crypto.randomUUID();
    const rscInit = { headers: { Accept: "text/x-component", RSC: "1" } };
    const html = await request(`${pathname}?canary=${canary}`);
    await html.text();
    assert.equal(html.headers.get("x-vinext-cache"), "MISS");
    // The HTML miss stored the payload a client navigation reads too.
    await waitForResponseEntries(pathname, 2);
    const rsc = await request(`${pathname}?canary=${canary}&_rsc=`, rscInit);
    await rsc.arrayBuffer();
    assert.equal(rsc.status, 200);
    assert.equal(rsc.headers.get("x-vinext-cache"), "HIT");

    const queryless = await request(pathname);
    const querylessBody = await queryless.text();
    const querylessRsc = await request(`${pathname}?_rsc=`, rscInit);
    const storedRscBody = await querylessRsc.text();
    assert.equal(queryless.headers.get("x-vinext-cache"), "HIT");
    assert.equal(querylessRsc.headers.get("x-vinext-cache"), "HIT");
    // Each request gets its own representation, not the other's stored entry.
    assert.match(queryless.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(querylessRsc.headers.get("content-type") ?? "", /^text\/x-component/);
    assert.doesNotMatch(querylessBody, new RegExp(canary));
    assert.doesNotMatch(storedRscBody, new RegExp(canary));
    assert.doesNotMatch(JSON.stringify((await metadataEntries()).flat()), new RegExp(canary));
  });

  test("never stores an on-demand generateStaticParams path whose render reads cookies()", async () => {
    // The listed path renders statically and is stored.
    assert.equal((await cacheStatus("/generated-cookies/listed")).status, "MISS");
    await waitForResponseEntries("/generated-cookies/listed", 2);
    assert.equal((await cacheStatus("/generated-cookies/listed")).status, "HIT");
    // An unlisted path that skips cookies() is stored too, so the bailout
    // below comes from the cookie read, not from the path being unlisted.
    const staticUnlisted = "/generated-cookies/static-unlisted";
    const staticMiss = await cacheStatus(staticUnlisted);
    assert.equal(staticMiss.status, "MISS");
    await waitForResponseEntries(staticUnlisted, 2);
    const staticHit = await cacheStatus(staticUnlisted);
    assert.equal(staticHit.status, "HIT");
    assert.equal(
      htmlValue(staticHit.body, "generated-cookies-render-id"),
      htmlValue(staticMiss.body, "generated-cookies-render-id"),
    );

    const pathname = "/generated-cookies/on-demand";
    const first = await request(pathname);
    const firstBody = await first.text();
    const second = await request(pathname);
    const secondBody = await second.text();
    const rsc = await request(`${pathname}?_rsc=`, {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    await rsc.text();
    // A Flight response, so this exercises the RSC render and its cache write.
    assert.match(rsc.headers.get("content-type") ?? "", /^text\/x-component/);

    for (const response of [first, second, rsc]) {
      assert.equal(response.status, 200);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT");
    }
    // The HTML shell waits for the page, and the RSC response for the layouts,
    // which render after the page starts, so neither is ever stored.
    for (const response of [first, second, rsc]) {
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    }
    // The dynamic page, rendered per request.
    assert.notEqual(
      htmlValue(firstBody, "generated-cookies-render-id"),
      htmlValue(secondBody, "generated-cookies-render-id"),
    );
    // Writes run in waitUntil after the response returns, so hold the absence
    // through the same window the other tests poll for a publication, checking
    // after every delay, including the last.
    assert.deepEqual(await storedEntriesNaming(pathname), []);
    for (let attempt = 0; attempt < 50; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(await storedEntriesNaming(pathname), []);
    }
    // Two publication polls and the absence window, 2.5s each, plus requests.
  }, 15_000);

  test("keeps a page whose cacheLife revalidates after 60 seconds fresh for 60 seconds", async () => {
    const pathname = "/cache-life";
    const requestedAt = Date.now();
    const first = await cacheStatus(pathname);
    // The page's document and its RSC payload.
    await waitForResponseEntries(pathname, 2);
    const hit = await request(pathname);
    const hitBody = await hit.text();
    const entries = await responseEntries(pathname);
    const checkedAt = Date.now();

    assert.equal(first.status, "MISS");
    assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
    assert.equal(
      htmlValue(hitBody, "cache-life-render-id"),
      htmlValue(first.body, "cache-life-render-id"),
    );
    // Browsers revalidate every reuse; the Response Store owns freshness.
    assert.equal(hit.headers.get("cache-control"), "private, max-age=0, must-revalidate");
    assert.equal(entries.length, 2);
    for (const entry of entries) {
      // Each entry's policy is the page's s-maxage=60, scoped to the edge.
      const headers = new Headers(entry.responseHeaders as [string, string][]);
      assert.match(headers.get("cloudflare-cdn-cache-control") ?? "", /^public, max-age=60(,|$)/);
      // Each carries the render's cacheLife stale time, as an ISR replay does.
      assert.equal(headers.get("x-nextjs-stale-time"), "120");
      assert.equal(headers.has("x-vinext-stale-time-pending"), false);
      const freshUntil = Number(entry.freshUntil);
      assert.ok(
        freshUntil >= requestedAt + 59_000 && freshUntil <= checkedAt + 61_000,
        `fresh for ${freshUntil - requestedAt}ms after the request`,
      );
    }
  });

  test("keeps the query out of a static page that reads useSearchParams() inside Suspense", async () => {
    // One stored document serves every query, as Next.js prerenders it once.
    const [firstQuery, secondQuery] = [crypto.randomUUID(), crypto.randomUUID()];
    const first = await request(`/search-params/suspense?q=${firstQuery}`);
    const firstBody = await first.text();
    const second = await request(`/search-params/suspense?q=${secondQuery}`);
    const secondBody = await second.text();

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.headers.get("x-vinext-cache"), "MISS");
    assert.equal(second.headers.get("x-vinext-cache"), "HIT");
    assert.equal(
      htmlValue(secondBody, "search-suspense-render-id"),
      htmlValue(firstBody, "search-suspense-render-id"),
    );
    for (const body of [firstBody, secondBody]) {
      // The server renders the fallback, and the browser reads the query.
      assert.equal(htmlValue(body, "search-fallback"), "loading");
      assert.doesNotMatch(body, new RegExp(`${firstQuery}|${secondQuery}`));
      assert.match(body, /searchParamsFromBrowser:true/);
      assert.match(body, /"searchParams":\[\]/);
    }
  });

  test("fails a static page that reads useSearchParams() outside Suspense", async () => {
    const url = `/search-params/unwrapped/on-demand?q=${crypto.randomUUID()}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request(url);
      await response.text();
      assert.equal(response.status, 500);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT");
    }
    assert.doesNotMatch(JSON.stringify((await metadataEntries()).flat()), /unwrapped/);
  });

  test("server-renders the real query on a page that turns dynamic", async () => {
    const query = crypto.randomUUID();
    const url = `/search-params/dynamic?q=${query}`;
    const first = await request(url);
    const firstBody = await first.text();
    const second = await request(url);
    const secondBody = await second.text();

    for (const response of [first, second]) {
      assert.equal(response.status, 200);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT");
    }
    assert.equal(htmlValue(firstBody, "search-value"), query);
    // The render is dynamic before the head is written, so the payload keeps
    // the server's query instead of deferring to the browser URL.
    assert.doesNotMatch(firstBody, /searchParamsFromBrowser:true/);
    assert.match(firstBody, new RegExp(`"searchParams":\\[\\["q","${query}"\\]\\]`));
    assert.notEqual(
      htmlValue(secondBody, "search-dynamic-render-id"),
      htmlValue(firstBody, "search-dynamic-render-id"),
    );
  });

  test("stores a static client page that doesn't read searchParams", async () => {
    const query = crypto.randomUUID();
    const url = `/client-search-params/ignores?q=${query}`;
    const first = await cacheStatus(url);
    const second = await cacheStatus(url);

    assert.equal(first.status, "MISS");
    assert.equal(second.status, "HIT");
    assert.equal(
      htmlValue(second.body, "client-search-render-id"),
      htmlValue(first.body, "client-search-render-id"),
    );
    for (const { body } of [first, second]) {
      assert.doesNotMatch(body, new RegExp(query));
    }

    // The page's searchParams no longer travel through Flight.
    const rsc = await request(`/client-search-params/ignores?q=${query}&_rsc=`, {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    assert.equal(rsc.status, 200);
    assert.doesNotMatch(await rsc.text(), new RegExp(query));
  });

  test("never stores a static client page that reads searchParams", async () => {
    const query = crypto.randomUUID();
    const url = `/client-search-params/reads?q=${query}`;
    const first = await request(url);
    const firstBody = await first.text();
    const second = await request(url);
    const secondBody = await second.text();
    const queryless = await request("/client-search-params/reads");
    const querylessBody = await queryless.text();
    const querylessAgain = await request("/client-search-params/reads");
    const querylessAgainBody = await querylessAgain.text();

    for (const response of [first, second, queryless, querylessAgain]) {
      assert.equal(response.status, 200);
      assert.notEqual(response.headers.get("x-vinext-cache"), "HIT");
    }
    // The read makes the render dynamic, so SSR renders the real query.
    assert.equal(htmlValue(firstBody, "client-search-value"), query);
    assert.equal(htmlValue(querylessBody, "client-search-value"), "(none)");
    assert.notEqual(
      htmlValue(secondBody, "client-search-render-id"),
      htmlValue(firstBody, "client-search-render-id"),
    );
    assert.notEqual(
      htmlValue(querylessAgainBody, "client-search-render-id"),
      htmlValue(querylessBody, "client-search-render-id"),
    );
    assert.doesNotMatch(JSON.stringify((await metadataEntries()).flat()), /client-search-params/);
  });

  test("runs cold fills, hits, and SWR loopback in one Worker", async () => {
    const inline = await selfContainedWorker();

    try {
      const fetch = () => inline.dispatchFetch("https://app.test/api/now");
      const first = await fetch();
      const firstBody = await first.text();
      const hit = await fetch();
      assert.equal(first.headers.get("x-vinext-cache"), "MISS");
      assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
      assert.equal(await hit.text(), firstBody);

      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const stale = await fetch();
      assert.equal(await stale.text(), firstBody);
      const { value: regenerated } = await readUntilRegenerated(
        async () => (await fetch()).text(),
        (body) => body !== firstBody,
      );
      assert.notEqual(regenerated, firstBody);
    } finally {
      await inline.dispose();
    }
  }, 15_000);

  // Next.js regenerates a generated path from its prerender manifest and never
  // reruns getStaticPaths for it; the demo page stops listing its path after
  // the first call.
  test("regenerates a stored Pages entry without rerunning getStaticPaths", async () => {
    const inline = await selfContainedWorker();

    try {
      const fetch = async () => {
        const response = await inline.dispatchFetch(
          "https://app.test/static-paths-regeneration/listed",
        );
        assert.equal(response.status, 200);
        return htmlValue(await response.text(), "static-paths-regeneration-render-id");
      };
      const first = await fetch();
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      assert.equal(await fetch(), first);
      // Every read asserts a 200, so a regeneration that reran getStaticPaths,
      // which no longer lists the path, fails here or never replaces `first`.
      const { value: regenerated } = await readUntilRegenerated(fetch, (id) => id !== first);
      assert.notEqual(regenerated, first);
    } finally {
      await inline.dispose();
    }
  }, 15_000);

  // Next.js stores the page before it evaluates the ETag, so a crawler's
  // conditional request that fills a cold entry gets a 304 while later
  // visitors get the stored page.
  test("stores a Pages page whole when a crawler's conditional request fills it in one Worker", async () => {
    const inline = await selfContainedWorker();
    const fetch = (headers?: Record<string, string>) =>
      inline.dispatchFetch("https://app.test/pages-prewarm", { headers });

    try {
      const conditional = await fetch({
        // Fetch adds Cache-Control: no-cache to a conditional request without
        // one, and no-cache skips the 304.
        "Cache-Control": "max-age=0",
        "If-None-Match": "*",
        "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      });
      assert.equal(conditional.status, 304);
      assert.equal(conditional.headers.get("x-vinext-cache"), "MISS");
      assert.equal(await conditional.text(), "");
      assert.ok(conditional.headers.get("etag"));

      // Wait for the stored page itself, so a poll never fills the entry.
      const bucket = await inline.getR2Bucket("CACHE_BODIES");
      let statuses: (string | undefined)[] = [];
      for (let attempt = 0; attempt < 50 && statuses.length === 0; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 50));
        const { objects } = await bucket.list({ include: ["customMetadata"] });
        statuses = objects
          .filter((object) => object.customMetadata?.responseHeaders?.includes("text/html"))
          .map((object) => object.customMetadata?.status);
      }
      assert.deepEqual(statuses, ["200"]);

      for (const headers of [undefined, { "Cache-Control": "no-cache" }]) {
        const visitor = await fetch(headers);
        assert.equal(visitor.status, 200, JSON.stringify(headers));
        assert.equal(visitor.headers.get("x-vinext-cache"), "HIT");
        assert.equal(visitor.headers.get("etag"), conditional.headers.get("etag"));
        assert.match(await visitor.text(), /Pages prewarm target/);
      }
    } finally {
      await inline.dispose();
    }
  });

  test("the application and cache Worker configs own only their required bindings", async () => {
    const config = JSON.parse(
      await readFile(path.join(appOutput, "wrangler.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.deepEqual(config.exports, {});
    assert.deepEqual(config.kv_namespaces, []);
    assert.deepEqual(config.r2_buckets, []);
    assert.deepEqual(config.durable_objects, { bindings: [] });
    assert.deepEqual(config.cache, { enabled: false });
    assert.deepEqual(config.version_metadata, { binding: "CF_VERSION_METADATA" });
    assert.deepEqual(config.services, [
      {
        binding: "RESPONSE_STORE",
        service: "response-store-demo-response-store",
        entrypoint: "ResponseStoreService",
      },
    ]);

    const cacheConfig = JSON.parse(
      (await readFile(cacheConfigPath, "utf8")).replace(/,\s*([}\]])/g, "$1"),
    ) as Record<string, unknown>;
    assert.deepEqual(cacheConfig.observability, { enabled: true });
    assert.deepEqual(cacheConfig.r2_buckets, [
      {
        binding: "CACHE_BODIES",
        bucket_name: "response-store-demo-response-store-cache-bodies",
      },
    ]);
    assert.deepEqual(cacheConfig.durable_objects, {
      bindings: [{ name: "CACHE_METADATA", class_name: "CacheMetadata" }],
    });
    assert.deepEqual(cacheConfig.exports, {
      default: { type: "worker", cache: { enabled: false } },
      ResponseStoreBinding: { type: "worker", cache: { enabled: true } },
      CacheMetadata: { type: "durable-object", storage: "sqlite" },
    });
  });

  test("passes adapter sharding into the Response Store", async () => {
    await Promise.all(
      Array.from({ length: 16 }, async (_, index) => {
        const response = await request(`/cached/shard-${index}`);
        assert.equal(response.status, 200);
        await response.arrayBuffer();
      }),
    );

    let counts: number[] = [];
    for (let attempt = 0; attempt < 50; attempt++) {
      counts = (await metadataEntries()).map((entries) => entries.length);
      if (counts.reduce((total, count) => total + count, 0) >= 16) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(counts.reduce((total, count) => total + count, 0) >= 16);
    assert.ok(counts.filter(Boolean).length > 1, JSON.stringify(counts));
  });

  test("validates staged-version warmup requests and exposes build identity", async () => {
    const override = 'app="staged"';
    const wrongVersion = await request("/cached/warmup", {
      headers: {
        "Cloudflare-Workers-Version-Overrides": override,
        "X-Vinext-Expected-Worker-Version": "wrong-version",
      },
    });
    assert.equal(wrongVersion.status, 503);

    const staged = await request("/cached/warmup", {
      headers: {
        "Cloudflare-Workers-Version-Overrides": override,
        "X-Vinext-Expected-Worker-Version": workerVersionId,
      },
    });
    assert.equal(staged.status, 200);
    assert.notEqual(staged.headers.get("x-vinext-build-id"), null);
  });

  test("caches App pages, App routes, Pages routes, and canonical RSC", async () => {
    const firstPageResponse = await request("/cached/local", {
      headers: { "x-request-id": "first" },
    });
    const firstPage = {
      body: await firstPageResponse.text(),
      status: firstPageResponse.headers.get("x-vinext-cache"),
    };
    const secondPageResponse = await request("/cached/local", {
      headers: { "x-request-id": "second" },
    });
    const secondPage = {
      body: await secondPageResponse.text(),
      status: secondPageResponse.headers.get("x-vinext-cache"),
    };
    assert.equal(firstPage.status, "MISS");
    assert.equal(secondPage.status, "HIT");
    assert.equal(secondPage.body, firstPage.body);
    assert.notEqual(secondPageResponse.headers.get("age"), null);
    for (const name of [
      "cf-cache-status",
      "x-workers-response-store",
      "x-workers-response-store-age-basis",
      "x-workers-response-store-binding-invocation",
      "x-workers-response-store-revision",
    ]) {
      assert.equal(secondPageResponse.headers.get(name), null);
    }

    for (const pathname of ["/api/now", "/pages-prewarm"]) {
      const first = await cacheStatus(pathname);
      const second = await cacheStatus(pathname);
      assert.equal(first.status, "MISS");
      assert.equal(second.status, "HIT");
      assert.equal(second.body, first.body);
    }

    const init = { headers: { Accept: "text/x-component", RSC: "1" } };
    const firstRsc = await request("/cached/rsc?_rsc=", init);
    const firstBody = await firstRsc.text();
    await waitForResponseEntries("/cached/rsc", 2);
    const secondRsc = await request("/cached/rsc?_rsc=", init);
    assert.equal(firstRsc.headers.get("x-vinext-cache"), "MISS");
    assert.equal(secondRsc.headers.get("x-vinext-cache"), "HIT");
    assert.equal(await secondRsc.text(), firstBody);
    // The RSC miss stored the page's document too.
    const document = await request("/cached/rsc");
    assert.equal(document.headers.get("x-vinext-cache"), "HIT");
    await document.arrayBuffer();
  });

  test("stores the page's document when an RSC request misses its entry", async () => {
    const rsc = await request("/cached/preload-rsc-first?_rsc", {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    assert.equal(rsc.headers.get("x-vinext-cache"), "MISS");
    const payload = await rsc.text();
    await waitForResponseEntries("/cached/preload-rsc-first", 2);

    const document = await request("/cached/preload-rsc-first");
    assert.equal(document.status, 200);
    assert.equal(document.headers.get("x-vinext-cache"), "HIT");
    assert.match(document.headers.get("content-type") ?? "", /^text\/html/);
    const documentHtml = await document.text();
    assert.match(documentHtml, /<title>Cached page: preload-rsc-first<\/title>/);
    // The RSC render rendered the document: both parts carry its render id.
    const renderId = documentHtml.match(/data-render-id="([^"]+)"/)?.[1];
    assert.ok(renderId);
    assert.ok(payload.includes(`"data-render-id":"${renderId}"`));
    // Neither part stores the live stream's pending stale time.
    for (const entry of await responseEntries("/cached/preload-rsc-first")) {
      const headers = new Headers(entry.responseHeaders as [string, string][]);
      assert.equal(headers.has("x-vinext-stale-time-pending"), false);
    }

    // An HTML request stores the same headers for its document.
    const html = await request("/cached/preload-html-first");
    assert.equal(html.headers.get("x-vinext-cache"), "MISS");
    await html.arrayBuffer();
    await waitForResponseEntries("/cached/preload-html-first", 2);
    const storedHeaders = async (pathname: string) => {
      const headers = (await responseEntries(pathname))
        .map((entry) => new Headers(entry.responseHeaders as [string, string][]))
        .find((headers) => headers.get("content-type")?.startsWith("text/html"));
      assert.ok(headers, `missing the stored document of ${pathname}`);
      return Object.fromEntries(headers);
    };
    // Including the renderer's Link.
    const htmlHeaders = await storedHeaders("/cached/preload-html-first");
    assert.match(htmlHeaders.link ?? "", /preload-probe\.woff2/);
    assert.deepEqual(await storedHeaders("/cached/preload-rsc-first"), htmlHeaders);
  });

  test("stores the document when a rewritten or HEAD RSC request misses its entry", async () => {
    const rscHeaders = { Accept: "text/x-component", RSC: "1" };
    const rewritten = await request("/rewritten/rewritten-rsc?_rsc", { headers: rscHeaders });
    assert.equal(rewritten.headers.get("x-vinext-cache"), "MISS");
    await rewritten.arrayBuffer();
    await waitForResponseEntries("/rewritten/rewritten-rsc", 2);
    const rewrittenDocument = await request("/rewritten/rewritten-rsc");
    assert.equal(rewrittenDocument.headers.get("x-vinext-cache"), "HIT");
    assert.match(await rewrittenDocument.text(), /<title>Cached page: rewritten-rsc<\/title>/);

    // A shared HEAD stores the GET entry, so it stores the document too.
    const head = await request("/cached/head-rsc?_rsc", { headers: rscHeaders, method: "HEAD" });
    assert.equal(head.headers.get("x-vinext-cache"), "MISS");
    await head.arrayBuffer();
    await waitForResponseEntries("/cached/head-rsc", 2);
    const headDocument = await request("/cached/head-rsc");
    assert.equal(headDocument.headers.get("x-vinext-cache"), "HIT");
    assert.match(await headDocument.text(), /<title>Cached page: head-rsc<\/title>/);
  });

  test("stores the page's RSC payload when an HTML request misses its entry", async () => {
    const pathname = "/cached/html-seed";
    const html = await request(pathname);
    assert.equal(html.headers.get("x-vinext-cache"), "MISS");
    const renderId = (await html.text()).match(/data-render-id="([^"]+)"/)?.[1];
    assert.ok(renderId);
    await waitForResponseEntries(pathname, 2);

    const rsc = await request(`${pathname}?_rsc`, {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    assert.equal(rsc.status, 200);
    assert.equal(rsc.headers.get("x-vinext-cache"), "HIT");
    assert.match(rsc.headers.get("content-type") ?? "", /^text\/x-component/);
    // The HTML render produced the payload.
    assert.ok((await rsc.text()).includes(`"data-render-id":"${renderId}"`));

    // Both parts carry the page's cache policy and tags.
    const parts = (await responseEntries(pathname)).map((entry) => ({
      cacheTags: entry.cacheTags,
      policy: new Headers(entry.responseHeaders as [string, string][]).get(
        "cloudflare-cdn-cache-control",
      ),
    }));
    assert.equal(parts.length, 2);
    assert.deepEqual(parts[0], parts[1]);
  });

  test("regenerating either part of a page rewrites the other", async () => {
    const rscInit = { headers: { Accept: "text/x-component", RSC: "1" } };
    const readHtml = async (pathname: string) => {
      const response = await request(pathname);
      const id = (await response.text()).match(/data-render-id="([^"]+)"/)?.[1];
      assert.ok(id);
      return { id, status: response.headers.get("x-vinext-cache") };
    };
    const readRsc = async (pathname: string) => {
      const response = await request(`${pathname}?_rsc`, rscInit);
      const id = (await response.text()).match(/"data-render-id":"([^"]+)"/)?.[1];
      assert.ok(id);
      return { id, status: response.headers.get("x-vinext-cache") };
    };
    for (const [slug, regenerate, other] of [
      ["regenerate-html", readHtml, readRsc],
      ["regenerate-rsc", readRsc, readHtml],
    ] as const) {
      const pathname = `/cached/${slug}`;
      const { id: storedId } = await regenerate(pathname);
      await waitForResponseEntries(pathname, 2);
      assert.equal((await other(pathname)).id, storedId);
      const revalidate = await request("/api/revalidate-tag", {
        body: JSON.stringify({ tag: `post:${slug}` }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      assert.equal(revalidate.status, 200, await revalidate.text());

      // The stale read regenerates its part in the background.
      assert.equal((await regenerate(pathname)).id, storedId);
      let regeneratedId = storedId;
      for (let attempt = 0; attempt < 40 && regeneratedId === storedId; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        regeneratedId = (await regenerate(pathname)).id;
      }
      assert.notEqual(regeneratedId, storedId);
      // The regeneration stored the other part from the same render.
      const rewritten = await other(pathname);
      assert.equal(rewritten.status, "HIT");
      assert.equal(rewritten.id, regeneratedId);
    }
  });

  test("regenerates a public config policy's page entry alone", async () => {
    // A config policy keys the entry by its full URL, so the live request
    // stores only its own part, and so does its regeneration.
    const pathname = "/cached/public-policy";
    const readId = async () => {
      const id = (await (await request(pathname)).text()).match(/data-render-id="([^"]+)"/)?.[1];
      assert.ok(id);
      return id;
    };
    const storedId = await readId();
    await waitForResponseEntries(pathname, 1);
    const revalidate = await request("/api/revalidate-tag", {
      body: JSON.stringify({ tag: "post:public-policy" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(revalidate.status, 200, await revalidate.text());
    let regeneratedId = storedId;
    for (let attempt = 0; attempt < 40 && regeneratedId === storedId; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      regeneratedId = await readId();
    }
    assert.notEqual(regeneratedId, storedId);
    assert.equal((await responseEntries(pathname)).length, 1);
  });

  test("seeds canonical RSC from one HTML warmup request", async () => {
    const pathname = "/cached/intro";
    const html = await request(pathname, {
      headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
    });
    assert.equal(html.status, 200);
    assert.equal(html.headers.get("x-vinext-cache"), "MISS");
    await html.arrayBuffer();

    const browserHtml = await request(pathname, {
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    assert.equal(browserHtml.headers.get("x-vinext-cache"), "HIT");
    await browserHtml.body?.cancel();

    const rsc = await request(`${pathname}?_rsc`, {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    assert.equal(rsc.status, 200);
    assert.equal(rsc.headers.get("x-vinext-cache"), "HIT");
    assert.match(rsc.headers.get("content-type") ?? "", /^text\/x-component/);
    assert.ok((await rsc.arrayBuffer()).byteLength > 0);

    // A stored document whose payload's body was evicted.
    const retryPath = "/cached/intro-retry";
    const storedHtml = await request(retryPath);
    assert.equal(storedHtml.headers.get("x-vinext-cache"), "MISS");
    await storedHtml.arrayBuffer();
    await waitForResponseEntries(retryPath, 2);
    const payloadEntry = (await responseEntries(retryPath)).find((entry) =>
      new Headers(entry.responseHeaders as [string, string][])
        .get("content-type")
        ?.startsWith("text/x-component"),
    );
    assert.ok(payloadEntry);
    await (
      await miniflare.getR2Bucket("CACHE_BODIES", "cache")
    ).delete(payloadEntry.objectKey as string);

    const retriedWarmup = await request(retryPath, {
      headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
    });
    assert.equal(retriedWarmup.headers.get("x-vinext-cache"), "MISS");
    await retriedWarmup.arrayBuffer();

    const repairedRsc = await request(`${retryPath}?_rsc`, {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    assert.equal(repairedRsc.headers.get("x-vinext-cache"), "HIT");
    await repairedRsc.body?.cancel();
  });

  // Next.js renders a static page whole, so its streamed metadata is in <head>.
  // vinext does so for a render no client waits on: a warm-up or regeneration.
  test("puts generated metadata in <head> for a warm-up and a regeneration", async () => {
    const titleIn = (html: string, id: string) => {
      const index = html.indexOf(`<title>Metadata head ${id}</title>`);
      assert.ok(index > -1, `missing the title for ${id}`);
      return index < html.indexOf("</head>") ? "head" : "body";
    };

    const warmId = crypto.randomUUID();
    const warmed = await request(`/metadata-head/${warmId}`, {
      headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
    });
    assert.equal(warmed.headers.get("x-vinext-cache"), "MISS");
    assert.equal(titleIn(await warmed.text(), warmId), "head");
    const warmedHit = await cacheStatus(`/metadata-head/${warmId}`);
    assert.equal(warmedHit.status, "HIT");
    assert.equal(titleIn(warmedHit.body, warmId), "head");

    const id = crypto.randomUUID();
    const miss = await cacheStatus(`/metadata-head/${id}`);
    assert.equal(miss.status, "MISS");
    assert.equal(titleIn(miss.body, id), "body");
    const storedTimestamp = htmlValue(miss.body, "timestamp");

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const stale = await cacheStatus(`/metadata-head/${id}`);
    assert.equal(htmlValue(stale.body, "timestamp"), storedTimestamp);
    let regenerated = stale;
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      regenerated = await cacheStatus(`/metadata-head/${id}`);
      if (htmlValue(regenerated.body, "timestamp") !== storedTimestamp) break;
    }
    assert.notEqual(htmlValue(regenerated.body, "timestamp"), storedTimestamp);
    assert.equal(titleIn(regenerated.body, id), "head");
  });

  test("publishes non-App-page warmups before returning", async () => {
    for (const pathname of ["/api/now", "/pages-prewarm"]) {
      const key = `${pathname}?warmup=${crypto.randomUUID()}`;
      const warmed = await request(key, {
        headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
      });
      assert.equal(warmed.headers.get("x-vinext-cache"), "MISS");
      await warmed.arrayBuffer();

      const stored = await request(key);
      assert.equal(stored.headers.get("x-vinext-cache"), "HIT");
      await stored.body?.cancel();
    }
  });

  // A crawler revalidating with a matching If-None-Match gets a 304. Next.js
  // stores the page before it evaluates the ETag, so the 304 never replaces
  // the page later visitors receive, and it evaluates the ETag on a HIT too.
  test("stores a Pages page whole when a crawler's conditional request fills it", async () => {
    const crawler = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
    const conditionalRequest = {
      headers: {
        // Fetch adds Cache-Control: no-cache to a conditional request without
        // one, and no-cache skips the 304.
        "Cache-Control": "max-age=0",
        "If-None-Match": "*",
        "User-Agent": crawler,
      },
    };
    const conditional = await request("/pages-prewarm", conditionalRequest);
    assert.equal(conditional.status, 304);
    assert.equal(conditional.headers.get("x-vinext-cache"), "MISS");
    assert.equal(conditional.headers.get("content-type"), null);
    assert.equal(await conditional.text(), "");
    await waitForResponseEntries("/pages-prewarm", 1);

    const visitor = await request("/pages-prewarm");
    assert.equal(visitor.status, 200);
    assert.equal(visitor.headers.get("x-vinext-cache"), "HIT");
    // A 304 updates the client's stored headers, so it carries the page's
    // browser policy rather than the pending policy of an unadmitted render.
    assert.equal(conditional.headers.get("cache-control"), visitor.headers.get("cache-control"));
    assert.doesNotMatch(conditional.headers.get("cache-control") ?? "", /no-store/);
    // The stored page carries the validator the crawler revalidated against.
    assert.equal(visitor.headers.get("etag"), conditional.headers.get("etag"));
    assert.match(await visitor.text(), /Pages prewarm target/);
  });

  test("answers a stored page's conditional request as Next.js does", async () => {
    const rscHeaders = { Accept: "text/x-component", RSC: "1" };
    const page = await request("/pages-prewarm");
    const buildId = (await page.text()).match(/"buildId":"([^"]+)"/)?.[1];
    assert.ok(buildId, "missing the Pages buildId");
    const dataPath = `/_next/data/${buildId}/pages-prewarm.json`;
    const pages = [
      { path: "/pages-prewarm", headers: {} },
      { path: "/prewarm-target", headers: {} },
      // A stored notFound() keeps its status.
      { path: "/special-error/not-found", headers: {} },
    ];
    // Next.js sends a page's RSC payload and a Pages data request's JSON from
    // a Buffer, without an ETag, so it never answers them with a 304.
    const payloads = [
      { path: dataPath, headers: {} },
      { path: "/prewarm-target", headers: rscHeaders },
      { path: "/special-error/not-found?_rsc", headers: rscHeaders },
    ];
    for (const { path, headers } of [...pages, ...payloads, { path: "/api/now", headers: {} }]) {
      await (await request(path, { headers })).arrayBuffer();
    }
    // Each page's entries name its path: its HTML, and its RSC or data entry.
    for (const [path, count] of [
      ["/pages-prewarm", 2],
      [dataPath, 1],
      ["/prewarm-target", 2],
      ["/special-error/not-found", 2],
      ["/api/now", 1],
    ] as const) {
      await waitForResponseEntries(path, count);
    }

    for (const { path, headers } of pages) {
      const stored = await request(path, { headers });
      assert.equal(stored.headers.get("x-vinext-cache"), "HIT", path);
      const body = await stored.arrayBuffer();
      const etag = stored.headers.get("etag");
      // Next.js's ETag hashes the page.
      assert.equal(etag, generateETag(new TextDecoder().decode(body)), path);
      // Fetch adds Cache-Control: no-cache to a conditional request without
      // one, and no-cache sends the page.
      const conditional = { ...headers, "Cache-Control": "max-age=0", "If-None-Match": etag };

      const notModified = await request(path, { headers: conditional });
      assert.equal(notModified.status, 304, path);
      assert.equal(notModified.headers.get("x-vinext-cache"), "HIT");
      assert.equal(notModified.headers.get("etag"), etag);
      assert.equal(notModified.headers.get("cache-control"), stored.headers.get("cache-control"));
      for (const name of ["content-encoding", "content-length", "content-type"]) {
        assert.equal(notModified.headers.get(name), null, `${path} ${name}`);
      }
      assert.equal(await notModified.text(), "");
      // Next.js sets the 304 after a middleware's status.
      if (!path.startsWith("/special-error/")) {
        const behindMiddleware = await request(path, {
          headers: { ...conditional, "x-test-middleware-status": "1" },
        });
        assert.equal(behindMiddleware.status, 304, `${path} behind middleware`);
        assert.equal(await behindMiddleware.text(), "");
      }

      for (const full of [
        { ...conditional, "Cache-Control": "no-cache" },
        { ...conditional, "If-None-Match": '"other"' },
        { ...conditional, "If-Modified-Since": new Date().toUTCString() },
      ]) {
        const response = await request(path, { headers: full });
        assert.equal(response.status, stored.status, `${path} ${JSON.stringify(full)}`);
        assert.equal((await response.arrayBuffer()).byteLength, body.byteLength);
      }
    }

    for (const { path, headers } of payloads) {
      const stored = await request(path, { headers });
      assert.equal(stored.headers.get("x-vinext-cache"), "HIT", path);
      const body = await stored.arrayBuffer();
      // Nor does the store's per-revision ETag reach the payload.
      assert.equal(stored.headers.get("etag"), null, path);
      const response = await request(path, {
        headers: { ...headers, "Cache-Control": "max-age=0", "If-None-Match": "*" },
      });
      assert.equal(response.status, stored.status, path);
      assert.equal((await response.arrayBuffer()).byteLength, body.byteLength, path);
    }

    // Next.js sends a route handler's cached response in full, with only the
    // ETag the handler sets.
    const route = await request("/api/now");
    await route.arrayBuffer();
    assert.equal(route.headers.get("x-vinext-cache"), "HIT");
    assert.equal(route.headers.get("etag"), null);
    const routeConditional = await request("/api/now", {
      headers: { "Cache-Control": "max-age=0", "If-None-Match": "*" },
    });
    assert.equal(routeConditional.status, 200);
    assert.equal(routeConditional.headers.get("x-vinext-cache"), "HIT");
    assert.ok(((await routeConditional.json()) as { renderId?: string }).renderId);
  });

  test("keeps a stored page's ETag when it renders the same page again", async () => {
    const pathname = "/stable-etag";
    await (await request(pathname)).arrayBuffer();
    await waitForResponseEntries(pathname, 1);
    const stored = await request(pathname);
    assert.equal(stored.headers.get("x-vinext-cache"), "HIT");
    const etag = stored.headers.get("etag");
    assert.equal(etag, generateETag(await stored.text()));
    const conditional = { "Cache-Control": "max-age=0", "If-None-Match": etag };
    const revision = async () => (await responseEntries(pathname))[0]?.activeRevision;

    // A stale read regenerates the page in the background.
    const storedRevision = await revision();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await (await request(pathname)).arrayBuffer();
    for (let attempt = 0; attempt < 40 && (await revision()) === storedRevision; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.notEqual(await revision(), storedRevision, "the page was not regenerated");
    await waitForResponseEntries(pathname, 1);
    const regenerated = await request(pathname, { headers: conditional });
    assert.equal(regenerated.status, 304);
    assert.equal(regenerated.headers.get("etag"), etag);

    // revalidatePath purges the page, and the next request stores it again.
    const purge = await request("/api/revalidate-path", {
      body: JSON.stringify({ path: pathname }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(purge.status, 200, await purge.text());
    const miss = await request(pathname, { headers: conditional });
    assert.equal(miss.headers.get("x-vinext-cache"), "MISS");
    // Next.js stores the page before it sends it, so its MISS answers the
    // request's validator too.
    assert.equal(miss.status, 304);
    assert.equal(miss.headers.get("etag"), etag);
    await miss.arrayBuffer();
    await waitForResponseEntries(pathname, 1);
    const restored = await request(pathname, { headers: conditional });
    assert.equal(restored.status, 304);
    assert.equal(restored.headers.get("x-vinext-cache"), "HIT");
    assert.equal(restored.headers.get("etag"), etag);
  });

  test("caches HEAD independently without storing a body", async () => {
    const first = await request("/pages-prewarm?head=1", { method: "HEAD" });
    const second = await request("/pages-prewarm?head=1", { method: "HEAD" });
    assert.equal(first.headers.get("x-vinext-cache"), "MISS");
    assert.equal(second.headers.get("x-vinext-cache"), "HIT");
    assert.equal(await first.text(), "");
    assert.equal(await second.text(), "");
  });

  test("returns cold App pages before their bodies complete and publishes them", async () => {
    const previousEntryCount = (await metadataEntries()).flat().length;
    const key = `/streaming-cache?key=${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const first = await request(key);
    assert.equal(first.headers.get("x-vinext-cache"), "MISS");
    const responseElapsed = Date.now() - startedAt;
    assert.ok(responseElapsed < 800, `App page response took ${responseElapsed}ms`);
    const body = await first.text();
    const totalElapsed = Date.now() - startedAt;
    assert.ok(
      totalElapsed - responseElapsed > 500,
      `App page body completed only ${totalElapsed - responseElapsed}ms after its response`,
    );
    assert.match(body, /streaming-shell/);
    assert.match(body, /streaming-complete/);

    let published = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      const entryCount = (await metadataEntries()).flat().length;
      if (entryCount > previousEntryCount) {
        published = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    assert.ok(published, "completed response was not published");
    const second = await request(key);
    assert.equal(second.headers.get("x-vinext-cache"), "HIT");
    assert.equal(await second.text(), body);
  });

  test("does not persist credentials or fragment a public entry by them", async () => {
    const first = await request("/cached/credentials", {
      headers: { authorization: "Bearer first-secret", cookie: "session=first-secret" },
    });
    const second = await request("/cached/credentials", {
      headers: { authorization: "Bearer second-secret", cookie: "session=second-secret" },
    });
    assert.equal(first.headers.get("x-vinext-cache"), "MISS");
    assert.equal(second.headers.get("x-vinext-cache"), "HIT");
    assert.equal(await second.text(), await first.text());

    const serialized = JSON.stringify((await metadataEntries()).flat());
    assert.doesNotMatch(serialized, /first-secret|second-secret/);
  });

  // A 206 holds the part one request's Range selected, and Range is not part
  // of the key. Next.js never stores a Pages API response at all.
  test("never stores a Pages API's partial response to a Range request", async () => {
    const pathname = "/api/byte-range";
    for (const [range, contentRange, body] of [
      ["bytes=2-4", "bytes 2-4/10", "234"],
      ["bytes=5-7", "bytes 5-7/10", "567"],
    ]) {
      const partial = await request(pathname, { headers: { range } });
      assert.equal(partial.status, 206);
      assert.notEqual(partial.headers.get("x-vinext-cache"), "HIT");
      assert.equal(partial.headers.get("content-range"), contentRange);
      assert.equal(await partial.text(), body);
    }
    await assertNeverStored(pathname);

    // The same route is stored for a request without Range, so the ranged
    // requests above were rejected for their partial responses alone.
    const whole = await request(pathname);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("x-vinext-cache"), "MISS");
    assert.equal(await whole.text(), "0123456789");
    await waitForResponseEntries(pathname, 1);
    // A stored response answers a Range request whole, as Next.js answers a
    // cached page or route handler.
    const hit = await request(pathname, { headers: { range: "bytes=2-4" } });
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
    assert.equal(hit.headers.get("content-range"), null);
    assert.equal(await hit.text(), "0123456789");
  });

  test.each(["authorization", "cookie", "proxy-authorization", "x-api-key"])(
    "never stores a public Pages API response for a request carrying %s",
    async (header) => {
      const pathname = "/api/credential-echo";
      const read = async (credential?: string) => {
        const response = await request(
          pathname,
          credential === undefined ? undefined : { headers: { [header]: credential } },
        );
        assert.equal(response.status, 200);
        const body = (await response.json()) as {
          credentials: Record<string, string | null>;
          renderId: string;
        };
        return {
          cache: response.headers.get("x-vinext-cache"),
          credential: body.credentials[header],
          renderId: body.renderId,
        };
      };

      for (const credential of ["first-secret", "second-secret"]) {
        const credentialed = await read(credential);
        assert.equal(credentialed.credential, credential);
        assert.notEqual(credentialed.cache, "HIT");
      }

      // The same route is stored for a request without credentials, so the
      // credentialed requests above were rejected by the guardrail alone.
      const anonymous = await read();
      assert.equal(anonymous.credential, null);
      assert.equal(anonymous.cache, "MISS");
      await waitForResponseEntries(pathname, 1);
      const hit = await read();
      assert.equal(hit.cache, "HIT");
      assert.equal(hit.credential, null);
      assert.equal(hit.renderId, anonymous.renderId);
    },
  );

  // A replay carries no credentials, so it cannot reproduce a credentialed render.
  test.each(["none", "authorization", "cookie", "proxy-authorization", "x-api-key"])(
    "replays the page for its data entries only without credentials (%s)",
    async (credential) => {
      const response = await request(
        "/unstable-cache-siblings",
        credential === "none" ? undefined : { headers: { [credential]: "secret" } },
      );
      assert.equal(response.status, 200);
      await response.text();
      const entries = async () => (await metadataEntries()).flat() as StoredResponseEntry[];
      await waitForStoredEntries(entries, 2);
      const replayed = (await entries()).filter((entry) => entry.revalidator?.id === "vinext:data");
      assert.equal(replayed.length, credential === "none" ? 2 : 0);
    },
  );

  test("keeps concurrent cold renders successful", async () => {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => request("/cached/concurrent")),
    );
    assert.ok(responses.every((response) => response.status === 200));
    await Promise.all(responses.map((response) => response.arrayBuffer()));
  });

  test("sends Next.js's never-cache header for a render that is dynamic before headers", async () => {
    // `connection()` at the top of the page.
    const response = await request("/use-cache");
    await response.text();
    assert.equal(
      response.headers.get("cache-control"),
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });

  test("keeps dynamic and unsupported Vary responses out of shared storage", async () => {
    const firstDynamic = await cacheStatus("/dynamic");
    const secondDynamic = await cacheStatus("/dynamic");
    assert.equal(firstDynamic.status, "MISS");
    assert.equal(secondDynamic.status, "MISS");
    assert.notEqual(firstDynamic.body, secondDynamic.body);

    const firstVary = await cacheStatus("/vary");
    const secondVary = await cacheStatus("/vary");
    assert.equal(firstVary.status, "BYPASS");
    assert.equal(secondVary.status, "BYPASS");
  });

  test("serves stale route and use-cache values while loopback regenerates them", async () => {
    const firstRoute = await cacheStatus("/api/now");
    const firstRouteId = JSON.parse(firstRoute.body).renderId as string;
    const firstPage = await cacheStatus("/use-cache");
    const firstData = htmlValue(firstPage.body, "use-cache-value");
    const firstPageRenders = Number(htmlValue(firstPage.body, "use-cache-route-renders"));
    const entries = (await metadataEntries()).flat() as Array<{
      revalidator?: { args?: unknown[]; id?: unknown };
    }>;
    const cacheFunctionEntry = entries.find(
      (entry) => entry.revalidator?.id === "vinext:cache-function",
    );
    assert.ok(cacheFunctionEntry);
    const serializedInvocation = cacheFunctionEntry.revalidator?.args?.[1];
    assert.ok(typeof serializedInvocation === "string");
    const invocation = JSON.parse(serializedInvocation) as { referenceId?: unknown };
    assert.ok(typeof invocation.referenceId === "string");
    assert.match(invocation.referenceId, /^[0-9a-f]{12}#\$\$vinext_cache_[0-9a-f]{64}$/);

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    const staleRoute = await cacheStatus("/api/now");
    const stalePage = await cacheStatus("/use-cache");
    const staleData = htmlValue(stalePage.body, "use-cache-value");
    const stalePageRenders = Number(htmlValue(stalePage.body, "use-cache-route-renders"));
    assert.equal(JSON.parse(staleRoute.body).renderId, firstRouteId);
    assert.equal(staleData, firstData);
    assert.equal(stalePageRenders, firstPageRenders + 1);

    const { value: freshRoute } = await readUntilRegenerated(
      () => cacheStatus("/api/now"),
      (result) => JSON.parse(result.body).renderId !== firstRouteId,
    );
    // Every read renders the dynamic page; the replay that regenerates the
    // use-cache value calls the cache function without rendering the page.
    const { reads: pageReads, value: freshPage } = await readUntilRegenerated(
      () => cacheStatus("/use-cache"),
      (result) => htmlValue(result.body, "use-cache-value") !== firstData,
    );
    const freshData = htmlValue(freshPage.body, "use-cache-value");
    const freshPageRenders = Number(htmlValue(freshPage.body, "use-cache-route-renders"));
    assert.notEqual(JSON.parse(freshRoute.body).renderId, firstRouteId);
    assert.notEqual(freshData, firstData);
    assert.match(freshData, /^value:/);
    assert.equal(freshPageRenders, stalePageRenders + pageReads);
  }, 15_000);

  test("regenerates a use-cache value keyed by promise params under its original key", async () => {
    const pathname = "/use-cache-params/replayed";
    const first = htmlValue((await cacheStatus(pathname)).body, "use-cache-params-value");
    assert.match(first, /^replayed:/);

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    // The stale read schedules a replay from the encrypted invocation. The
    // replay decodes `params` as a Flight promise; it must still compute the
    // key the original render wrote, or the regenerated value is discarded.
    const stale = htmlValue((await cacheStatus(pathname)).body, "use-cache-params-value");
    assert.equal(stale, first);

    const { value: fresh } = await readUntilRegenerated(
      async () => htmlValue((await cacheStatus(pathname)).body, "use-cache-params-value"),
      (value) => value !== first,
    );
    assert.notEqual(fresh, first);
    assert.match(fresh, /^replayed:/);
  }, 15_000);

  test("serves stale unstable_cache siblings while it refreshes them", async () => {
    const pathname = "/unstable-cache-siblings";
    const read = async () => {
      // A replay that regenerates one sibling must not regenerate the other in
      // the foreground, or each replays the page for the other without end.
      const body = await Promise.race([
        cacheStatus(pathname).then((result) => result.body),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`${pathname} did not respond within 4s`)), 4_000),
        ),
      ]);
      return [htmlValue(body, "sibling-first"), htmlValue(body, "sibling-second")];
    };
    const first = await read();

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    // Like Next.js, unstable_cache without `expire` never hard-expires: past
    // `revalidate` it serves the stale value and refreshes it in the background.
    assert.deepEqual(await read(), first);

    const { value: fresh } = await readUntilRegenerated(
      read,
      (values) => values[0] !== first[0] && values[1] !== first[1],
    );
    assert.notEqual(fresh[0], first[0]);
    assert.notEqual(fresh[1], first[1]);
    assert.match(fresh[0], /^first:/);
    assert.match(fresh[1], /^second:/);
  }, 15_000);

  test("refreshes a stale cached fetch once", async () => {
    const pathname = "/fetch-cache-swr";
    const read = async () => htmlValue((await cacheStatus(pathname)).body, "fetch-cache-value");
    assert.equal(await read(), "upstream:1");

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    // The stale read schedules the Store's page replay, which fetches upstream once.
    // The fetch shim must not refresh the same entry a second time.
    assert.equal(await read(), "upstream:1");
    // Stale reads while the replay runs share its revalidation claim, so they
    // never fetch upstream again.
    const { value: fresh } = await readUntilRegenerated(read, (value) => value !== "upstream:1");
    assert.equal(fresh, "upstream:2");
    assert.equal(upstreamRequests, 2);
  }, 15_000);

  test("keeps the active response when background regeneration becomes non-cacheable", async () => {
    const pathname = `/api/revalidation-policy?key=${crypto.randomUUID()}`;
    const prepared = await request(pathname, { method: "POST" });
    assert.equal(prepared.status, 204);
    const seeded = await request(pathname);
    const seededBody = await seeded.text();
    assert.equal(seeded.headers.get("x-vinext-cache"), "MISS");
    assert.equal(seeded.headers.get("cache-control"), "no-store");
    const hit = await request(pathname);
    assert.equal(hit.headers.get("x-vinext-cache"), "HIT");
    assert.equal(await hit.text(), seededBody);

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    const stale = await request(pathname);
    assert.equal(await stale.text(), seededBody);

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await (await request(pathname)).text(), seededBody);

    const bucket = await miniflare.getR2Bucket("CACHE_BODIES", "cache");
    const objects = await bucket.list();
    assert.equal(objects.objects.length, 1);
    assert.match(objects.objects[0].key, /\/r2-v2\/shards-4\/[0-9a-f]{64}\/active$/);
  });

  test("recomputes expired use-cache values whose getter arguments Flight replays", async () => {
    const pathname = "/use-cache-getter-args";
    const read = async () => {
      const body = await Promise.race([
        cacheStatus(pathname).then((result) => result.body),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`${pathname} did not respond within 4s`)), 4_000),
        ),
      ]);
      return [htmlValue(body, "getter-args-first"), htmlValue(body, "getter-args-second")];
    };
    const first = await read();

    // Flight encodes the getter's value, so both values are stored for a cache function
    // call, not a page replay.
    const replayEntries = async () =>
      ((await metadataEntries()).flat() as StoredResponseEntry[]).filter(
        (entry) =>
          entry.revalidator?.id === "vinext:cache-function" &&
          JSON.stringify(entry).includes(`app${pathname}/page.tsx`),
      );
    for (let attempt = 0; attempt < 50 && (await replayEntries()).length < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal((await replayEntries()).length, 2);

    await new Promise((resolve) => setTimeout(resolve, 2_100));

    // Past `expire` the values are a miss, as in Next.js, and the render recomputes them.
    const recomputed = await read();
    assert.notEqual(recomputed[0], first[0]);
    assert.notEqual(recomputed[1], first[1]);
    assert.match(recomputed[0], /^first:getter-args:/);
    assert.match(recomputed[1], /^second:getter-args:/);
  }, 15_000);

  test("revalidating a tag regenerates a getter-argument value on its next read", async () => {
    const pathname = "/use-cache-getter-args-tagged";
    const value = async () => htmlValue((await cacheStatus(pathname)).body, "getter-args-tagged");
    const before = await value();
    await waitForStoredEntries(
      async () =>
        ((await metadataEntries()).flat() as StoredResponseEntry[]).filter(
          (entry) =>
            entry.revalidator?.id === "vinext:cache-function" &&
            JSON.stringify(entry).includes(`app${pathname}/page.tsx`),
        ),
      1,
    );

    // Like Next.js, revalidating the tag only marks the value stale: its next read still
    // serves it, and the Store calls the cache function in the background to regenerate it.
    const revalidate = await request("/api/revalidate-tag", {
      body: JSON.stringify({ tag: "getter-args-tagged" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(revalidate.status, 200, await revalidate.text());
    assert.equal(await value(), before);
    let regenerated = before;
    for (let attempt = 0; attempt < 40 && regenerated === before; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      regenerated = await value();
    }
    assert.notEqual(regenerated, before);
    assert.match(regenerated, /^getter-args-tagged:/);
  }, 15_000);

  test("never serves a hard-expired use-cache value", async () => {
    const first = htmlValue((await cacheStatus("/use-cache-expired")).body, "expired-cache-value");

    await new Promise((resolve) => setTimeout(resolve, 2_100));

    const regenerated = htmlValue(
      (await cacheStatus("/use-cache-expired")).body,
      "expired-cache-value",
    );
    assert.notEqual(regenerated, first);
  });

  test("revalidatePath invalidates soft-tagged use-cache data", async () => {
    // Mirrors the implicit-tag behavior covered by Next.js in:
    // test/e2e/app-dir/use-cache-swr/use-cache-swr.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-swr/use-cache-swr.test.ts
    const first = htmlValue((await cacheStatus("/use-cache")).body, "use-cache-value");
    const purge = await request("/api/revalidate-path", {
      body: JSON.stringify({ path: "/use-cache" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(purge.status, 200, await purge.text());

    const regenerated = htmlValue((await cacheStatus("/use-cache")).body, "use-cache-value");
    assert.notEqual(regenerated, first);
  });

  test("revalidates tags and purges paths through the unified store", async () => {
    const firstTagged = await cacheStatus("/cached/tagged");
    const firstId = htmlValue(firstTagged.body, "rendered-at");
    await waitForResponseEntries("/cached/tagged", 2);
    const revalidate = await request("/api/revalidate-tag", {
      body: JSON.stringify({ tag: "post:tagged" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(revalidate.status, 200, await revalidate.text());
    // Like Next.js, the next read serves the stale page and regenerates it in the background.
    assert.equal(htmlValue((await cacheStatus("/cached/tagged")).body, "rendered-at"), firstId);
    let refreshedId = firstId;
    for (let attempt = 0; attempt < 40 && refreshedId === firstId; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      refreshedId = htmlValue((await cacheStatus("/cached/tagged")).body, "rendered-at");
    }
    assert.notEqual(refreshedId, firstId);

    const firstPurged = await cacheStatus("/cached/purged");
    const purge = await request("/api/revalidate-path", {
      body: JSON.stringify({ path: "/cached/purged" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(purge.status, 200, await purge.text());
    const afterPurge = await cacheStatus("/cached/purged");
    assert.equal(afterPurge.status, "MISS");
    assert.notEqual(afterPurge.body, firstPurged.body);
  });
});
