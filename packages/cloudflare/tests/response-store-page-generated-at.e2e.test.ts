// A page is stored after its response is sent, in waitUntil, so a tag can be
// invalidated after the render read its data but before the write lands. Like
// Next.js, the page from before the invalidation must not be served fresh
// after it. Next.js closes this window by storing a missed page before it
// answers the request (response-cache/index.ts awaits incrementalCache.set()
// in revalidate()); the adapter streams the response first, so its page writes
// are dated from the render's start and the Store publishes them stale.
//
// The Store service below holds page writes while the test asks it to,
// standing in for a slow waitUntil, so the ordering is deterministic.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { Miniflare, type MiniflareOptions } from "miniflare";
import { afterEach, beforeEach, describe, test } from "vite-plus/test";

const root = path.resolve(import.meta.dirname, "../../..");
const appOutput = path.join(root, "examples/response-store-demo/dist/server");
const cacheOutput = path.join(root, "packages/workers-response-store/dist");

let miniflare: Miniflare;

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

// Holds every page write, never a data-cache write, while `held` is set.
const heldPageWrites = `
  import { ResponseStoreService, CacheMetadata, ResponseStoreBinding } from "./service.js";
  export { CacheMetadata, ResponseStoreBinding };
  // A flag polled with timers: workerd cancels a promise resolved from another
  // request's context.
  let held = false;
  let heldWrites = 0;
  let completedWrites = 0;
  export class HeldPageWrites extends ResponseStoreService {
    async put(request, response, options, invocation) {
      if (new URL(request.url).hostname === "vinext-data-cache.invalid") {
        return super.put(request, response, options, invocation);
      }
      // Buffer the body so the page's own response isn't held back.
      const body = await response.arrayBuffer();
      if (held) {
        heldWrites++;
        while (held) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      try {
        return await super.put(request, new Response(body, response), options, invocation);
      } finally {
        completedWrites++;
      }
    }
  }
  export default {
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/hold") held = true;
      if (pathname === "/release") held = false;
      return Response.json({ completedWrites, heldWrites });
    },
  };
`;

beforeEach(async () => {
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
            id: crypto.randomUUID(),
            tag: "test",
            timestamp: new Date().toISOString(),
          },
        },
        modules: await modules(appOutput, "index.js"),
        name: "app",
        serviceBindings: {
          ASSETS: async () => new Response(null, { status: 404 }),
          RESPONSE_STORE: { entrypoint: "HeldPageWrites", name: "cache" },
        },
      },
      {
        ...compatibility,
        durableObjects: { CACHE_METADATA: { className: "CacheMetadata", useSQLite: true } },
        modules: [
          { contents: heldPageWrites, path: "held.js", type: "ESModule" },
          ...(await modules(cacheOutput, "service.js")),
        ],
        name: "cache",
        r2Buckets: { CACHE_BODIES: crypto.randomUUID() },
      },
    ],
  } satisfies MiniflareOptions);
});

afterEach(async () => {
  await miniflare.dispose();
});

async function store(command: "hold" | "release" | "state") {
  const worker = await miniflare.getWorker("cache");
  const response = await worker.fetch(`https://cache.test/${command}`);
  return (await response.json()) as { completedWrites: number; heldWrites: number };
}

async function waitFor(check: () => Promise<boolean>, what: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function readHtml(pathname: string, headers?: Record<string, string>) {
  const response = await miniflare.dispatchFetch(`https://app.test${pathname}`, { headers });
  assert.equal(response.status, 200);
  const id = (await response.text()).match(/data-render-id="([^"]+)"/)?.[1];
  assert.ok(id, "missing data-render-id");
  return { id, status: response.headers.get("x-vinext-cache") };
}

async function readRsc(pathname: string) {
  const response = await miniflare.dispatchFetch(`https://app.test${pathname}?_rsc`, {
    headers: { Accept: "text/x-component", RSC: "1" },
  });
  assert.equal(response.status, 200);
  const id = (await response.text()).match(/"data-render-id":"([^"]+)"/)?.[1];
  assert.ok(id, "missing data-render-id");
  return { id, status: response.headers.get("x-vinext-cache") };
}

async function revalidateTag(tag: string) {
  const response = await miniflare.dispatchFetch("https://app.test/api/revalidate-tag", {
    body: JSON.stringify({ tag }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(response.status, 200, await response.text());
}

type Read = { id: string; status: string | null };

// Reads until the render differs from the stored one, `first`. The render
// from before the invalidation may be served once more, stale, while it
// regenerates; a fresh one is served until its own `revalidate` (60s) ends.
async function assertRegenerated(read: () => Promise<Read>, first: Read, staleId: string) {
  assert.notEqual(first.status, "MISS", "the held page write was not stored");
  assert.equal(first.id, staleId, "the held page write was not stored");
  let latest = first;
  for (let attempt = 0; attempt < 60 && latest.id === staleId; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    latest = await read();
  }
  assert.notEqual(
    latest.id,
    staleId,
    `the page rendered before revalidateTag() is still served as fresh ` +
      `(x-vinext-cache: ${latest.status}) and was never regenerated`,
  );
}

describe("Response Store page writes and tag invalidation", () => {
  test("a missed page rendered before revalidateTag() is not served fresh after it", async () => {
    const slug = "generated-at-miss";
    const pathname = `/cached/${slug}`;

    // The page misses and is sent; its writes wait, as in a waitUntil that
    // hasn't run yet.
    await store("hold");
    const first = await readHtml(pathname);
    assert.equal(first.status, "MISS");
    await waitFor(async () => (await store("state")).heldWrites > 0, "the page write");

    // The data changes and the tag is revalidated. Nothing is stored yet.
    await revalidateTag(`post:${slug}`);

    // The page's document and RSC payload land after the invalidation.
    await store("release");
    await waitFor(async () => (await store("state")).completedWrites >= 2, "the page writes");

    await assertRegenerated(() => readHtml(pathname), await readHtml(pathname), first.id);
  });

  // A warm-up has no client waiting, so it writes the page before it answers:
  // the inline write, not the deferred admission.
  test("a warm-up rendered before revalidateTag() is not served fresh after it", async () => {
    const slug = "generated-at-warmup";
    const pathname = `/cached/${slug}`;

    // The warm-up renders, and its writes wait. It answers only once they land.
    await store("hold");
    const warmup = readHtml(pathname, { "user-agent": "vinext-cloudflare-cdn-warm" });
    await waitFor(async () => (await store("state")).heldWrites > 0, "the warm-up's page write");

    // The data changes and the tag is revalidated. Nothing is stored yet.
    await revalidateTag(`post:${slug}`);

    // The warm-up's RSC payload and document land after the invalidation.
    await store("release");
    const warmed = await warmup;
    assert.equal(warmed.status, "MISS");
    await waitFor(async () => (await store("state")).completedWrites >= 2, "the page writes");

    await assertRegenerated(() => readHtml(pathname), await readHtml(pathname), warmed.id);
  });

  test("a regeneration's other page part rendered before revalidateTag() is not served fresh after it", async () => {
    const slug = "generated-at-regeneration";
    const pathname = `/cached/${slug}`;

    // Both parts of the page are stored, then go stale.
    const stored = await readHtml(pathname);
    assert.equal(stored.status, "MISS");
    await waitFor(async () => (await store("state")).completedWrites >= 2, "the page writes");
    assert.deepEqual(await readRsc(pathname), { id: stored.id, status: "HIT" });
    await revalidateTag(`post:${slug}`);

    // The stale document regenerates, and the RSC part its render produced
    // waits to be written.
    await store("hold");
    assert.equal((await readHtml(pathname)).id, stored.id);
    await waitFor(async () => (await store("state")).heldWrites > 0, "the RSC part write");

    // The tag is revalidated again, during that regeneration, then the RSC
    // part lands. Only the RSC part is read from here on: a regeneration of
    // the document would rewrite it.
    await revalidateTag(`post:${slug}`);
    const { completedWrites } = await store("release");
    await waitFor(
      async () => (await store("state")).completedWrites > completedWrites,
      "the RSC part write",
    );

    // The first read gets the RSC part the regeneration rendered.
    const regenerated = await readRsc(pathname);
    assert.notEqual(regenerated.id, stored.id, "the regeneration did not store the RSC part");
    await assertRegenerated(() => readRsc(pathname), regenerated, regenerated.id);
  });
});
