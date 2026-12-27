/**
 * Next.js persists `"use cache: private"` entries in `next dev` in a dedicated
 * in-memory handler, scoped by the request's cookies and headers and forced to
 * `revalidate: 0`, so a reload serves the stale entry while a fresh one warms in
 * the background (vercel/next.js#94694).
 *
 * Ported from Next.js: test/e2e/app-dir/use-cache-private/use-cache-private.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-private/use-cache-private.test.ts
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite";
import { APP_FIXTURE_DIR, startFixtureServer } from "./helpers.js";

const PAGE = "/use-cache-private-dev-persist";
const HMR_VALUE_FILE = path.join(APP_FIXTURE_DIR, "app/use-cache-private-dev-persist/hmr/value.ts");
const HMR_GLOBAL_MARKER_FILE = path.join(
  APP_FIXTURE_DIR,
  "app/use-cache-private-dev-persist/hmr-global/marker.ts",
);
const HMR_BOUNDARY_MARKER_FILE = path.join(
  APP_FIXTURE_DIR,
  "app/use-cache-private-dev-persist/hmr-boundary/marker.ts",
);

let server: ViteDevServer;
let baseUrl: string;

async function renderValue(pathname: string, headers: Record<string, string>): Promise<string> {
  const res = await fetch(`${baseUrl}${pathname}`, { headers });
  expect(res.status).toBe(200);
  const html = await res.text();
  const match = html.match(/<p id="value">([^<]*)<\/p>/);
  expect(match, html.slice(0, 2000)).not.toBeNull();
  return match![1];
}

async function waitForValue(
  pathname: string,
  headers: Record<string, string>,
  predicate: (value: string) => boolean,
): Promise<string> {
  let value = "";
  await expect
    .poll(
      async () => {
        value = await renderValue(pathname, headers);
        return predicate(value);
      },
      { timeout: 15_000, interval: 100 },
    )
    .toBe(true);
  return value;
}

// The nested page renders a private child, then a private parent that reuses it.
const NESTED_PAGE = `${PAGE}/nested`;

async function renderNested(
  headers: Record<string, string>,
): Promise<{ child?: string; parent?: string }> {
  const res = await fetch(`${baseUrl}${NESTED_PAGE}`, { headers });
  expect(res.status).toBe(200);
  const html = await res.text();
  return {
    child: html.match(/<p id="child">([^<]*)<\/p>/)?.[1],
    parent: html.match(/<p id="value">([^<]*)<\/p>/)?.[1],
  };
}

// Each test sends its own value of this header, so the entries one test
// persists are never served to another.
function testHeaders(name: string, extra: Record<string, string> = {}): Record<string, string> {
  return { "x-use-cache-private-test": `${name}-${Date.now()}`, ...extra };
}

describe('"use cache: private" in dev', () => {
  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, { appRouter: true }));
    // Warm up the dev server so dependency optimization doesn't affect results.
    await fetch(`${baseUrl}${PAGE}`);
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  it("serves a stale entry on reload in dev and warms a fresh one in the background", async () => {
    const headers = testHeaders("stale");
    const initialValue = await renderValue(PAGE, headers);

    // The persisted entry is always stale: it is served on reload...
    expect(await renderValue(PAGE, headers)).toBe(initialValue);

    // ...while a fresh entry warms in the background for a later reload.
    await waitForValue(PAGE, headers, (value) => value !== initialValue);
  }, 60_000);

  it("keys persisted entries by cookies in dev", async () => {
    const headers = testHeaders("cookies");
    const valueA = await renderValue(PAGE, { ...headers, cookie: "use-cache-private-test=a" });
    const valueB = await renderValue(PAGE, { ...headers, cookie: "use-cache-private-test=b" });

    // A different cookie produces a different private entry.
    expect(valueB).not.toBe(valueA);

    // Switching back to the original cookie hits its own persisted entry.
    expect(await renderValue(PAGE, { ...headers, cookie: "use-cache-private-test=a" })).toBe(
      valueA,
    );
  }, 60_000);

  it("keys persisted entries by headers in dev", async () => {
    const tag = `headers-${Date.now()}`;
    const valueA = await renderValue(PAGE, { "x-use-cache-private-test": `${tag}-a` });
    const valueB = await renderValue(PAGE, { "x-use-cache-private-test": `${tag}-b` });

    // A different header value produces a different private entry.
    expect(valueB).not.toBe(valueA);

    // Re-sending the original header value hits its own persisted entry.
    expect(await renderValue(PAGE, { "x-use-cache-private-test": `${tag}-a` })).toBe(valueA);
  }, 60_000);

  it("does not key persisted entries by transport and content negotiation headers", async () => {
    const headers = testHeaders("transport");
    const initialValue = await renderValue(PAGE, headers);

    // A browser reload adds `cache-control: max-age=0`, and `accept`/`sec-fetch-*`
    // differ between an HTML navigation and an RSC request for the same page.
    expect(
      await renderValue(PAGE, {
        ...headers,
        accept: "text/html",
        "cache-control": "max-age=0",
        pragma: "no-cache",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
      }),
    ).toBe(initialValue);
  }, 60_000);

  it("bypasses the persisted entry for a no-cache request in dev", async () => {
    const headers = testHeaders("no-cache");
    const initialValue = await renderValue(PAGE, headers);

    // Like Next.js's `shouldForceRevalidate`, `cache-control: no-cache` (a hard
    // reload) ignores the persisted entry...
    const freshValue = await renderValue(PAGE, { ...headers, "cache-control": "no-cache" });
    expect(freshValue).not.toBe(initialValue);

    // ...but still stores the fresh one, which an ordinary reload then serves.
    expect(await renderValue(PAGE, headers)).toBe(freshValue);

    // It also bypasses a private value retained earlier in the same request,
    // so the parent runs the child again instead of reusing it.
    const nested = await renderNested({ ...headers, "cache-control": "no-cache" });
    expect(nested.child).toBeTruthy();
    expect(nested.parent?.startsWith(`${nested.child}:`)).toBe(false);
  }, 60_000);

  it("tags a persisted parent with the tags of a child reused earlier in the request", async () => {
    const headers = testHeaders("nested-tag");
    const renderNestedPage = () => renderNested(headers);
    // The page reads the child before the parent, so the parent's execution
    // reuses the child's request-local value and embeds it.
    const initial = await renderNestedPage();
    expect(initial.child).toBeTruthy();
    expect(initial.parent?.startsWith(`${initial.child}:`)).toBe(true);
    await renderNestedPage();

    const res = await fetch(`${baseUrl}${NESTED_PAGE}/revalidate`, { method: "POST" });
    expect(res.status).toBe(200);

    // The child's tag expired the parent's entry too, so the parent is
    // regenerated around the fresh child instead of served stale around an
    // older one.
    const revalidated = await renderNestedPage();
    expect(revalidated.child).not.toBe(initial.child);
    expect(revalidated.parent?.startsWith(`${revalidated.child}:`)).toBe(true);
  }, 60_000);

  it("revalidates a persisted entry by tag in dev", async () => {
    const headers = testHeaders("tag");
    const initialValue = await renderValue(PAGE, headers);
    expect(await renderValue(PAGE, headers)).toBe(initialValue);

    const res = await fetch(`${baseUrl}${PAGE}/revalidate`, { method: "POST" });
    expect(res.status).toBe(200);

    // The expired entry is regenerated rather than served stale.
    expect(await renderValue(PAGE, headers)).not.toBe(initialValue);
  }, 60_000);

  it("does not serve a persisted entry after an edit to the code it runs", async () => {
    const original = await readFile(HMR_VALUE_FILE, "utf8");
    const headers = testHeaders("hmr");
    const hmrPage = `${PAGE}/hmr`;
    const renderHmrPage = async () => {
      const res = await fetch(`${baseUrl}${hmrPage}`, { headers });
      expect(res.status).toBe(200);
      const html = await res.text();
      return {
        module: html.match(/<p id="module">([^<]*)<\/p>/)?.[1],
        value: html.match(/<p id="value">([^<]*)<\/p>/)?.[1],
      };
    };
    try {
      const initial = await renderHmrPage();
      expect(initial).toEqual({ module: "initial", value: expect.stringMatching(/^initial:/) });
      expect((await renderHmrPage()).value).toBe(initial.value);

      await writeFile(HMR_VALUE_FILE, 'export const hmrValue = "edited";\n');

      // The first render that runs the edited module must not be served the
      // entry the old code persisted, as Next.js's HMR refresh hash ensures.
      let edited = initial;
      await expect
        .poll(
          async () => {
            edited = await renderHmrPage();
            return edited.module;
          },
          { timeout: 15_000, interval: 100 },
        )
        .toBe("edited");
      expect(edited.value).toMatch(/^edited:/);
    } finally {
      await writeFile(HMR_VALUE_FILE, original);
    }
  }, 60_000);

  it("does not serve a persisted entry after a server edit outside the page's imports", async () => {
    const original = await readFile(HMR_GLOBAL_MARKER_FILE, "utf8");
    const headers = testHeaders("hmr-global");
    const readMarker = async () => {
      const res = await fetch(`${baseUrl}${PAGE}/hmr-global/marker`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { marker: string }).marker;
    };
    const renderHmrPage = () => renderValue(`${PAGE}/hmr-global`, headers);
    try {
      // The route loads the module whose value the cached function reads.
      expect(await readMarker()).toBe("initial");
      const initial = await renderHmrPage();
      expect(initial).toMatch(/^initial:/);
      expect(await renderHmrPage()).toBe(initial);

      // Only the route imports the edited module, so nothing the page imports
      // is re-evaluated. Like Next.js's HMR refresh hash, the server edit must
      // still keep the old entry from being served.
      await writeFile(HMR_GLOBAL_MARKER_FILE, original.replace('"initial"', '"edited"'));
      await expect.poll(readMarker, { timeout: 15_000, interval: 100 }).toBe("edited");

      expect(await renderHmrPage()).toMatch(/^edited:/);
    } finally {
      await writeFile(HMR_GLOBAL_MARKER_FILE, original);
    }
  }, 60_000);

  it("keys a persisted entry by the cookies the private function reads in a Route Handler", async () => {
    const headers = testHeaders("handler-cookies", { cookie: "use-cache-private-cookie=a" });
    const readValue = async (route: "set" | "read", cookie = "a") => {
      const res = await fetch(`${baseUrl}${PAGE}/cookies/${route}`, {
        headers: { ...headers, cookie: `use-cache-private-cookie=${cookie}` },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { value: string }).value;
    };

    // Like Next.js, a private cache reads the request's cookies read-only,
    // so a cookie the handler set before calling it isn't what it sees...
    const fromSet = await readValue("set");
    expect(fromSet).toMatch(/^a:/);

    // ...and its entry is keyed by what it did see.
    expect(await readValue("read")).toBe(fromSet);
    expect(await readValue("read", "b")).toMatch(/^b:/);
  }, 60_000);

  it("rejects a cookie write inside a private cache in a Route Handler", async () => {
    const res = await fetch(`${baseUrl}${PAGE}/cookies/mutate`, { headers: testHeaders("mutate") });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      error: expect.stringContaining("Cookies can only be modified"),
    });
    expect(res.headers.get("set-cookie")).toBeNull();
  }, 60_000);

  it("does not serve a persisted entry after a server edit stopped by another HMR boundary", async () => {
    const original = await readFile(HMR_BOUNDARY_MARKER_FILE, "utf8");
    const headers = testHeaders("hmr-boundary");
    const readMarker = async () => {
      const res = await fetch(`${baseUrl}${PAGE}/hmr-boundary/marker`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { marker: string }).marker;
    };
    const renderHmrPage = () => renderValue(`${PAGE}/hmr-boundary`, headers);
    try {
      expect(await readMarker()).toBe("initial");
      const initial = await renderHmrPage();
      expect(initial).toMatch(/^initial:/);
      expect(await renderHmrPage()).toBe(initial);

      // The route accepts the edited module's updates, so the update stops
      // there and never reaches the RSC entry. The old entry must still not be
      // served.
      await writeFile(HMR_BOUNDARY_MARKER_FILE, original.replace('"initial"', '"edited"'));
      await expect.poll(readMarker, { timeout: 15_000, interval: 100 }).toBe("edited");

      expect(await renderHmrPage()).toMatch(/^edited:/);
    } finally {
      await writeFile(HMR_BOUNDARY_MARKER_FILE, original);
    }
  }, 60_000);
});
