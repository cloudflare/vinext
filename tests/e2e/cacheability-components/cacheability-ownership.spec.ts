import { expect, test } from "@playwright/test";
import fs from "node:fs";

const probeHeader = "X-Vinext-Cacheability-Probe";
const secretHeader = "X-Vinext-Prerender-Secret";

function prerenderSecret(): string {
  const manifest = JSON.parse(
    fs.readFileSync(
      "tests/e2e/cacheability-components/fixture/dist/server/vinext-server.json",
      "utf8",
    ),
  ) as { prerenderSecret: string };
  return manifest.prerenderSecret;
}

function cacheabilityResult(body: string): string {
  const match = body.match(/<p>([^<]+)<\/p>/);
  if (!match) throw new Error("response did not contain a cacheability result");
  return match[1];
}

test("preserves Cache Components ownership while probing inside workerd", async ({ request }) => {
  const headers = { [probeHeader]: "1", [secretHeader]: prerenderSecret() };

  // Ported from Next.js: test/e2e/app-dir/use-cache/use-cache.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache/use-cache.test.ts
  const publicProbe = await request.get("/use-cache-public-no-store", { headers });
  await expect(publicProbe.json()).resolves.toMatchObject({
    kind: "app-page",
    pattern: "/use-cache-public-no-store",
    state: "static-candidate",
    status: 200,
    version: 1,
  });
  const publicRuntime = await request.get("/use-cache-public-no-store");
  const publicValue = cacheabilityResult(await publicRuntime.text());
  expect(cacheabilityResult(await (await request.get("/use-cache-public-no-store")).text())).toBe(
    publicValue,
  );

  const directFirst = await request.get("/direct-no-store");
  const directSecond = await request.get("/direct-no-store");
  expect(cacheabilityResult(await directSecond.text())).not.toBe(
    cacheabilityResult(await directFirst.text()),
  );

  // Ported from Next.js: packages/next/src/server/use-cache/use-cache-wrapper.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/use-cache-wrapper.ts
  const privateProbe = await request.get("/use-cache-private", { headers });
  await expect(privateProbe.json()).resolves.toMatchObject({
    kind: "app-page",
    pattern: "/use-cache-private",
    state: "dynamic",
    version: 1,
  });
  const privateRuntime = await request.get("/use-cache-private");
  expect((await privateRuntime.text()).replaceAll("<!-- -->", "")).toContain(
    "owned-by-private-use-cache:probe-catches-0",
  );
  expect(privateRuntime.headers()["cache-control"]).toContain("no-store");
  expect(privateRuntime.headers()["cdn-cache-control"]).toBeUndefined();

  // Like Next.js's Cache Components prerender, `await headers()` never
  // resolves while probing (packages/next/src/server/request/headers.ts,
  // `makeHangingHeaders`), so the probe classifies the route dynamic without
  // reaching the error, which the request render still hits.
  const dynamicErrorProbe = await request.get("/dynamic-error", { headers });
  await expect(dynamicErrorProbe.json()).resolves.toMatchObject({
    kind: "app-page",
    pattern: "/dynamic-error",
    reason: "`headers()` requires request-time execution",
    state: "dynamic",
    version: 1,
  });
  expect((await request.get("/dynamic-error")).status()).toBe(500);

  // Next.js prerenders the whole page, so a request API read in a Suspense
  // child that streams after the shell still makes the route dynamic.
  const lateReadProbe = await request.get("/dynamic-in-suspense", { headers });
  await expect(lateReadProbe.json()).resolves.toMatchObject({
    kind: "app-page",
    pattern: "/dynamic-in-suspense",
    reason: "`headers()` requires request-time execution",
    state: "dynamic",
    version: 1,
  });
  expect(await (await request.get("/dynamic-in-suspense")).text()).toContain("has-user-agent");

  // Next.js buffers a route handler's body inside its prerender
  // (app-route/module.ts), so a request API read in the body still makes the
  // route dynamic.
  const lateRouteProbe = await request.get("/late-route", { headers });
  await expect(lateRouteProbe.json()).resolves.toMatchObject({
    kind: "app-route",
    pattern: "/late-route",
    state: "dynamic",
    version: 1,
  });
  expect(await (await request.get("/late-route")).text()).toBe("start has-user-agent");

  const invalidNestingProbe = await request.get("/use-cache-invalid-nesting", { headers });
  await expect(invalidNestingProbe.json()).resolves.toMatchObject({
    kind: "app-page",
    pattern: "/use-cache-invalid-nesting",
    reason: "route returned HTTP 500",
    state: "probe-failed",
    status: 500,
    version: 1,
  });

  // Ported from Next.js:
  // test/e2e/app-dir/cache-components-errors/use-cache-private.util.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components-errors/use-cache-private.util.ts
  // Seed the physical key used before vinext rejected this invalid nesting.
  // The fixed runtime must not serve private output persisted by an older
  // deployment without ever reaching the new boundary check.
  const seedLegacyPrivateResult = await request.post("/use-cache-private-in-unstable-cache/state");
  expect(seedLegacyPrivateResult.status()).toBe(204);
  const nestedPrivateProbe = await request.get("/use-cache-private-in-unstable-cache", {
    headers,
  });
  await expect(nestedPrivateProbe.json()).resolves.toMatchObject({
    kind: "app-page",
    pattern: "/use-cache-private-in-unstable-cache",
    reason: "route returned HTTP 500",
    state: "probe-failed",
    status: 500,
    version: 1,
  });

  // The first request must not persist a private result in the outer shared
  // cache and let the second request bypass the invalid boundary.
  expect((await request.get("/use-cache-private-in-unstable-cache")).status()).toBe(500);
  expect((await request.get("/use-cache-private-in-unstable-cache")).status()).toBe(500);
  const state = await request.get("/use-cache-private-in-unstable-cache/state");
  await expect(state.json()).resolves.toEqual({ privateExecutions: 0 });
});

// Ported from Next.js: test/e2e/app-dir/cache-components/cache-components.test.ts
// ("should fully prerender pages that use `unstable_noStore()`")
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/cache-components.test.ts
test("keeps a Cache Components page that calls unstable_noStore() static", async ({ request }) => {
  const headers = { [probeHeader]: "1", [secretHeader]: prerenderSecret() };
  const probe = await request.get("/unstable-no-store", { headers });
  await expect(probe.json()).resolves.toMatchObject({
    kind: "app-page",
    pattern: "/unstable-no-store",
    state: "static-candidate",
    status: 200,
    version: 1,
  });

  // The runtime render stays static too, so it gets the same browser policy as
  // the stored /use-cache-public-no-store page instead of a dynamic page's
  // `no-store`. wrangler dev has no Workers Cache, so every request renders.
  const runtime = await request.get("/unstable-no-store");
  expect(runtime.status()).toBe(200);
  expect(runtime.headers()["cache-control"]).toBe("private, max-age=0, must-revalidate");
});
