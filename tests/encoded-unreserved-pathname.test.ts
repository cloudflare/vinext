/**
 * Percent-encoded unreserved characters (RFC 3986 §2.3: ALPHA, DIGIT, `-`,
 * `.`, `_`, `~`) are equivalent to the characters themselves (§6.2.2.2), so
 * `/%61dmin` names the same resource as `/admin`. Catch-all params and public
 * files already resolve the decoded path, so middleware, config headers, and
 * config redirects must see that same pathname for every spelling of it.
 */
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { createBuilder, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { closeProdServer, createIsolatedFixture, startFixtureServer } from "./helpers.js";

const APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/encoded-unreserved-app");
const PAGES_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/encoded-unreserved-pages");

const ADMIN_ALIASES = ["/%61dmin", "/admi%6E", "/admi%6e", "/%61%64%6D%69%6E"];
const FILE_ALIASES = [
  "/%75ser-content/notes.html",
  "/user%2Dcontent/notes%2Ehtml",
  "/user-content/%6Eotes.html",
];

type Target = { baseUrl: () => string; mode: "dev" | "production"; router: "app" | "pages" };

function defineCanonicalPathnameTests(target: Target): void {
  const get = (pathname: string) => fetch(`${target.baseUrl()}${pathname}`, { redirect: "manual" });

  it("gives middleware the canonical pathname for encoded spellings of a blocked path", async () => {
    const canonical = await get("/admin");
    expect(canonical.status).toBe(403);
    expect(canonical.headers.get("x-seen-pathname")).toBe("/admin");

    for (const alias of ADMIN_ALIASES) {
      const response = await get(alias);
      const body = await response.text();
      expect({ alias, status: response.status }).toEqual({ alias, status: 403 });
      expect(response.headers.get("x-seen-pathname")).toBe("/admin");
      expect(body).not.toContain("admin-page");
    }
  });

  it("keeps encoded delimiters distinct from the blocked path", async () => {
    // `%2F` is reserved, so it is not canonicalized into a path separator.
    const response = await get("/admin%2F%2E%2E/admin");
    expect(response.status).not.toBe(403);
    expect(await response.text()).not.toContain("admin-page");
  });

  it("does not form a new escape from a decoded hex digit", async () => {
    // Decoding `%36` after a stray `%` would spell `%61`, which route matching
    // would then decode a second time. The malformed escape stays invalid.
    for (const pathname of ["/%%361dmin", "/x/%2%46"]) {
      const response = await get(pathname);
      expect({ pathname, status: response.status }).toEqual({ pathname, status: 400 });
      expect(await response.text()).not.toContain("admin-page");
    }
  });

  it("applies config headers to encoded spellings of a public file", async () => {
    const canonical = await get("/user-content/notes.html");
    expect(canonical.status).toBe(200);
    const configHeaders = {
      disposition: canonical.headers.get("content-disposition"),
      userContent: canonical.headers.get("x-user-content"),
    };
    // vinext dev serves public files through Vite without config headers at
    // all, so there it is enough that every spelling gets the same headers.
    if (target.mode === "production") {
      expect(configHeaders).toEqual({ disposition: "attachment", userContent: "1" });
    }
    const canonicalBody = await canonical.text();

    for (const alias of FILE_ALIASES) {
      const response = await get(alias);
      const body = await response.text();
      expect({ alias, status: response.status }).toEqual({ alias, status: 200 });
      expect(body).toBe(canonicalBody);
      expect({
        alias,
        disposition: response.headers.get("content-disposition"),
        userContent: response.headers.get("x-user-content"),
      }).toEqual({ alias, ...configHeaders });
    }
  });

  it("applies config redirects to encoded spellings of their source", async () => {
    for (const pathname of ["/old-admin", "/%6Fld-admin", "/old%2Dadmin"]) {
      const response = await get(pathname);
      expect({ pathname, status: response.status }).toEqual({ pathname, status: 307 });
      expect(response.headers.get("location")).toMatch(/\/admin$/);
    }
  });

  it.runIf(target.mode === "production")(
    "runs middleware on the canonical pathname of an image source",
    async () => {
      const image = (source: string) =>
        get(`/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`);

      const allowed = await image("/%75ser-content/pixel.png");
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get("content-type")).toBe("image/png");

      for (const source of ["/members/photo.png", "/%6Dembers/photo.png", "/members/photo%2Epng"]) {
        expect((await get(source)).status).toBe(403);
        const response = await image(source);
        // Next.js 16.4.6's fetchInternalImage rejects a non-2xx internal
        // response with that status (packages/next/src/server/image-optimizer.ts:975-987,
        // vercel/next.js#97957), so middleware's 403 reaches the optimizer's
        // answer. Next.js 16.2 read the denial's body as an image and gave 400.
        expect({ source, status: response.status }).toEqual({ source, status: 403 });
      }
    },
  );

  it("still resolves other catch-all paths and keeps their params", async () => {
    const response = await get("/%70ublic/caf%C3%A9");
    expect(response.status).toBe(200);
    const body = await response.text();
    if (target.router === "app") {
      expect(JSON.parse(body)).toMatchObject({
        data: "public",
        pathname: "/public/caf%C3%A9",
        segments: ["public", "café"],
      });
    } else {
      expect(body.replaceAll("<!-- -->", "")).toContain("public:public/café");
    }
  });
}

for (const [router, fixtureSourceDir] of [
  ["app", APP_FIXTURE_DIR],
  ["pages", PAGES_FIXTURE_DIR],
] as const) {
  describe(`${router} router: encoded unreserved pathnames in dev`, () => {
    let server: ViteDevServer | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      ({ server, baseUrl } = await startFixtureServer(fixtureSourceDir, {
        appDir: router === "app" ? fixtureSourceDir : undefined,
      }));
    }, 60_000);

    afterAll(async () => {
      await server?.close();
    });

    defineCanonicalPathnameTests({ baseUrl: () => baseUrl, mode: "dev", router });
  });

  describe(`${router} router: encoded unreserved pathnames in production`, () => {
    let server: Server | undefined;
    let baseUrl = "";
    let fixtureDir = "";

    beforeAll(async () => {
      fixtureDir = await createIsolatedFixture(fixtureSourceDir, `vinext-encoded-${router}-`);
      const builder = await createBuilder({
        root: fixtureDir,
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      ({ server } = await startProdServer({
        host: "127.0.0.1",
        noCompression: true,
        outDir: path.join(fixtureDir, "dist"),
        port: 0,
      }));
      const address = server.address();
      baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    }, 120_000);

    afterAll(async () => {
      await closeProdServer(server);
      if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
    });

    defineCanonicalPathnameTests({ baseUrl: () => baseUrl, mode: "production", router });
  });
}
