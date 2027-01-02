// An ISR page whose Server Component throws after the shell has flushed
// (behind loading.tsx, no error.tsx) must not be stored.
//
// Next.js renders a cache-populating request or a regeneration as a static
// generation (`prerenderToStream`). A captured RSC error there sets the result's
// status to 500, and the response cache never persists it as ISR output, so
// any previous entry stays:
// .nextjs-ref/packages/next/src/server/app-render/app-render.tsx (renderError from digestErrorsMap)
// .nextjs-ref/packages/next/src/build/templates/app-page-runtime.ts ('error' in cacheEntry -> 500, no-store)

import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createRscRequestUrl } from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-isr-post-shell-error");
const CACHE_HANDLER_KEY = Symbol.for("vinext.cacheHandler");
const RSC_REQUEST: RequestInit = { headers: { Accept: "text/x-component", RSC: "1" } };
// Cache writes land after the response body ends, within this window.
const CACHE_WRITE_WINDOW_MS = 2_000;

// The production server runs in this process, so its cache is the memory
// cache handler it registered on globalThis.
function storedKeys(pathname: string): string[] {
  const store: unknown = Reflect.get(Reflect.get(globalThis, CACHE_HANDLER_KEY) ?? {}, "store");
  if (!(store instanceof Map)) throw new Error("Expected the server's memory cache handler");
  return [...store.keys()].filter(
    (key): key is string =>
      typeof key === "string" && (key.endsWith(`:${pathname}`) || key.includes(`:${pathname}:`)),
  );
}

const FAILING_SLUG = Symbol.for("vinext.test.app-isr-post-shell-error.failingSlug");
const FAILING_BOUNDARY = Symbol.for("vinext.test.app-isr-post-shell-error.failingBoundary");
const FAILING_CLIENT_SLUG = Symbol.for("vinext.test.app-isr-post-shell-error.failingClientSlug");
const FAILING_CLIENT_BOUNDARY = Symbol.for(
  "vinext.test.app-isr-post-shell-error.failingClientBoundary",
);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("App Router ISR: Server Component error after the shell flushed", () => {
  let baseUrl = "";
  let server: import("node:http").Server | undefined;

  beforeAll(async () => {
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(FIXTURE_DIR, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 120_000);

  afterAll(() => {
    Reflect.deleteProperty(globalThis, FAILING_SLUG);
    server?.close();
    fs.rmSync(path.join(FIXTURE_DIR, "dist"), { recursive: true, force: true });
  });

  // Control: a page that renders whole is stored and served as a HIT, which
  // shows the route is cache-eligible and storedKeys() reads the server's cache.
  it("stores a page that rendered successfully", async () => {
    const miss = await fetch(`${baseUrl}/posts/ok`);
    expect(await miss.text()).toContain('data-testid="post"');
    await wait(CACHE_WRITE_WINDOW_MS);
    expect(storedKeys("/posts/ok").length).toBeGreaterThan(0);
    const hit = await fetch(`${baseUrl}/posts/ok`);
    await hit.text();
    expect(hit.headers.get("x-vinext-cache")).toBe("HIT");
  });

  it("does not store an HTML render that failed after the shell flushed", async () => {
    const first = await fetch(`${baseUrl}/posts/broken`);
    const firstBody = await first.text();
    // The shell (loading.tsx) flushed before the page threw.
    expect(firstBody).toContain('data-testid="loading"');
    await wait(CACHE_WRITE_WINDOW_MS);

    const later = await fetch(`${baseUrl}/posts/broken`);
    await later.text();
    expect(later.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(storedKeys("/posts/broken")).toEqual([]);
  });

  it("does not store an RSC render that failed after the shell flushed", async () => {
    const rscUrl = await createRscRequestUrl("/posts/broken-rsc", new Headers(RSC_REQUEST.headers));
    const first = await fetch(new URL(rscUrl, baseUrl), RSC_REQUEST);
    expect(first.headers.get("content-type")).toContain("text/x-component");
    await first.text();
    await wait(CACHE_WRITE_WINDOW_MS);

    const later = await fetch(new URL(rscUrl, baseUrl), RSC_REQUEST);
    await later.text();
    expect(later.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(storedKeys("/posts/broken-rsc")).toEqual([]);
  });

  it("keeps the previous entry when a regeneration fails after the shell flushed", async () => {
    const miss = await fetch(`${baseUrl}/regen/flaky`);
    expect(await miss.text()).toContain('data-testid="post"');
    await wait(CACHE_WRITE_WINDOW_MS);
    expect(storedKeys("/regen/flaky").length).toBeGreaterThan(0);

    // The entry is stale (revalidate = 1), so this request is served it and
    // regenerates it in the background, which fails after the shell.
    Reflect.set(globalThis, FAILING_SLUG, "flaky");
    try {
      const stale = await fetch(`${baseUrl}/regen/flaky`);
      expect(stale.headers.get("x-vinext-cache")).toBe("STALE");
      expect(await stale.text()).toContain('data-testid="post"');
      await wait(CACHE_WRITE_WINDOW_MS);

      const later = await fetch(`${baseUrl}/regen/flaky`);
      expect(await later.text()).toContain('data-testid="post"');
    } finally {
      Reflect.deleteProperty(globalThis, FAILING_SLUG);
    }
  });

  // Next.js's static generation also fails on a userland SSR error when no RSC
  // error was reported: app-render.tsx picks the first `response.ssrErrors`
  // entry `isUserLandError` accepts as `renderError`, answers 500 and stores
  // nothing.
  describe("a client component that throws during SSR after the shell", () => {
    it("stores the page when its client component renders whole", async () => {
      const miss = await fetch(`${baseUrl}/client-broken/ok`);
      expect(await miss.text()).toContain('data-testid="post"');
      await wait(CACHE_WRITE_WINDOW_MS);
      expect(storedKeys("/client-broken/ok").length).toBeGreaterThan(0);
    });

    it("does not store an HTML render whose client component failed during SSR", async () => {
      const first = await fetch(`${baseUrl}/client-broken/broken`);
      const firstBody = await first.text();
      expect(firstBody).toContain('data-testid="loading"');
      await wait(CACHE_WRITE_WINDOW_MS);

      expect(storedKeys("/client-broken/broken")).toEqual([]);
      const later = await fetch(`${baseUrl}/client-broken/broken`);
      await later.text();
      expect(later.headers.get("x-vinext-cache")).not.toBe("HIT");
    });

    it("keeps the previous entry when a regeneration's client component fails during SSR", async () => {
      const miss = await fetch(`${baseUrl}/client-broken/flaky`);
      expect(await miss.text()).toContain('data-testid="post"');
      await wait(CACHE_WRITE_WINDOW_MS);
      expect(storedKeys("/client-broken/flaky").length).toBeGreaterThan(0);

      // Past the route's one-second revalidate: served stale, regenerated in
      // the background, where the client component throws during SSR.
      Reflect.set(globalThis, FAILING_CLIENT_SLUG, "flaky");
      try {
        const stale = await fetch(`${baseUrl}/client-broken/flaky`);
        expect(stale.headers.get("x-vinext-cache")).toBe("STALE");
        expect(await stale.text()).toContain('data-testid="post"');
        await wait(CACHE_WRITE_WINDOW_MS);
      } finally {
        Reflect.deleteProperty(globalThis, FAILING_CLIENT_SLUG);
      }
      const later = await fetch(`${baseUrl}/client-broken/flaky`);
      expect(await later.text()).toContain('data-testid="post"');
    }, 15_000);

    // An RSC miss renders the page's document from its payload, to store
    // beside it, so the document's SSR error fails the render too.
    it("does not store an RSC render whose document's client component failed during SSR", async () => {
      const rscUrl = await createRscRequestUrl(
        "/client-broken/broken-rsc",
        new Headers(RSC_REQUEST.headers),
      );
      const first = await fetch(new URL(rscUrl, baseUrl), RSC_REQUEST);
      expect(first.headers.get("content-type")).toContain("text/x-component");
      await first.text();
      await wait(CACHE_WRITE_WINDOW_MS);

      expect(storedKeys("/client-broken/broken-rsc")).toEqual([]);
      const later = await fetch(new URL(rscUrl, baseUrl), RSC_REQUEST);
      await later.text();
      expect(later.headers.get("x-vinext-cache")).not.toBe("HIT");
    });

    // An RSC request with a CSP nonce stores its payload but no document beside
    // it. It still renders the document from the payload for its status, as
    // Next.js renders HTML beside RSC in one static generation, where a
    // userland SSR error fails every output (app-render.tsx,
    // `response.ssrErrors` + `isUserLandError`). So the document's SSR error
    // fails the render, whether or not a Suspense boundary caught notFound().
    describe("an RSC render whose document renders only for its status", () => {
      const nonceRscRequest = async (pathname: string) => {
        const headers = new Headers(RSC_REQUEST.headers);
        headers.set("content-security-policy", "script-src 'nonce-abc'");
        const rscUrl = await createRscRequestUrl(pathname, headers);
        const response = await fetch(new URL(rscUrl, baseUrl), { headers });
        expect(response.headers.get("content-type")).toContain("text/x-component");
        await response.text();
        await wait(CACHE_WRITE_WINDOW_MS);
      };

      it("stores the payload when its client component renders whole", async () => {
        await nonceRscRequest("/client-caught/ok");
        expect(storedKeys("/client-caught/ok").length).toBeGreaterThan(0);
      });

      it("does not store the payload when its client component failed during SSR", async () => {
        await nonceRscRequest("/client-caught/broken");
        expect(storedKeys("/client-caught/broken")).toEqual([]);
      });

      // No special error: nothing else needs the document's shell.
      it("stores the payload of a render without a special error that renders whole", async () => {
        await nonceRscRequest("/client-broken/nonce-ok");
        expect(storedKeys("/client-broken/nonce-ok").length).toBeGreaterThan(0);
      });

      it("does not store the payload of a render without a special error whose client component failed during SSR", async () => {
        await nonceRscRequest("/client-broken/broken-nonce");
        expect(storedKeys("/client-broken/broken-nonce")).toEqual([]);
      });
    });

    // The 404 document renders on its own, and its failure fails the render.
    it("does not store a 404 document whose client component failed during SSR", async () => {
      const stored = await fetch(`${baseUrl}/client-boundary/stored`);
      expect(stored.status).toBe(404);
      expect(await stored.text()).toContain('data-testid="boundary-details"');
      await wait(CACHE_WRITE_WINDOW_MS);
      expect(storedKeys("/client-boundary/stored").length).toBeGreaterThan(0);

      Reflect.set(globalThis, FAILING_CLIENT_BOUNDARY, true);
      try {
        const miss = await fetch(`${baseUrl}/client-boundary/failing`);
        expect(miss.status).toBe(404);
        expect(await miss.text()).toContain('data-testid="boundary-loading"');
        await wait(CACHE_WRITE_WINDOW_MS);
        expect(storedKeys("/client-boundary/failing")).toEqual([]);
      } finally {
        Reflect.deleteProperty(globalThis, FAILING_CLIENT_BOUNDARY);
      }
    });
  });

  // A page's notFound() in its shell answers with its segment's not-found.tsx,
  // rendered on its own. A failure behind that document's Suspense shell fails
  // the render as one in the page's own render does.
  describe("a 404 document whose not-found.tsx fails after its shell", () => {
    it("stores the 404 document when it renders whole", async () => {
      const miss = await fetch(`${baseUrl}/boundary/stored`);
      expect(miss.status).toBe(404);
      expect(await miss.text()).toContain('data-testid="boundary-details"');
      await wait(CACHE_WRITE_WINDOW_MS);
      expect(storedKeys("/boundary/stored").length).toBeGreaterThan(0);
      // No second request: revalidate = 1, so it would regenerate the entry
      // in the background while a later test sets the failure flag.
    });

    it("does not store the 404 document when it failed", async () => {
      Reflect.set(globalThis, FAILING_BOUNDARY, "after-first-render");
      try {
        const miss = await fetch(`${baseUrl}/boundary/failing`);
        expect(miss.status).toBe(404);
        await miss.text();
        await wait(CACHE_WRITE_WINDOW_MS);
        expect(storedKeys("/boundary/failing")).toEqual([]);
        const later = await fetch(`${baseUrl}/boundary/failing`);
        await later.text();
        expect(later.headers.get("x-vinext-cache")).not.toBe("HIT");
      } finally {
        Reflect.deleteProperty(globalThis, FAILING_BOUNDARY);
      }
    });

    it("keeps the previous 404 document when its regeneration fails", async () => {
      const miss = await fetch(`${baseUrl}/boundary/regen`);
      expect(await miss.text()).toContain('data-testid="boundary-details"');
      await wait(CACHE_WRITE_WINDOW_MS);
      expect(storedKeys("/boundary/regen").length).toBeGreaterThan(0);

      // Past the route's one-second revalidate: served stale, regenerated in
      // the background, where the not-found document fails.
      Reflect.set(globalThis, FAILING_BOUNDARY, "after-first-render");
      try {
        await wait(1_100);
        const stale = await fetch(`${baseUrl}/boundary/regen`);
        expect(stale.headers.get("x-vinext-cache")).toBe("STALE");
        await stale.text();
        await wait(CACHE_WRITE_WINDOW_MS);
      } finally {
        Reflect.deleteProperty(globalThis, FAILING_BOUNDARY);
      }
      const later = await fetch(`${baseUrl}/boundary/regen`);
      expect(await later.text()).toContain('data-testid="boundary-details"');
    }, 15_000);
  });
});

// Next.js fails the build on a prerender whose render reported an error
// (app-render.tsx throws `renderError.thrownValue` when
// `isBuildTimePrerendering`), so it writes nothing for the path. vinext's
// prerender answers it as it does a Server Component error before the shell:
// the path is an error result, and no artifact is written.
describe("App Router prerender: Server Component error after the shell flushed", () => {
  let buildDir = "";
  let prerenderDir = "";
  let routes: PrerenderRouteResult[] = [];

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(FIXTURE_DIR);
    const serverDir = path.dirname(rscBundlePath);
    buildDir = path.dirname(serverDir);
    prerenderDir = path.join(serverDir, "prerendered-routes");

    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    // The boundary route's listed path prerenders a 404 document that fails.
    Reflect.set(globalThis, FAILING_BOUNDARY, "after-first-render");
    try {
      ({ routes } = await prerenderApp({
        mode: "default",
        rscBundlePath,
        routes: await appRouter(path.join(FIXTURE_DIR, "app")),
        outDir: prerenderDir,
        manifestDir: serverDir,
        config: await resolveNextConfig({}),
      }));
    } finally {
      Reflect.deleteProperty(globalThis, FAILING_BOUNDARY);
    }
  }, 180_000);

  afterAll(() => {
    if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
  });

  const result = (urlPath: string) =>
    routes.find((route) => "path" in route && route.path === urlPath);

  it("prerenders a listed path that renders whole", () => {
    expect(result("/prerendered/ok")?.status).toBe("rendered");
    expect(fs.readFileSync(path.join(prerenderDir, "prerendered/ok.html"), "utf8")).toContain(
      'data-testid="post"',
    );
  });

  it("writes no artifact for a listed path whose render failed after the shell", () => {
    const pathResults = routes.filter((route) => route.route === "/prerendered/:slug");
    expect(pathResults.map((route) => route.status).sort()).toEqual(["error", "rendered"]);
    expect(
      pathResults.flatMap((route) => ("path" in route && route.path ? [route.path] : [])),
    ).toEqual(["/prerendered/ok"]);
    const written = fs.readdirSync(path.join(prerenderDir, "prerendered"));
    expect(written.filter((file) => file.startsWith("ok."))).not.toEqual([]);
    expect(written.filter((file) => file.startsWith("broken"))).toEqual([]);
  });

  // A special error that rejects the shell is prerendered with its status, but
  // not when another branch's render failed beside it: Next.js's build fails
  // on any error in renderErrorsByDigest.
  it("writes no special-error artifact for a render that also failed elsewhere", () => {
    const pathResults = routes.filter((route) => route.route === "/prerendered-missing/:slug");
    expect(pathResults.map((route) => route.status).sort()).toEqual(["error", "rendered"]);
    const rendered = pathResults.find((route) => route.status === "rendered");
    expect(rendered).toMatchObject({ path: "/prerendered-missing/missing", responseStatus: 404 });
    const written = fs.readdirSync(path.join(prerenderDir, "prerendered-missing"));
    expect(written.filter((file) => file.startsWith("missing."))).not.toEqual([]);
    expect(written.filter((file) => file.startsWith("missing-broken"))).toEqual([]);
  });

  // Next.js's build also fails on a userland SSR error (app-render.tsx's
  // `response.ssrErrors` filtered with `isUserLandError`).
  it("writes no artifact for a listed path whose client component failed during SSR", () => {
    const pathResults = routes.filter((route) => route.route === "/client-broken/:slug");
    expect(pathResults.map((route) => route.status).sort()).toEqual(["error", "rendered"]);
    expect(
      pathResults.flatMap((route) => ("path" in route && route.path ? [route.path] : [])),
    ).toEqual(["/client-broken/prerendered-ok"]);
    const written = fs.readdirSync(path.join(prerenderDir, "client-broken"));
    expect(written.filter((file) => file.startsWith("prerendered-ok."))).not.toEqual([]);
    expect(written.filter((file) => file.startsWith("broken"))).toEqual([]);
  });

  it("writes no 404 artifact when the separately rendered not-found document failed", () => {
    const pathResults = routes.filter((route) => route.route === "/boundary/:slug");
    expect(pathResults.map((route) => route.status)).toEqual(["error"]);
    expect(
      fs.existsSync(path.join(prerenderDir, "boundary"))
        ? fs.readdirSync(path.join(prerenderDir, "boundary"))
        : [],
    ).toEqual([]);
  });
});
