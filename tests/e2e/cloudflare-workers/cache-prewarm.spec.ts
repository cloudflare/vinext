import { testPagesStoragePolicies } from "../pages-storage-policy";
import { testRouteHandlerStoragePolicies } from "../route-handler-storage-policy";
import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import { waitForStablePromotion } from "./promotion.js";
import { randomUUID } from "node:crypto";

const backend = process.env.VINEXT_E2E_CACHE_BACKEND;
const verificationStartedAt = Date.now();

/** The build this job deployed, to the prewarm Worker and the preview alias. */
function deployedBuild(): { buildId: string; rscBuildId: string } {
  return {
    buildId: fs.readFileSync("examples/response-store-demo/dist/server/BUILD_ID", "utf-8").trim(),
    rscBuildId: fs
      .readFileSync("examples/response-store-demo/dist/server/RSC_BUILD_ID", "utf-8")
      .trim(),
  };
}

// Every deployed test must wait for stable promotion away from the seed Worker.
test.beforeAll(async ({ baseURL, playwright }) => {
  if (!backend || !baseURL?.startsWith("https://")) return;
  test.setTimeout(150_000);
  await waitForStablePromotion({ baseURL, ...deployedBuild(), playwright });
});

// Ported from Next.js custom-cache-control behavior and issue #3538's proxy repro.
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/custom-cache-control/custom-cache-control.test.ts
const browserPolicies = {
  browser: "max-age=10",
  shared: "public, max-age=10, s-maxage=3600, stale-while-revalidate=60",
  independent: "max-age=10, stale-while-revalidate=60",
  private: "private, max-age=10",
  "private-only": "private, max-age=10",
  "no-cache": "public, max-age=10, no-cache",
  "no-store": "no-store",
  "edge-no-store": "public, max-age=10",
  "bot-blocked": "max-age=10",
  proxy: "public, max-age=10",
};
const hasResponseCache = backend === "response-store" || backend === "workers-cache";
const cacheStatusHeader = backend === "workers-cache" ? "cf-cache-status" : "x-vinext-cache";

for (const [policy, expected] of Object.entries(browserPolicies)) {
  test(`preserves Next.js browser cache policy: ${policy}`, async ({ baseURL, request }) => {
    test.skip(!baseURL || !backend, "requires a configured response-store-demo backend");
    if (!baseURL) throw new Error("test requires a base URL");
    const mayStore = !["no-store", "private-only", "edge-no-store", "shared"].includes(policy);
    function expectPolicy(headers: Record<string, string>) {
      expect(headers["cache-control"], JSON.stringify(headers)).toBe(expected);
      if (!mayStore) expect(headers[cacheStatusHeader]).not.toBe("HIT");
      if (hasResponseCache) {
        expect(headers["cloudflare-cdn-cache-control"]).toBeUndefined();
        expect(headers["cdn-cache-control"]).toBeUndefined();
        expect(headers["x-vinext-cloudflare-shared-response-stage"]).toBeUndefined();
      }
    }
    const renderIds: string[] = [];
    for (const method of ["GET", "HEAD"]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await request.fetch(`${baseURL}/api/browser-cache-policy/${policy}`, {
          method,
          headers:
            policy === "private-only" ? { "x-private-visitor": `visitor-${attempt}` } : undefined,
        });
        expect(response.status()).toBe(200);
        if (policy === "private-only")
          expect(response.headers()["x-private-visitor"]).toBe(`visitor-${attempt}`);
        expectPolicy(response.headers());
        if (method === "GET") {
          const body = await response.json();
          expect(body).toMatchObject({ policy, renderId: expect.any(String) });
          renderIds.push(body.renderId);
        }
        await response.dispose();
      }
    }
    if (!mayStore) expect(new Set(renderIds).size).toBe(2);
    if (
      mayStore &&
      hasResponseCache &&
      (backend !== "workers-cache" || baseURL.startsWith("https://"))
    ) {
      let hitHeaders: Record<string, string> = {};
      await expect
        .poll(
          async () => {
            const response = await request.get(`${baseURL}/api/browser-cache-policy/${policy}`);
            hitHeaders = response.headers();
            await response.dispose();
            return hitHeaders[cacheStatusHeader];
          },
          { timeout: 15_000 },
        )
        .toBe("HIT");
      expectPolicy(hitHeaders);
    }
    if (policy === "bot-blocked") {
      // A normal request has populated the shared entry before the bot arrives.
      for (const method of ["GET", "HEAD"]) {
        const response = await request.fetch(`${baseURL}/api/browser-cache-policy/${policy}`, {
          method,
          headers: { "User-Agent": "GPTBot/1.2" },
        });
        expect(response.status()).toBe(403);
        expect(response.headers()[cacheStatusHeader]).not.toBe("HIT");
      }
    }
  });
}

test("browser caches private responses without putting them in the backing store", async ({
  baseURL,
  page,
  request,
}) => {
  test.skip(!baseURL || !backend, "requires a configured response-store-demo backend");
  await page.goto(`${baseURL}/api/browser-cache-policy/private-only`);
  const read = () =>
    page.evaluate(async () => {
      const response = await fetch(location.href);
      return { policy: response.headers.get("cache-control"), body: await response.json() };
    });
  const first = await read();
  const second = await read();
  expect(first.policy).toBe("private, max-age=10");
  expect(second).toEqual(first);
  const direct = await request.get(`${baseURL}/api/browser-cache-policy/private-only`);
  expect(direct.headers()[cacheStatusHeader]).not.toBe("HIT");
  expect((await direct.json()).renderId).not.toBe(first.body.renderId);
});

test("a public Pages API response is never shared across x-api-key callers", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL || !hasResponseCache, "requires a configured response cache backend");
  test.skip(
    backend === "workers-cache" && !baseURL?.startsWith("https://"),
    "Workers Cache storage requires the deployed edge",
  );
  // A keyless entry would serve credentialed callers too, so isolate the URL.
  const url = `${baseURL}/api/credential-echo?run=${randomUUID()}`;
  const read = async (apiKey: string) => {
    const response = await request.get(url, { headers: { "x-api-key": apiKey } });
    expect(response.status()).toBe(200);
    expect(response.headers()[cacheStatusHeader]).not.toBe("HIT");
    expect((await response.json()).credentials["x-api-key"]).toBe(apiKey);
  };
  await read(`first-${randomUUID()}`);
  // A stored first response would reach a later caller once its write lands.
  for (let attempt = 0; attempt < 5; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await read(`second-${randomUUID()}`);
  }
  // The same URL is stored without credentials, so the reads above prove the
  // credential guardrail rather than a route the backend never stores.
  await expect
    .poll(
      async () => {
        const response = await request.get(url);
        const status = response.headers()[cacheStatusHeader];
        expect((await response.json()).credentials["x-api-key"]).toBeNull();
        return status;
      },
      { timeout: 15_000 },
    )
    .toBe("HIT");
});

test("backing store freshness follows its own policy in both directions", async ({
  baseURL,
  request,
}) => {
  test.setTimeout(60_000);
  test.skip(!baseURL || !backend, "requires a configured response-store-demo backend");
  test.skip(
    backend === "workers-cache" && !baseURL?.startsWith("https://"),
    "local workerd has no Workers Cache",
  );
  const read = async (policy: string) => {
    const response = await request.get(`${baseURL}/api/browser-cache-policy/${policy}`);
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe(
      policy === "short-browser" ? "max-age=1" : "max-age=3600",
    );
    return { body: await response.json(), cache: response.headers()[cacheStatusHeader] };
  };
  let first = await read("short-browser");
  if (hasResponseCache) {
    await expect
      .poll(
        async () => {
          first = await read("short-browser");
          return first.cache;
        },
        { timeout: 15_000 },
      )
      .toBe("HIT");
  }
  const shortStore = await read("short-store");
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  const later = await read("short-browser");
  if (hasResponseCache) {
    expect(later.cache).toBe("HIT");
    expect(later.body.renderId).toBe(first.body.renderId);
  } else {
    expect(later.body.renderId).not.toBe(first.body.renderId);
  }
  await expect
    .poll(async () => (await read("short-store")).body.renderId, { timeout: 15_000 })
    .not.toBe(shortStore.body.renderId);
});

for (const policy of ["middleware", "config"]) {
  test(`preserves browser cache policy across ${policy} routing`, async ({ baseURL, request }) => {
    test.skip(!baseURL || !backend, "requires a configured response-store-demo backend");
    // The first request deliberately does not match the conditional config rule.
    // The app owns its explicit browser policy; each network request still runs routing.
    for (const visitor of ["anonymous", "config-a", "config-b"]) {
      const response = await request.get(`${baseURL}/api/browser-cache-policy/${policy}`, {
        headers: { "x-test-visitor-id": visitor, "x-test-config-visitor": visitor },
      });
      expect(response.status()).toBe(200);
      expect(response.headers()["cache-control"]).toBe("max-age=10");
      const header =
        policy === "middleware" ? "x-workers-cache-visitor" : "x-workers-config-visitor";
      expect(response.headers()[header]).toBe(
        policy === "config" && visitor === "anonymous" ? undefined : visitor,
      );
      expect(await response.json()).toMatchObject({ policy });
      await response.dispose();
    }
  });
}

test("deployment pre-warming and force-dynamic bypass work with the configured cache", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  if (!baseURL) throw new Error("deployed test requires a base URL");
  test.setTimeout(90_000);

  const rscBuildId = fs
    .readFileSync("examples/response-store-demo/dist/server/RSC_BUILD_ID", "utf-8")
    .trim();

  const warmed = await request.get(`${baseURL}/cached/intro`, {
    headers: { accept: "text/html" },
  });
  const warmedHeaders = warmed.headers();
  expect(warmed.ok(), JSON.stringify(warmedHeaders)).toBe(true);
  if (backend === "workers-cache") {
    expect(["HIT", "MISS", "UPDATING"], JSON.stringify(warmedHeaders)).toContain(
      warmedHeaders["cf-cache-status"],
    );
  } else {
    // The stability gate exceeds this page's 60-second ISR freshness.
    // Stale reuse is valid; its 300-second data entry must still predate verification.
    expect(
      backend === "kv" ? ["HIT", "STALE"] : ["HIT", "UPDATING"],
      JSON.stringify(warmedHeaders),
    ).toContain(warmedHeaders["x-vinext-cache"]);
  }
  const warmedBody = await warmed.text();
  const warmedDataId = /data-cache-id[^>]*>([^<]+)</.exec(warmedBody)?.[1];
  expect(warmedDataId).toBeTruthy();
  const cachedAt = Number(/data-cache-created-at[^>]*>([^<]+)</.exec(warmedBody)?.[1]);
  expect(cachedAt).toBeLessThan(verificationStartedAt + 1_000);

  if (backend === "workers-cache" && warmedHeaders["cf-cache-status"] === "MISS") {
    const reused = await request.get(`${baseURL}/cached/intro`, {
      headers: { accept: "text/html" },
    });
    expect(reused.headers()["cf-cache-status"], JSON.stringify(reused.headers())).toBe("HIT");
    await reused.dispose();
  }

  // This route is explicitly no-store, so neither response-cache implementation
  // can satisfy it. It calls the same cached function as the page and therefore
  // proves that deployment warmup populated the configured data adapter.
  const probe = await request.get(
    `${baseURL}/api/cache-prewarm-probe/intro?cache-e2e=${randomUUID()}`,
  );
  const probeHeaders = probe.headers();
  expect(probe.ok(), JSON.stringify(probeHeaders)).toBe(true);
  expect(probeHeaders["x-vinext-build-id"]).toBe(rscBuildId);
  expect(probeHeaders["cache-control"]).toContain("no-store");
  const probeBody = (await probe.json()) as { cacheId: string; cachedAt: number; slug: string };
  expect(probeBody).toEqual({
    cacheId: warmedDataId,
    cachedAt,
    slug: "intro",
  });

  const dynamicUrl = `${baseURL}/force-dynamic?cache-e2e=${randomUUID()}`;
  const firstDynamic = await request.get(dynamicUrl);
  const secondDynamic = await request.get(dynamicUrl);
  const firstDynamicHeaders = firstDynamic.headers();
  const secondDynamicHeaders = secondDynamic.headers();
  expect(firstDynamic.ok(), JSON.stringify(firstDynamicHeaders)).toBe(true);
  expect(secondDynamic.ok(), JSON.stringify(secondDynamicHeaders)).toBe(true);
  expect(firstDynamicHeaders["cache-control"]).toContain("no-store");
  expect(secondDynamicHeaders["cache-control"]).toContain("no-store");
  expect(firstDynamicHeaders["x-vinext-cache"]).not.toBe("HIT");
  expect(secondDynamicHeaders["x-vinext-cache"]).not.toBe("HIT");
  expect(firstDynamicHeaders["cf-cache-status"]).not.toBe("HIT");
  expect(secondDynamicHeaders["cf-cache-status"]).not.toBe("HIT");
  const renderId = /force-dynamic-render-id[^>]*>([^<]+)</.exec(await firstDynamic.text())?.[1];
  const nextRenderId = /force-dynamic-render-id[^>]*>([^<]+)</.exec(
    await secondDynamic.text(),
  )?.[1];
  expect(renderId).toBeTruthy();
  expect(nextRenderId).toBeTruthy();
  expect(nextRenderId).not.toBe(renderId);
});

test("a dynamic-segment route without generateStaticParams is never cached", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  if (!baseURL) throw new Error("deployed test requires a base URL");

  // Next.js renders this route per request even though it sets `revalidate`.
  const url = `${baseURL}/dynamic-segment/${randomUUID()}`;
  const renderIds: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request.get(url);
    const headers = response.headers();
    expect(response.ok(), JSON.stringify({ backend, headers })).toBe(true);
    // Workers Cache admission rewrites a denied response to its own no-store
    // policy, so only the no-store directive is common to every backend.
    expect(headers["cache-control"]).toContain("no-store");
    expect(headers["x-vinext-cache"]).not.toBe("HIT");
    expect(headers["cf-cache-status"]).not.toBe("HIT");
    const renderId = /dynamic-segment-render-id[^>]*>([^<]+)</.exec(await response.text())?.[1];
    expect(renderId).toBeTruthy();
    renderIds.push(renderId!);
  }
  expect(renderIds[1]).not.toBe(renderIds[0]);
});

// The request stage applies a next.config `Vary` above the shared response
// entry, so a page that reads cookies() under a public config policy must not
// be stored: one session's page would otherwise reach every other session.
test("a next.config public policy with Vary: Cookie keeps each session's page private", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  if (!baseURL) throw new Error("deployed test requires a base URL");

  test.setTimeout(90_000);

  const url = `${baseURL}/vary-cookie?case=${randomUUID()}`;
  const renderIds = new Set<string>();
  const expectPrivateRender = async (session?: string) => {
    const response = await request.get(url, {
      headers: { accept: "text/html", ...(session ? { cookie: `session=${session}` } : {}) },
    });
    const headers = response.headers();
    const trace = JSON.stringify({ backend, session, headers });
    expect(response.ok(), trace).toBe(true);
    expect(headers["x-vinext-cache"], trace).not.toBe("HIT");
    expect(headers["cf-cache-status"], trace).not.toBe("HIT");
    expect(headers.vary?.toLowerCase().split(/,\s*/), trace).toContain("cookie");
    const body = await response.text();
    expect(/data-vary-cookie-viewer="([^"]*)"/.exec(body)?.[1], trace).toBe(session ?? "anonymous");
    const renderId = /data-render-id="([^"]*)"/.exec(body)?.[1];
    expect(renderId, trace).toBeTruthy();
    expect(renderIds.has(renderId!), trace).toBe(false);
    renderIds.add(renderId!);
  };

  for (const session of ["alice", "alice", "bob", undefined]) await expectPrivateRender(session);
  // Backends publish a completed response in waitUntil, which may run up to
  // 30 seconds after the response returns, so keep probing other sessions
  // past that window, in which a wrongly stored entry would appear.
  for (let attempt = 0; attempt < 16; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await expectPrivateRender(attempt % 2 === 0 ? `visitor-${attempt}` : undefined);
  }
});

test("a static page with no revalidate source is served from the configured cache", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  if (!baseURL) throw new Error("deployed test requires a base URL");
  test.setTimeout(60_000);

  // Next.js defaults a static page to `revalidate = false`. The deploy may have
  // warmed it already, so wait for two consecutive responses from one render.
  const renderIds: string[] = [];
  await expect
    .poll(
      async () => {
        const response = await request.get(`${baseURL}/static-default`);
        expect(response.ok(), JSON.stringify({ backend, headers: response.headers() })).toBe(true);
        const renderId = /static-default-render-id[^>]*>([^<]+)</.exec(await response.text())?.[1];
        expect(renderId).toBeTruthy();
        renderIds.push(renderId!);
        return renderIds.length > 1 && renderIds.at(-1) === renderIds.at(-2);
      },
      { intervals: [1_000], timeout: 45_000 },
    )
    .toBe(true);
});

// Ported from Next.js revalidateTag(tag, profile) semantics, as in
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-swr/use-cache-swr.test.ts
test("revalidateTag with a cacheLife profile serves the stale value while it regenerates", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  // Workers Cache revalidates through the edge purge API, whose rate limit is
  // shared with production, so deployed E2Es never call it.
  test.skip(backend === "workers-cache", "Workers Cache revalidation purges the edge");
  if (!baseURL) throw new Error("deployed test requires a base URL");
  // For the same reason the PR's Response Store service runs with
  // WORKERS_RESPONSE_STORE_E2E_EDGE_PURGE_MODE=disabled, so its edge keeps
  // serving the stored value until its max-age ends, which is the entry's
  // revalidate time. There the page keeps the one-minute profile, so the edge
  // copy goes stale within the test, and the Response Store then serves the
  // old value stale while it regenerates the new one.
  const short = backend === "response-store";
  test.setTimeout(270_000);

  // Each attempt, a retry included, reads a cache entry and tag of its own, so
  // no revalidation or regeneration left by an earlier attempt can touch them.
  const run = randomUUID();
  const tag = `getter-args-tagged:${run}`;
  const read = async () => {
    const response = await request.get(
      `${baseURL}/use-cache-getter-args-tagged?run=${run}${short ? "&short=1" : ""}`,
    );
    const headers = response.headers();
    expect(response.ok(), JSON.stringify({ backend, headers })).toBe(true);
    const match =
      /data-testid="getter-args-tagged" data-produced-at="(\d+)" data-requested-at="(\d+)" data-produced-here="(true|false)">([^<]+)</.exec(
        await response.text(),
      );
    expect(match?.[4], JSON.stringify({ backend, headers })).toMatch(new RegExp(`^${tag}:`));
    const producedAt = Number(match![1]);
    const requestedAt = Number(match![2]);
    // Both times come from the server, so the age needs no client clock. It is
    // negative for a value this request produced.
    return {
      value: match![4],
      producedAt,
      requestedAt,
      age: requestedAt - producedAt,
      producedHere: match![3] === "true",
      headers,
    };
  };
  const reads: Awaited<ReturnType<typeof read>>[] = [];
  const trace = () => JSON.stringify({ backend, reads: reads.slice(-6) });

  // Wait until the value is stored and served. The entry is new, so the first
  // read stores it, but the write takes time to show up: on KV a colo caches
  // the first read's miss for up to 60 seconds. Until then every read renders
  // and stores a value of its own. Three equal reads of a fresh value mean it
  // is settled: a fresh read regenerates nothing.
  await expect
    .poll(
      async () => {
        reads.push(await read());
        const recent = reads.slice(-3);
        return (
          recent.length === 3 &&
          recent.every((entry) => entry.value === recent[0].value && entry.age < 30_000)
        );
      },
      { intervals: [1_000], timeout: 75_000 },
    )
    .toBe(true);
  const settled = reads.at(-1)!;
  const before = settled.value;

  // The demo route revalidates with the "default" profile, so the next read
  // still serves the stale value and the backend regenerates it.
  const revalidate = await request.post(`${baseURL}/api/revalidate-tag`, {
    data: { tag },
  });
  expect(revalidate.ok(), await revalidate.text()).toBe(true);
  const revalidated = reads.length;
  reads.push(await read());
  expect(reads.at(-1)!.value, trace()).toBe(before);

  // That read alone can't show the revalidation was seen: on KV the warm-up
  // reads cached the tag's absent marker in this colo for up to 60 seconds, and
  // the entry for as long, so a read that never saw the marker returns the same
  // value. Keep reading until the value changes: up to a minute for the colo to
  // see the marker, and up to another for it to see the regenerated entry. On
  // the Response Store, up to a minute for the edge copy to go stale.
  await expect
    .poll(
      async () => {
        reads.push(await read());
        return reads.at(-1)!.value;
      },
      { intervals: [1_000], timeout: 150_000 },
    )
    .not.toBe(before);
  // On KV the value stays fresh for five minutes, so only the revalidated tag
  // can have made it stale. The first new value proves a read found the old
  // value stale and served it: it was produced after the warm-up, and not by the read
  // that first returned it, so in the background of an earlier read, which
  // returned the old value. A read that treated the tag as expired would block
  // on the regeneration and return a value it produced itself. The page tells
  // which request produced it, so a regeneration still running when that read
  // starts doesn't matter.
  const regenerated = reads.slice(revalidated).find((entry) => entry.value !== before)!;
  expect(regenerated.producedAt, trace()).toBeGreaterThan(settled.requestedAt);
  expect(regenerated.producedHere, trace()).toBe(false);
});

test("useSearchParams() inside Suspense keeps the query out of a static page", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  if (!baseURL) throw new Error("deployed test requires a base URL");

  const query = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request.get(`${baseURL}/search-params/suspense?q=${query}`);
    const body = await response.text();
    expect(response.ok(), JSON.stringify({ backend, headers: response.headers() })).toBe(true);
    // The server renders the fallback, and the browser reads the query.
    expect(body).toContain('data-testid="search-fallback"');
    expect(body).not.toContain(query);
  }
});

test("useSearchParams() outside Suspense fails an on-demand static path", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  if (!baseURL) throw new Error("deployed test requires a base URL");

  const url = `${baseURL}/search-params/unwrapped/${randomUUID()}?q=${randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request.get(url);
    await response.dispose();
    expect(response.status(), JSON.stringify({ backend, headers: response.headers() })).toBe(500);
  }
});

test("useSearchParams() server-renders the real query once the page is dynamic", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  if (!baseURL) throw new Error("deployed test requires a base URL");

  const query = randomUUID();
  const response = await request.get(`${baseURL}/search-params/dynamic?q=${query}`);
  const headers = response.headers();
  expect(response.ok(), JSON.stringify({ backend, headers })).toBe(true);
  expect(/search-value[^>]*>([^<]+)</.exec(await response.text())?.[1]).toBe(query);
  expect(headers["x-vinext-cache"]).not.toBe("HIT");
  expect(headers["cf-cache-status"]).not.toBe("HIT");
});

test("a query-bearing miss stores nothing of its query for a query-free visitor", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  test.skip(
    backend === "workers-cache",
    "the edge admits Workers Cache entries; its cross-query test covers what it stores",
  );
  if (!baseURL) throw new Error("deployed test requires a base URL");
  test.setTimeout(90_000);

  // Next.js keeps the request's query out of a static page's HTML, including
  // its navigation payload, so the one stored entry serves every query. The
  // on-demand path starts cold and every request carries a token no earlier
  // request used, so only a query-bearing render can be the HIT.
  const path = `/cached/${randomUUID()}`;
  const secrets: string[] = [];
  const expectNoSecrets = (body: string, trace: string) => {
    for (const secret of secrets) expect(body, trace).not.toContain(secret);
  };
  await expect
    .poll(
      async () => {
        const secret = randomUUID();
        secrets.push(secret);
        const response = await request.get(`${baseURL}${path}?token=${secret}`);
        const headers = response.headers();
        const trace = JSON.stringify({ backend, headers });
        expect(response.ok(), trace).toBe(true);
        expectNoSecrets(await response.text(), trace);
        return headers[cacheStatusHeader];
      },
      // KV caches the miss's "not found" read in its location for up to 60s.
      { intervals: [1_000], timeout: 75_000 },
    )
    .toBe("HIT");

  // A query-free visitor gets that entry.
  const visitor = await request.get(`${baseURL}${path}`);
  const headers = visitor.headers();
  const trace = JSON.stringify({ backend, headers });
  expect(headers[cacheStatusHeader], trace).toBe("HIT");
  expectNoSecrets(await visitor.text(), trace);
});

test("Workers Cache serves every query of a static page from one entry", async ({
  baseURL,
  request,
}) => {
  test.skip(!baseURL?.startsWith("https://"), "requires a deployed Cloudflare Worker");
  test.skip(backend !== "workers-cache", "the query-free dispatch is specific to Workers Cache");
  if (!baseURL) throw new Error("deployed test requires a base URL");
  test.setTimeout(180_000);

  // Next.js serves a static page's one render for any query. Each request
  // carries a query no earlier request used, so only an entry shared across
  // queries can report a HIT with the previous response's render. No query
  // ever reaches the shared render.
  const expectSharedAcrossQueries = async (
    label: string,
    urlFor: (query: string) => string,
    headers: Record<string, string>,
    content: string,
    renderOf: (body: string) => string | undefined,
  ) => {
    const queries: string[] = [];
    let previousRender: string | undefined;
    await expect
      .poll(
        async () => {
          const query = randomUUID();
          queries.push(query);
          const response = await request.get(urlFor(query), { headers });
          const responseHeaders = response.headers();
          const trace = JSON.stringify({ label, headers: responseHeaders });
          expect(response.ok(), trace).toBe(true);
          const body = await response.text();
          expect(body, trace).toContain(content);
          for (const sent of queries) expect(body, trace).not.toContain(sent);
          const render = renderOf(body);
          expect(render, trace).toBeTruthy();
          const shared = responseHeaders["cf-cache-status"] === "HIT" && render === previousRender;
          previousRender = render;
          return shared;
        },
        { intervals: [1_000], timeout: 45_000 },
      )
      .toBe(true);
  };

  await expectSharedAcrossQueries(
    "HTML",
    (query) => `${baseURL}/cached/featured?q=${query}`,
    { accept: "text/html" },
    "Post: featured",
    (body) => /data-render-id-tag[^>]*>([^<]+)</.exec(body)?.[1],
  );
  // The canonical navigation RSC request: no router-state headers, so its
  // validated `_rsc` value is empty.
  await expectSharedAcrossQueries(
    "RSC navigation",
    (query) => `${baseURL}/cached/featured?q=${query}&_rsc`,
    { accept: "text/x-component", rsc: "1" },
    "Post: featured",
    // A HIT returns the stored payload byte for byte.
    (body) => body,
  );
  // A static page that reads useSearchParams() inside Suspense: Next.js
  // prerenders it once with the fallback, and the browser reads the query.
  await expectSharedAcrossQueries(
    "HTML with useSearchParams() inside Suspense",
    (query) => `${baseURL}/search-params/suspense?q=${query}`,
    { accept: "text/html" },
    'data-testid="search-fallback"',
    (body) => /search-suspense-render-id[^>]*>([^<]+)</.exec(body)?.[1],
  );
});

// Next.js keys its response cache by pathname, so every host an app serves
// shares one entry, and Workers Cache leaves the host out of its key:
// https://developers.cloudflare.com/workers/cache/cache-keys/
// A preview alias and a Version URL are two hosts of one uploaded version:
// https://developers.cloudflare.com/workers/configuration/previews/
// A Version URL is not compared with production traffic: on a deployed Worker
// it never reached the entries production requests filled, which those docs
// leave unspecified.
const previewAliasURL = process.env.VINEXT_E2E_PREVIEW_ALIAS_URL;
const previewAlias = process.env.VINEXT_E2E_PREVIEW_ALIAS;

test("Workers Cache shares one entry across the hosts of a deployed Worker", async ({
  playwright,
  request,
}) => {
  test.skip(backend !== "workers-cache", "the preview URL host is specific to Workers Cache");
  test.skip(!previewAliasURL || !previewAlias, "requires a preview alias of a deployed Worker");
  test.setTimeout(360_000);
  const baseURL = previewAliasURL!;

  // Every push and re-run of a PR uploads a new version under the same alias,
  // and Workers Cache keys an entry by Worker version. A request the alias
  // still routes to an earlier version can hit that version's entry, such as
  // a static page's query-free one, which the version read below never sees.
  await waitForStablePromotion({ baseURL, ...deployedBuild(), playwright });

  const versionResponse = await request.get(`${baseURL}/api/worker-version`);
  expect(versionResponse.ok()).toBe(true);
  const { id } = (await versionResponse.json()) as { id: string | null };
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const aliasHost = new URL(baseURL).hostname;
  expect(aliasHost.startsWith(`${previewAlias}-`)).toBe(true);
  const previewURL = `https://${id!.slice(0, 8)}${aliasHost.slice(previewAlias!.length)}`;

  // Only an entry shared across hosts gives the Version URL a HIT carrying
  // the render the alias was served. Each data center has its own lower-tier
  // cache and consults one upper tier on a miss, so the alias is a HIT, its
  // render stored, before the Version URL first asks for it:
  // https://developers.cloudflare.com/workers/cache/
  // Each run asks for new entries where the query is part of the key, never
  // ones an earlier job or retry filled.
  const attempt = `?attempt=${randomUUID()}`;
  for (const [pathname, renderOf] of [
    ["/static-default", (body: string) => /static-default-render-id[^>]*>([^<]+)</.exec(body)?.[1]],
    [
      "/host-shared-static",
      (body: string) => /data-testid="render-id"[^>]*>([^<]+)</.exec(body)?.[1],
    ],
    ["/api/host-shared", (body: string) => (JSON.parse(body) as { renderId?: string }).renderId],
  ] as const) {
    let filledRender: string | undefined;
    await expect
      .poll(
        async () => {
          const filled = await request.get(`${baseURL}${pathname}${attempt}`);
          expect(filled.ok(), pathname).toBe(true);
          filledRender = renderOf(await filled.text());
          return filled.headers()["cf-cache-status"];
        },
        { intervals: [1_000], timeout: 45_000 },
      )
      .toBe("HIT");
    expect(filledRender, pathname).toBeTruthy();
    // The first request answers: a later one could hit an entry the Version
    // URL filled itself.
    const other = await request.get(`${previewURL}${pathname}${attempt}`);
    const otherRender = other.ok() ? renderOf(await other.text()) : undefined;
    expect({
      pathname,
      otherStatus: other.status(),
      otherCacheStatus: other.headers()["cf-cache-status"],
      sameRender: otherRender === filledRender,
    }).toEqual({ pathname, otherStatus: 200, otherCacheStatus: "HIT", sameRender: true });
  }

  // A page whose getInitialProps runs renders per request, as in Next.js, so
  // a CDN policy stores it per host and each host hits its own entry.
  for (const origin of [baseURL, previewURL]) {
    await expect
      .poll(
        async () => {
          const response = await request.get(`${origin}/host-echo-initial`);
          expect(response.ok()).toBe(true);
          expect(await response.text()).toContain(`>${new URL(origin).host}</output>`);
          return response.headers()["cf-cache-status"];
        },
        { intervals: [1_000], timeout: 45_000 },
      )
      .toBe("HIT");
  }
});

if (backend) {
  testRouteHandlerStoragePolicies();
  testPagesStoragePolicies();
}

const RSC_HEADERS = { accept: "text/x-component", rsc: "1" };

/** The render id a page's document or RSC payload carries. */
function cachedPageRenderId(body: string): string {
  const renderId = /data-render-id\W+([0-9a-f]{8}-[0-9a-f-]{27})/.exec(body)?.[1];
  expect(renderId).toBeTruthy();
  return renderId!;
}

/**
 * Workers Cache renders a page's other part in the background, and stores it
 * once its body has been read. A request for that part before then would
 * render and store it itself, so wait once instead of polling.
 */
function waitForOtherPagePart(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5_000));
}

for (const [first, other] of [
  ["document", "RSC payload"],
  ["RSC payload", "document"],
] as const) {
  test(`Workers Cache stores a page's ${other} when its ${first} misses`, async ({
    baseURL,
    request,
  }) => {
    test.skip(
      backend !== "workers-cache" || !baseURL?.startsWith("https://"),
      "requires a deployed Workers Cache backend",
    );
    const path = `${baseURL}/cached/parts-${randomUUID()}`;
    const read = (part: "document" | "RSC payload") =>
      part === "document"
        ? request.get(path, { headers: { accept: "text/html" } })
        : request.get(`${path}?_rsc`, { headers: RSC_HEADERS });

    const miss = await read(first);
    expect(miss.ok(), JSON.stringify(miss.headers())).toBe(true);
    expect(miss.headers()["cf-cache-status"]).toBe("MISS");
    await miss.dispose();

    await waitForOtherPagePart();
    const hit = await read(other);
    expect(hit.ok(), JSON.stringify(hit.headers())).toBe(true);
    expect(hit.headers()["cf-cache-status"], JSON.stringify(hit.headers())).toBe("HIT");
    cachedPageRenderId(await hit.text());
  });
}

/** Waits for the Link prefetch of `path` in `renderMode` from the page. */
function waitForPrefetch(page: Page, renderMode: string, pathAndSearch: string) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    url.searchParams.delete("_rsc");
    return (
      response.request().headers()["x-vinext-rsc-render-mode"] === renderMode &&
      url.pathname + url.search === pathAndSearch
    );
  });
}

/** The render id in a /prefetch-shells target's RSC payload. */
function prefetchTargetRenderId(body: string): string | undefined {
  return /"render-id","children":"([^"]+)"/.exec(body)?.[1];
}

// Issue #4496: a static page with no loading boundary needs no layout for its
// loading shell. Without PPR, Next.js sends only the router state there.
test("prefetches only the route tree for a static page's loading shell", async ({
  baseURL,
  page,
}) => {
  test.skip(!baseURL || !backend, "requires a configured response-store-demo backend");
  const shell = waitForPrefetch(page, "prefetch-loading-shell", "/prefetch-shells/route-tree");
  await page.goto(`${baseURL}/prefetch-shells`);
  const response = await shell;
  expect(response.status()).toBe(200);
  const body = await response.text();
  expect(body).toContain("route:/prefetch-shells/route-tree");
  // The root layout's nav, and the page itself.
  expect(body).not.toContain("Demo deployments");
  expect(prefetchTargetRenderId(body)).toBeUndefined();
});

// Issue #4637: without PPR, Next.js's automatic prefetch never renders a page
// that may read searchParams (walkTreeWithFlightRouterState()). A search-param
// prefetch of a static page with no loading boundary is its route tree,
// whatever the query.
test("prefetches only the route tree for a static page's search-param prefetches", async ({
  baseURL,
  page,
}) => {
  test.skip(!baseURL || !backend, "requires a configured response-store-demo backend");
  const prefetches = [1, 2].map((tab) =>
    waitForPrefetch(page, "prefetch-loading-shell", `/prefetch-shells/search-params?tab=${tab}`),
  );
  await page.goto(`${baseURL}/prefetch-shells`);
  for (const response of await Promise.all(prefetches)) {
    expect(response.status(), response.url()).toBe(200);
    const body = await response.text();
    expect(body).toContain("route:/prefetch-shells/search-params");
    expect(body).not.toContain("Demo deployments");
    expect(prefetchTargetRenderId(body)).toBeUndefined();
  }
});
