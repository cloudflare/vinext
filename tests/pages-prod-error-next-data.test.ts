import type http from "node:http";
import path from "node:path";
import { build } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

// In production, Next.js serializes a generic error into __NEXT_DATA__.err of
// a Pages error page rendered for a render error:
//   render.tsx: err: renderOpts.err ? serializeError(dev, renderOpts.err) : undefined
//   serializeError(false, err) =>
//     { name: "Internal Server Error.", message: "500 - Internal Server Error.", statusCode: 500 }
// The client reads it as initialData.err on hydration (client/index.tsx).
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-prod-error-next-data");
const NOT_FOUND_500_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-prod-error-not-found-500",
);
const STATIC_FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-prod-error-static");
const GSP_I18N_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-prod-error-gsp-i18n",
);
const STATIC_I18N_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-prod-error-static-i18n",
);

const PROD_ERR = {
  name: "Internal Server Error.",
  message: "500 - Internal Server Error.",
  statusCode: 500,
};

async function buildPagesFixture(root: string, outDir: string): Promise<void> {
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
    build: {
      outDir: path.join(outDir, "server"),
      ssr: "virtual:vinext-server-entry",
      rolldownOptions: { output: { entryFileNames: "entry.js" } },
    },
  });
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
    build: {
      outDir: path.join(outDir, "client"),
      manifest: true,
      ssrManifest: true,
      rolldownOptions: { input: "virtual:vinext-client-entry" },
    },
  });
}

function nextData(html: string): any {
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]*)<\/script>/);
  if (!match) throw new Error("Missing __NEXT_DATA__");
  return JSON.parse(match[1]);
}

type ProdFixture = { root: string; server: http.Server; baseUrl: string };

async function startProdFixture(fixtureDir: string, prefix: string): Promise<ProdFixture> {
  const root = await createIsolatedFixture(fixtureDir, prefix);
  const outDir = path.join(root, "dist");
  await buildPagesFixture(root, outDir);
  const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
  const { server } = await startProdServer({ host: "127.0.0.1", port: 0, outDir });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Production server did not bind");
  return { root, server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopProdFixture(fixture: ProdFixture | undefined): Promise<void> {
  if (!fixture) return;
  await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
  await removeIsolatedFixture(fixture.root);
}

describe("Pages production error page __NEXT_DATA__.err", () => {
  let fixture: ProdFixture | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fixture = await startProdFixture(FIXTURE_DIR, "vinext-pages-prod-error-next-data-");
    baseUrl = fixture.baseUrl;
  }, 120_000);

  afterAll(async () => {
    await stopProdFixture(fixture);
  });

  it("serializes the generic production error when getServerSideProps throws", async () => {
    const res = await fetch(`${baseUrl}/gssp-throw`);
    const html = await res.text();
    expect(res.status).toBe(500);
    expect(html).toContain("error page");
    const data = nextData(html);
    expect(data.page).toBe("/_error");
    expect(data.err).toEqual(PROD_ERR);
    expect(html).not.toContain("secret detail");
  });

  it("serializes the generic production error when the page render throws", async () => {
    const res = await fetch(`${baseUrl}/render-throw`);
    const html = await res.text();
    expect(res.status).toBe(500);
    expect(html).toContain("error page");
    const data = nextData(html);
    expect(data.page).toBe("/_error");
    expect(data.err).toEqual(PROD_ERR);
    expect(html).not.toContain("secret detail");
  });
});

// A getStaticProps /500 that answers notFound sends the render error's
// request to the 404 page. Next.js keeps the error on that request
// (base-server.ts `invokeError`), and pages-handler.ts passes it to the
// dynamic `_error` it renders as the 404 page. Probed on Next.js 16.2.7
// (Turbopack): a getServerSideProps throw answers 404 with `page: "/_error"`
// and the generic `err`; a plain miss has no `err`.
describe("Pages production error page __NEXT_DATA__.err through a notFound /500", () => {
  let fixture: ProdFixture | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fixture = await startProdFixture(NOT_FOUND_500_FIXTURE_DIR, "vinext-pages-prod-error-nf500-");
    baseUrl = fixture.baseUrl;
  }, 120_000);

  afterAll(async () => {
    await stopProdFixture(fixture);
  });

  it("keeps the render error on the 404 page rendered for it", async () => {
    const res = await fetch(`${baseUrl}/gssp-throw`);
    const html = await res.text();
    expect(res.status).toBe(404);
    expect(html).toContain("error page");
    const data = nextData(html);
    expect(data.page).toBe("/_error");
    expect(data.err).toEqual(PROD_ERR);
    expect(data.props.pageProps.ctxErr).toBe("present");
    expect(html).not.toContain("secret detail");
  });

  // The 404 page is part of the forced /500 render, so when it throws as well
  // the server answers the plain 500 rather than rendering /500 again. The
  // fixture's `_error` stops throwing after a few rounds, so if the server
  // loops, this gets the "error loop not ended" page instead of hanging.
  it("ends the error render when the 404 page rendered for it throws", async () => {
    const res = await fetch(`${baseUrl}/error-loop`);
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).not.toContain("error loop not ended");
    expect(html).not.toContain("error page");
    expect(html).not.toContain("error page failed");
  });

  // An edge page's error render has no `err` in Next.js: its edge entry
  // renders /500 without `renderOpts.err` (build/templates/edge-ssr.ts).
  // That entry also passes no getStaticProps to /500, so Next.js never
  // reaches the 404 page here, while Vinext still runs /500's getStaticProps
  // and renders the 404 page. That status and page are left out of this
  // test; it only pins that the error page has no `err`, in its
  // __NEXT_DATA__ or in its getInitialProps context.
  it("leaves err out of the error page rendered for an edge page's error", async () => {
    const res = await fetch(`${baseUrl}/edge-throws`);
    const html = await res.text();
    const data = nextData(html);
    expect(data).not.toHaveProperty("err");
    expect(data.props.pageProps.ctxErr).toBe("none");
    expect(html).not.toContain("secret detail");
  });

  it("leaves err out of a plain 404", async () => {
    const res = await fetch(`${baseUrl}/missing`);
    expect(res.status).toBe(404);
    const data = nextData(await res.text());
    expect(data.page).toBe("/_error");
    expect(data).not.toHaveProperty("err");
  });
});

// Without i18n, `next build` leaves the 500.html it builds from a static
// `_error` out of the pages manifest (build/index.ts
// `updatePagesManifestForExportedPage`), so base-server.ts finds no /500 and
// renders `_error` with the error. Probed on Next.js 16.2.7 (Turbopack and
// webpack): a getServerSideProps throw answers 500 with `page: "/_error"`
// and the generic `err`.
describe("Pages production error page __NEXT_DATA__.err with a static _error", () => {
  let fixture: ProdFixture | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fixture = await startProdFixture(STATIC_FIXTURE_DIR, "vinext-pages-prod-error-static-");
    baseUrl = fixture.baseUrl;
  }, 120_000);

  afterAll(async () => {
    await stopProdFixture(fixture);
  });

  it("renders _error with the generic production error", async () => {
    const res = await fetch(`${baseUrl}/gssp-throw`);
    const html = await res.text();
    expect(res.status).toBe(500);
    expect(html).toContain("error page");
    const data = nextData(html);
    expect(data.page).toBe("/_error");
    expect(data.err).toEqual(PROD_ERR);
    expect(html).not.toContain("secret detail");
  });
});

// With i18n, `next build` lists the 500.html it builds from a static `_error`
// per locale in the pages manifest (build/index.ts
// `updatePagesManifestForExportedPage`), so base-server.ts answers a render
// error with that prerendered document, which has no `err`. Probed on
// Next.js 16.2.7 (Turbopack): `/err` and `/fr/err` answer 500 with
// `page: "/_error"`, `nextExport: true` and no `err`. Without i18n the
// manifest has no /500, so `_error` renders with the error, as above.
describe("Pages production error page __NEXT_DATA__.err with a static _error under i18n", () => {
  let fixture: ProdFixture | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fixture = await startProdFixture(STATIC_I18N_FIXTURE_DIR, "vinext-pages-prod-error-i18n-");
    baseUrl = fixture.baseUrl;
  }, 120_000);

  afterAll(async () => {
    await stopProdFixture(fixture);
  });

  it.each(["/gssp-throw", "/fr/gssp-throw"])(
    "serves the prerendered 500 document without err for %s",
    async (pathname) => {
      const res = await fetch(`${baseUrl}${pathname}`);
      const html = await res.text();
      expect(res.status).toBe(500);
      expect(html).toContain("error page");
      const data = nextData(html);
      expect(data.page).toBe("/_error");
      expect(data).not.toHaveProperty("err");
      expect(html).not.toContain("secret detail");
    },
  );
});

// An `_error` with getStaticProps stays static for `next build`: build/index.ts
// sets `hasNonStaticErrorPage` only for a custom getInitialProps or
// getServerSideProps, so `useDefaultStatic500` builds the 500 from it, listed
// per locale under i18n. Probed on Next.js 16.2.7: a getServerSideProps throw
// answers with the prerendered `_error` document (`gsp: true`) and no `err`.
describe("Pages production error page __NEXT_DATA__.err with a getStaticProps _error under i18n", () => {
  let fixture: ProdFixture | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fixture = await startProdFixture(GSP_I18N_FIXTURE_DIR, "vinext-pages-prod-error-gsp-i18n-");
    baseUrl = fixture.baseUrl;
  }, 120_000);

  afterAll(async () => {
    await stopProdFixture(fixture);
  });

  it.each(["/gssp-throw", "/fr/gssp-throw"])(
    "serves the 500 document without err for %s",
    async (pathname) => {
      const res = await fetch(`${baseUrl}${pathname}`);
      const html = await res.text();
      expect(res.status).toBe(500);
      expect(html).toContain('<p id="error-page">from getStaticProps</p>');
      const data = nextData(html);
      expect(data.page).toBe("/_error");
      expect(data.gsp).toBe(true);
      expect(data).not.toHaveProperty("err");
      expect(html).not.toContain("secret detail");
    },
  );
});
