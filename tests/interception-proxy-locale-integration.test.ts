import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

// Extends Next.js: test/e2e/app-dir/interception-dynamic-segment-middleware/
// https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/interception-dynamic-segment-middleware
// Next.js navigates from `/`. This fixture adds a source below the locale root:
// unprefixed, `/feed` also matches `/[locale]` itself (with locale "feed"),
// while middleware rewrites it to `/en/feed`. The modal must open from both.
const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/interception-proxy-locale");
const MODAL_MARKER = "INTERCEPTED-MODAL";
const FULL_PAGE_MARKER = "FULL-PAGE";
const SOURCE_MARKERS = {
  root: "ROOT-SOURCE",
  feed: "FEED-SOURCE",
  cafe: "CAFE-SOURCE",
  tag: "TAG-SOURCE",
} as const;

type StartedServer = {
  baseUrl: string;
  close(): Promise<void>;
};

async function startDevServer(root: string): Promise<StartedServer> {
  const { server, baseUrl } = await startFixtureServer(root, { appRouter: true });
  return {
    baseUrl,
    close: () => server.close(),
  };
}

async function startProductionServer(root: string): Promise<StartedServer> {
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root })],
    logLevel: "silent",
  });
  await builder.buildApp();

  const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
  const { server } = await startProdServer({
    host: "127.0.0.1",
    port: 0,
    outDir: path.join(root, "dist"),
    noCompression: true,
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Production server did not bind to a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function fetchSoftNavigation(baseUrl: string, source: string) {
  const response = await fetch(`${baseUrl}/foo/p/1`, {
    headers: {
      Accept: "text/x-component",
      RSC: "1",
      "X-Vinext-Interception-Context": source,
    },
  });
  const body = await response.text();
  return {
    status: response.status,
    modal: body.includes(MODAL_MARKER),
    fullPage: body.includes(FULL_PAGE_MARKER),
    // Source pages rendered beside the modal. Like Next.js, the server
    // renders none: the client keeps the one it shows.
    source: Object.entries(SOURCE_MARKERS)
      .filter(([, marker]) => body.includes(marker))
      .map(([name]) => name),
    retainedPages: (
      JSON.parse(/"__retainedElementIds":(\[[^\]]*\])/.exec(body)?.[1] ?? "[]") as string[]
    ).filter((id) => id.startsWith("page:")),
    body,
  };
}

describe.each([
  ["development", startDevServer],
  ["production", startProductionServer],
] as const)("interception behind a locale-prefixing proxy rewrite (%s)", (_mode, startServer) => {
  let fixtureRoot = "";
  let server: StartedServer | undefined;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(FIXTURE_DIR, "vinext-interception-proxy-locale-");
    server = await startServer(fixtureRoot);
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  // The client sends the public pathname when it matches the interception
  // source pattern, and the matched (rewritten) pathname otherwise. From `/`
  // it sends `/en`; from `/feed` it sends `/feed`, which `[locale]` accepts.
  it.each([
    ["the locale root, sent as its matched pathname", "/en", "root", "/en"],
    ["an already-prefixed source", "/en/feed", "feed", "/en/feed"],
    ["an unprefixed source below the locale root", "/feed", "feed", "/en/feed"],
    // Dynamic params stay encoded as in the URL, as in Next.js. The proof
    // names the matched pathname decoded once, like the client's route id.
    ["an unprefixed encoded dynamic source", "/tags/caf%C3%A9", "tag", "/en/tags/café"],
    // What the client sends from its re-encoded matched pathname.
    ["a prefixed encoded dynamic source", "/en/tags/caf%C3%A9", "tag", "/en/tags/café"],
    ["an unprefixed encoded-slash dynamic source", "/tags/a%2Fb", "tag", "/en/tags/a%2Fb"],
    ["an unprefixed encoded-percent dynamic source", "/tags/%2561", "tag", "/en/tags/%61"],
    ["an unprefixed double-encoded dynamic source", "/tags/%252561", "tag", "/en/tags/%2561"],
    ["an unprefixed literal-percent dynamic source", "/tags/100%25", "tag", "/en/tags/100%"],
    // Params are canonical, as in Next.js: an escaped ASCII character renders
    // unescaped (Next.js renders `tag` "a" here and sends `Next-Url: /en/tags/a`).
    ["an unprefixed escaped-ASCII dynamic source", "/tags/%61", "tag", "/en/tags/a", "a"],
    ["an escaped-ASCII source as the client sends it", "/en/tags/a", "tag", "/en/tags/a"],
  ])(
    "intercepts from %s (%s)",
    async (
      _label,
      source,
      sourcePage,
      sourceMatchedUrl,
      tag = source.slice(source.lastIndexOf("/") + 1),
    ) => {
      if (!server) throw new Error("Interception fixture server did not start");
      const { body, ...result } = await fetchSoftNavigation(server.baseUrl, source);
      expect(result).toEqual({
        status: 200,
        modal: true,
        fullPage: false,
        source: [],
        retainedPages: [`page:${sourceMatchedUrl}`],
      });
      // The client accepts an intercepted payload only when its proof names
      // the source it is showing: the matched (rewritten) source pathname.
      expect(body).toContain(`"sourceMatchedUrl":"${sourceMatchedUrl}"`);
      if (sourcePage === "tag") {
        // The client keeps the source only while it shows it with the params a
        // direct request to it gets, which the page's identity names.
        const identities = JSON.parse(
          /"__bfcacheSegmentIdentities":(\{[^}]*\})/.exec(body)?.[1] ?? "{}",
        ) as Record<string, string>;
        const identity = JSON.parse(identities[`page:${sourceMatchedUrl}`] ?? "[]") as string[];
        expect(JSON.parse(identity.at(-1) ?? "[]")).toContain(`tag|${tag}|d`);
      }
    },
    30_000,
  );

  // Static segments match the raw path, as in Next.js, so the rewritten
  // `/en/caf%C3%A9` does not reach the `café` folder; Next.js serves no page
  // there either. The source cannot be authorized, so it fails closed.
  it("does not intercept from an encoded alias of a static source", async () => {
    if (!server) throw new Error("Interception fixture server did not start");
    const { body: _body, ...result } = await fetchSoftNavigation(server.baseUrl, "/caf%C3%A9");
    expect(result).toEqual({
      status: 404,
      modal: false,
      fullPage: false,
      source: [],
      retainedPages: [],
    });
  });
});

// From https://github.com/cloudflare/vinext/issues/4397; adapted from
// cloudflare/vinext#4403 (james-elicx). The source sits below `[locale]`, so
// its public pathname `/tips` does not match the source pattern
// `/[locale]/tips` and the client sends the matched pathname `/ja/tips`, as
// Next.js sends it as `Next-Url`. Middleware redirects that internal spelling
// to `/tips`, which rewrites back to the same source route and params. Next.js
// never runs middleware for the source and opens the modal.
const REDIRECT_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/interception-proxy-locale-redirect",
);

describe.each([
  ["development", startDevServer],
  ["production", startProductionServer],
] as const)(
  "interception from a source middleware redirects to its unprefixed URL (%s)",
  (_mode, startServer) => {
    let fixtureRoot = "";
    let server: StartedServer | undefined;

    beforeAll(async () => {
      fixtureRoot = await createIsolatedFixture(
        REDIRECT_FIXTURE_DIR,
        "vinext-interception-proxy-locale-redirect-",
      );
      server = await startServer(fixtureRoot);
    }, 120_000);

    afterAll(async () => {
      await server?.close();
      if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
    });

    async function fetchTip(source?: string) {
      if (!server) throw new Error("Interception fixture server did not start");
      const headers: Record<string, string> = { Accept: "text/x-component", RSC: "1" };
      if (source) headers["X-Vinext-Interception-Context"] = source;
      // Follows the RSC cache-busting redirect, and any redirect the
      // navigation answers with, the way the client's fetch does.
      const response = await fetch(`${server.baseUrl}/tips/a`, { headers });
      const body = await response.text();
      return {
        status: response.status,
        pathname: new URL(response.url).pathname,
        modal: body.includes("INTERCEPTED-MODAL slug=a;"),
        fullPage: body.includes("FULL-PAGE slug=a;"),
        body,
      };
    }

    it("intercepts from the matched pathname the client sends", async () => {
      const { body, ...result } = await fetchTip("/ja/tips");
      expect(result).toEqual({ status: 200, pathname: "/tips/a", modal: true, fullPage: false });
      expect(body).toContain(`"sourceMatchedUrl":"/ja/tips"`);
    }, 30_000);

    it("renders the full page without an interception context", async () => {
      const { body: _body, ...result } = await fetchTip();
      expect(result).toEqual({ status: 200, pathname: "/tips/a", modal: false, fullPage: true });
    }, 30_000);
  },
);
