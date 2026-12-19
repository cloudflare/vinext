import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunnableDevEnvironment, ViteDevServer } from "vite";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { fetchRsc, startFixtureServer } from "./helpers.js";

// Issue #4810: each App Router page carries only the next/font rules and
// preloads of its own layouts, pages and the client components they render,
// whatever the process served before. Next.js scopes fonts per app entry
// through its next-font-manifest; vinext once collected them into
// process-wide lists that every page carried.
const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-font-route-isolation");
const outDir = path.resolve(FIXTURE_DIR, "dist");
const nodeModulesLink = path.join(FIXTURE_DIR, "node_modules");
const FONTS = [
  "font-root",
  "font-gnf",
  "font-a",
  "font-b",
  "font-c",
  "font-d",
  "font-e",
  "font-x",
  "font-y",
];

beforeAll(() => {
  fs.rmSync(nodeModulesLink, { recursive: true, force: true });
  fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), nodeModulesLink);
});

afterAll(() => {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(nodeModulesLink, { recursive: true, force: true });
});

// Match file names (`font-a.<hash>.woff2`), not CSS like `font-display`.
const pick = (text: string) => FONTS.filter((font) => text.includes(`${font}.`));

async function stylesheet(baseUrl: string, href: string) {
  // A dev server answers a stylesheet request with CSS, not a module.
  const res = await fetch(new URL(href.replaceAll("&amp;", "&"), baseUrl), {
    headers: { accept: "text/css" },
  });
  expect(res.status).toBe(200);
  return res.text();
}

// The font CSS a document carries: the inline rules of client components'
// fonts, and the stylesheets it links, as Next.js links font CSS.
async function documentCss(baseUrl: string, html: string) {
  const inline = html.match(/<style data-vinext-fonts[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? "";
  const hrefs = [...html.matchAll(/<link rel="stylesheet"[^>]*?href="([^"]+)"/g)].map((m) => m[1]);
  const linked = await Promise.all(hrefs.map((href) => stylesheet(baseUrl, href)));
  return { inline, hrefs, css: [inline, ...linked].join("\n") };
}

// The font stylesheets an RSC payload links.
function payloadStylesheets(payload: string) {
  return [...payload.matchAll(/"stylesheets":(\[[^\]]*\])/g)].flatMap(
    (m) => JSON.parse(m[1]) as string[],
  );
}

async function fontsOf(baseUrl: string, pathname: string, status = 200) {
  const res = await fetch(`${baseUrl}${pathname}`);
  expect(res.status).toBe(status);
  const html = await res.text();
  const { css } = await documentCss(baseUrl, html);
  const preloads = [...html.matchAll(/<link rel="preload"[^>]*as="font"[^>]*>/g)].join("\n");
  const link = res.headers.get("link") ?? "";
  return { pathname, css: pick(css), preloads: pick(preloads), link: pick(link) };
}

async function fontsInOrder(baseUrl: string) {
  // A client component's font registers once the SSR graph first runs the
  // component, after that render has read its fonts, so warm `/d` first. Its
  // font must still stay out of the other pages.
  await fontsOf(baseUrl, "/d");
  const observed = [];
  for (const pathname of ["/", "/b", "/c", "/d", "/"]) {
    observed.push(await fontsOf(baseUrl, pathname));
  }
  observed.push(await fontsOf(baseUrl, "/missing", 404));
  return observed;
}

// The fonts an RSC payload carries: its preloads, and the CSS of the
// stylesheets it links.
async function payloadFonts(baseUrl: string, payload: string) {
  const linked = await Promise.all(
    payloadStylesheets(payload).map((href) => stylesheet(baseUrl, href)),
  );
  return pick([payload, ...linked].join("\n"));
}

// The RSC payload of a client navigation carries the font CSS of the
// route's server components, which never run in the browser. A client
// component loads its own fonts there, so `/d`'s payload has none.
async function payloadFontsInOrder(baseUrl: string) {
  const observed = [];
  for (const pathname of ["/", "/b", "/c", "/d", "/"]) {
    const res = await fetchRsc(baseUrl, pathname);
    expect(res.status).toBe(200);
    const payload = await res.text();
    observed.push({ pathname, fonts: await payloadFonts(baseUrl, payload) });
  }
  return observed;
}

// Issue #4975: a server component's font CSS is a CSS module, as in Next.js,
// so the document links it and its inline flight data carries the href, not
// the rules. A navigation payload links the same stylesheet again, which the
// document already has, instead of resending the root layout's rules.
async function fontCssReferences(baseUrl: string) {
  const html = await (await fetch(`${baseUrl}/`)).text();
  const document = await documentCss(baseUrl, html);
  const rootHref = (
    await Promise.all(
      document.hrefs.map(async (href) => ({ href, css: await stylesheet(baseUrl, href) })),
    )
  ).find(({ css }) => /@font-face[^}]*font-root\./.test(css))?.href;
  const payload = await (await fetchRsc(baseUrl, "/b")).text();
  // The root layout's `rootFont` and `(a)`'s `aFont` both set `--font-shared`.
  // vinext also sets a font's variable on `:root`, once per render, from the
  // first font to claim it: the root layout's. (A build minifies linked CSS.)
  const sharedVariableOnRoot = [
    ...document.css.matchAll(/:root\s*\{\s*--font-shared:\s*["']?([^"',;}]+)/g),
  ].map(([, family]) => family);
  return {
    sharedVariableOnRoot,
    fontFaceInDocument: html.split("@font-face").length - 1,
    fontFaceRulesLinked: document.css.match(/@font-face\s*\{[^}]*\}/g)?.length ?? 0,
    rootStylesheetLinked: rootHref !== undefined,
    fontFaceInPayload: payload.split("@font-face").length - 1,
    payloadLinksRootStylesheet:
      rootHref !== undefined && payloadStylesheets(payload).includes(rootHref),
  };
}

// `/c`'s font has two byte-identical files, which a build emits as one. Each
// font file its linked CSS loads must serve, and be one the document and the
// Link header preload, or the browser fetches it a second time.
async function cssFontFiles(baseUrl: string, pathname: string) {
  const res = await fetch(`${baseUrl}${pathname}`);
  const html = await res.text();
  const { css } = await documentCss(baseUrl, html);
  const hrefs = (tags: Iterable<RegExpMatchArray>) => new Set([...tags].map(([, href]) => href));
  const documentPreloads = hrefs(
    html.matchAll(/<link rel="preload"(?=[^>]*as="font")[^>]*href="([^"]+)"/g),
  );
  const linkPreloads = hrefs((res.headers.get("link") ?? "").matchAll(/<([^>]+)>;[^,]*as=font/g));
  const files = [...hrefs(css.matchAll(/url\(\s*["']?([^"')]+\.woff2)/g))];
  expect(files.length).toBeGreaterThan(0);
  return Promise.all(
    files.map(async (file) => ({
      file,
      status: (await fetch(new URL(file, baseUrl))).status,
      preloaded: documentPreloads.has(file) && linkPreloads.has(file),
    })),
  );
}

// `/e` renders a server component that only `next/dynamic` reaches, so it
// hasn't run when the server's first request for `/e` looks up its fonts. The
// document must still link its font CSS, as later ones do.
async function coldDynamicOwnerCss(baseUrl: string) {
  const res = await fetch(`${baseUrl}/e`);
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain("Page E");
  return pick((await documentCss(baseUrl, html)).css);
}

// Next.js links a route's font CSS in the order its modules evaluate: the
// layouts' around the page, outermost first, each module's after the modules
// it imports, and a `next/dynamic` component's once every route module has
// loaded, in the order the modules that render them do. A module imported
// both statically and dynamically loads with the static imports. On `/f`, every font but the root layout's sets `--font-order`, so the
// last one linked wins the cascade, as it did when vinext carried the rules
// inline in registration order. Their owner keys sort another way, and the
// route's files list its page first.
async function fontStylesheetOrder(baseUrl: string) {
  const families = async (hrefs: string[]) =>
    (await Promise.all(hrefs.map((href) => stylesheet(baseUrl, href)))).flatMap(
      (css) => css.match(/\b(?:root|layoutLazy|layout|z|a|page|lazy)Font\b/)?.[0] ?? [],
    );
  const html = await (await fetch(`${baseUrl}/f`)).text();
  expect(html).toContain("Lazy F");
  const payload = await (await fetchRsc(baseUrl, "/f")).text();
  return {
    document: await families((await documentCss(baseUrl, html)).hrefs),
    payload: await families(payloadStylesheets(payload)),
  };
}

const FONT_ORDER = [
  "rootFont",
  "layoutFont",
  "zFont",
  "aFont",
  "pageFont",
  "layoutLazyFont",
  "lazyFont",
];
const EXPECTED_FONT_STYLESHEET_ORDER = { document: FONT_ORDER, payload: FONT_ORDER };

// `/g`'s page has a font call whose options vinext can only read at runtime,
// then one it reads statically, and both set `--font-mixed`. Its inline rules
// follow linked stylesheets in the document, so both calls stay inline, in
// call order, and the later one's rule still wins the cascade.
async function mixedOwnerFonts(baseUrl: string) {
  const families = (css: string) => css.match(/\b(?:runtime|static)Font\b/g) ?? [];
  const html = await (await fetch(`${baseUrl}/g`)).text();
  expect(html).toContain("Page G");
  const { inline, hrefs } = await documentCss(baseUrl, html);
  const linked = await Promise.all(hrefs.map((href) => stylesheet(baseUrl, href)));
  return { inline: [...new Set(families(inline))], linked: linked.flatMap(families) };
}

const EXPECTED_MIXED_OWNER_FONTS = { inline: ["runtimeFont", "staticFont"], linked: [] };

const EXPECTED_FONT_CSS_REFERENCES = {
  sharedVariableOnRoot: ["rootFont"],
  fontFaceInDocument: 0,
  // The root layout's rule and `(a)`'s.
  fontFaceRulesLinked: 2,
  rootStylesheetLinked: true,
  fontFaceInPayload: 0,
  payloadLinksRootStylesheet: true,
};

// `/b`'s `@modal` slot intercepts `/b/x` and `/b/y`, each with a font of its
// own. A soft navigation from `/b` renders one of them, and its payload
// carries that intercept's fonts only, like the layer Next.js renders.
async function interceptPayloadFonts(baseUrl: string) {
  const observed = [];
  for (const pathname of ["/b/x", "/b/y"]) {
    const res = await fetchRsc(baseUrl, pathname, {
      headers: { "X-Vinext-Interception-Context": "/b" },
    });
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain(`Modal ${pathname.slice(-1).toUpperCase()}`);
    observed.push({ pathname, fonts: await payloadFonts(baseUrl, payload) });
  }
  return observed;
}

const EXPECTED_INTERCEPT_PAYLOADS = [
  { pathname: "/b/x", fonts: ["font-root", "font-b", "font-x"] },
  { pathname: "/b/y", fonts: ["font-root", "font-b", "font-y"] },
];

// Every page renders in the root layout, which loads a font of its own.
const EXPECTED_PAYLOADS = [
  { pathname: "/", fonts: ["font-root", "font-a"] },
  { pathname: "/b", fonts: ["font-root", "font-b"] },
  { pathname: "/c", fonts: ["font-root", "font-c"] },
  // /d's font is a client component's, so its payload carries only the root's.
  { pathname: "/d", fonts: ["font-root"] },
  { pathname: "/", fonts: ["font-root", "font-a"] },
];

const own = (pathname: string, font: string) => ({
  pathname,
  css: ["font-root", font],
  preloads: ["font-root", font],
  link: ["font-root", font],
});

const EXPECTED = [
  own("/", "font-a"),
  own("/b", "font-b"),
  own("/c", "font-c"),
  // A client component's font loads in the SSR graph.
  own("/d", "font-d"),
  own("/", "font-a"),
  // A route-miss 404 renders global-not-found on its own, without the root
  // layout, so it carries only global-not-found's font.
  { pathname: "/missing", css: ["font-gnf"], preloads: ["font-gnf"], link: ["font-gnf"] },
];

describe("App Router next/font is scoped to the requested route (production)", () => {
  let server: import("node:http").Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fs.rmSync(outDir, { recursive: true, force: true });
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      logLevel: "silent",
      build: { assetsInlineLimit: 0 },
    });
    await builder.buildApp();

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    }));
    const addr = server!.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 120000);

  afterAll(() => {
    server?.close();
  });

  it("links a cold next/dynamic server component's font CSS on its first request", async () => {
    expect(await coldDynamicOwnerCss(baseUrl)).toEqual(["font-root", "font-e"]);
  });

  it("answers each page with its own fonts in any request order", async () => {
    expect(await fontsInOrder(baseUrl)).toEqual(EXPECTED);
  });

  it("sends each route's server font rules with its client navigation payload", async () => {
    expect(await payloadFontsInOrder(baseUrl)).toEqual(EXPECTED_PAYLOADS);
  });

  it("sends only the rendered intercepting route's fonts with its payload", async () => {
    expect(await interceptPayloadFonts(baseUrl)).toEqual(EXPECTED_INTERCEPT_PAYLOADS);
  });

  it("links server font CSS from the document and payloads instead of carrying its rules", async () => {
    expect(await fontCssReferences(baseUrl)).toEqual(EXPECTED_FONT_CSS_REFERENCES);
  });

  it("links a route's font stylesheets in the order its modules import them", async () => {
    expect(await fontStylesheetOrder(baseUrl)).toEqual(EXPECTED_FONT_STYLESHEET_ORDER);
  });

  it("keeps a module's font calls in call order when one is read only at runtime", async () => {
    expect(await mixedOwnerFonts(baseUrl)).toEqual(EXPECTED_MIXED_OWNER_FONTS);
  });

  it("preloads the font files its linked CSS loads, byte-identical ones included", async () => {
    const files = await cssFontFiles(baseUrl, "/c");
    expect(files.filter(({ status, preloaded }) => status !== 200 || !preloaded)).toEqual([]);
  });
});

describe("App Router next/font is scoped to the requested route (dev)", () => {
  let server: ViteDevServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 120000);

  afterAll(async () => {
    await server?.close();
  });

  it("links a cold next/dynamic server component's font CSS on its first request", async () => {
    expect(await coldDynamicOwnerCss(baseUrl)).toEqual(["font-root", "font-e"]);
  });

  it("answers each page with its own fonts in any request order", async () => {
    expect(await fontsInOrder(baseUrl)).toEqual(EXPECTED);
  });

  it("sends each route's server font rules with its client navigation payload", async () => {
    expect(await payloadFontsInOrder(baseUrl)).toEqual(EXPECTED_PAYLOADS);
  });

  it("sends only the rendered intercepting route's fonts with its payload", async () => {
    expect(await interceptPayloadFonts(baseUrl)).toEqual(EXPECTED_INTERCEPT_PAYLOADS);
  });

  it("links server font CSS from the document and payloads instead of carrying its rules", async () => {
    expect(await fontCssReferences(baseUrl)).toEqual(EXPECTED_FONT_CSS_REFERENCES);
  });

  it("links a route's font stylesheets in the order its modules import them", async () => {
    expect(await fontStylesheetOrder(baseUrl)).toEqual(EXPECTED_FONT_STYLESHEET_ORDER);
  });

  it("keeps a module's font calls in call order when one is read only at runtime", async () => {
    expect(await mixedOwnerFonts(baseUrl)).toEqual(EXPECTED_MIXED_OWNER_FONTS);
  });
  it("links every server font stylesheet for a render whose owners are unknown", async () => {
    // A render the font lookup doesn't know carries every font: in dev too,
    // it links the stylesheets of every server owner, as the build's
    // manifest lists them all.
    const rsc = server!.environments.rsc as RunnableDevEnvironment;
    const every = (await rsc.runner.import("virtual:vinext-font-owners?stylesheets")) as {
      default: string[];
    };
    const linked: string[] = [];
    for (const pathname of ["/", "/b", "/f"]) {
      const html = await (await fetch(`${baseUrl}${pathname}`)).text();
      linked.push(
        ...(await documentCss(baseUrl, html)).hrefs.map((href) => href.replaceAll("&amp;", "&")),
      );
    }
    expect(linked.length).toBeGreaterThan(0);
    expect(every.default).toEqual(expect.arrayContaining(linked));
  });
});

// With resolve.preserveSymlinks, module ids keep the root's symlinked path, so
// the route files the owners are read from must keep it too. (A production
// build of a symlinked root can't resolve vinext's own dependencies under this
// repository's pnpm layout, so only dev runs here; both read the same ids.)
describe("App Router next/font through a symlinked root with resolve.preserveSymlinks (dev)", () => {
  const linkedRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-app-fonts-")), "app");
  let server: ViteDevServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fs.symlinkSync(FIXTURE_DIR, linkedRoot, "junction");
    ({ server, baseUrl } = await startFixtureServer(linkedRoot, {
      appRouter: true,
      resolve: { preserveSymlinks: true },
    }));
  }, 120000);

  afterAll(async () => {
    await server?.close();
    fs.rmSync(path.dirname(linkedRoot), { recursive: true, force: true });
  });

  it("answers each page with its own fonts in any request order", async () => {
    expect(await fontsInOrder(baseUrl)).toEqual(EXPECTED);
  });
});
