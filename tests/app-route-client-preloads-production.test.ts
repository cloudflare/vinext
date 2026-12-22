import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-route-client-preloads",
);

type ClientEvaluationMarker = { __vinextUnrelatedClientEvaluated?: boolean };

function unrelatedClientEvaluated(): boolean | undefined {
  return (globalThis as ClientEvaluationMarker).__vinextUnrelatedClientEvaluated;
}

type SharedEvaluationMarker = { __vinextSharedClientEvaluated?: boolean };

/** The hrefs of a document's stylesheet links, in document order. */
function stylesheetHrefs(html: string): string[] {
  return (html.match(/<link\b[^>]*\brel="stylesheet"[^>]*>/g) ?? []).map(
    (tag) => tag.match(/\bhref="([^"]+)"/)![1]!,
  );
}

/** A document's modulepreload links, in document order. */
function modulepreloadTags(html: string): string[] {
  return html.match(/<link\b[^>]*\brel="modulepreload"[^>]*>/g) ?? [];
}

/** The hrefs of a document's modulepreload links, sorted. */
function modulepreloadHrefs(html: string): string[] {
  return modulepreloadTags(html)
    .map((tag) => tag.match(/\bhref="([^"]+)"/)![1]!)
    .sort();
}

/** The modulepreload links without the fixture's CSP nonce. */
function unnoncedModulepreloads(html: string): string[] {
  return modulepreloadTags(html).filter((tag) => !tag.includes('nonce="vinext-test-nonce"'));
}

/** A response's first chunk and its whole body. */
async function readStream(url: string): Promise<{ first: string; html: string }> {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const first = decoder.decode((await reader.read()).value, { stream: true });
  let html = first;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    html += decoder.decode(chunk.value, { stream: true });
  }
  return { first, html };
}

// SSR loads only the client references of the route it renders, and waits for
// them before rendering, so the first request after `vinext start` renders
// the same document as every later one.
describe("App Router production SSR route client reference preloads", () => {
  let baseUrl = "";
  let fixtureDir = "";
  let server: import("node:http").Server | undefined;
  let coldHome = "";

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_SOURCE_DIR, "vinext-route-client-preloads-");
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    delete (globalThis as ClientEvaluationMarker).__vinextUnrelatedClientEvaluated;
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(fixtureDir, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    expect(address && typeof address === "object").toBeTruthy();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 120_000);

  afterAll(() => {
    server?.close();
    removeIsolatedFixtureSync(fixtureDir);
  });

  // Client CSS file names are hash-only (`css/[hash].css`), so find files by
  // content.
  const clientCssFiles = () => {
    const clientDir = path.join(fixtureDir, "dist", "client");
    return fs
      .readdirSync(clientDir, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".css"))
      .map((file) => ({
        href: `/${file.split(path.sep).join("/")}`,
        css: fs.readFileSync(path.join(clientDir, file), "utf8"),
      }));
  };
  const clientFileHref = (extension: string, content: string): string => {
    const clientDir = path.join(fixtureDir, "dist", "client");
    const file = fs
      .readdirSync(clientDir, { recursive: true, encoding: "utf8" })
      .find(
        (name) =>
          name.endsWith(extension) &&
          fs.readFileSync(path.join(clientDir, name), "utf8").includes(content),
      );
    expect(file, `${content} missing from client output`).toBeDefined();
    return `/${file!.split(path.sep).join("/")}`;
  };
  const cssHref = (rule: string): string => clientFileHref(".css", rule);
  // The `--css-group-winner` value of the last rule for `selector` across the
  // linked stylesheets, in document order: the one the browser applies.
  const winningRule = (html: string, selector: string): string | undefined => {
    const files = new Map(clientCssFiles().map(({ href, css }) => [href, css]));
    const rule = new RegExp(
      `${selector.replace(".", "\\.")}\\s*\\{[^}]*--css-group-winner:\\s*(\\w+)`,
      "g",
    );
    let winner: string | undefined;
    for (const href of stylesheetHrefs(html)) {
      for (const match of (files.get(href) ?? "").matchAll(rule)) winner = match[1];
    }
    return winner;
  };

  it("renders concurrent first requests in full", async () => {
    const responses = await Promise.all([fetch(`${baseUrl}/`), fetch(`${baseUrl}/`)]);

    for (const response of responses) {
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('data-testid="providers"');
      expect(html).toContain('data-testid="slow-counter"');
      expect(html).toContain('data-testid="first"');
      expect(html).toContain('data-testid="second"');
      coldHome ||= html;
    }
  });

  it("does not load the client code of a page the request does not render", () => {
    expect(unrelatedClientEvaluated()).toBeUndefined();
  });

  it("renders the same document once warm", async () => {
    const response = await fetch(`${baseUrl}/`);

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toBe(coldHome);
    // The siblings link separate stylesheets, in render order either way.
    expect(html.match(/<link\b[^>]*\brel="stylesheet"[^>]*>/g)).toHaveLength(2);
  });

  it("renders a route-miss 404's client components on a first request", async () => {
    const response = await fetch(`${baseUrl}/missing`);

    expect(response.status).toBe(404);
    expect(await response.text()).toContain('data-testid="not-found-note"');
    expect(unrelatedClientEvaluated()).toBeUndefined();
  });

  it("links a next/dynamic stylesheet with the dynamic precedence and nonce on a first request", async () => {
    const response = await fetch(`${baseUrl}/dynamic`);

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-testid="dynamic-widget"');
    // Client CSS file names are hash-only (`css/[hash].css`), so find the
    // widget's stylesheet by content.
    const clientDir = path.join(fixtureDir, "dist", "client");
    const widgetCss = fs
      .readdirSync(clientDir, { recursive: true, encoding: "utf8" })
      .find(
        (file) =>
          file.endsWith(".css") &&
          fs.readFileSync(path.join(clientDir, file), "utf8").includes("dynamic-widget"),
      );
    expect(widgetCss, "widget CSS missing from client output").toBeDefined();
    const widgetHref = `/${path.basename(widgetCss!)}"`;
    const stylesheets = (html.match(/<link\b[^>]*\brel="stylesheet"[^>]*>/g) ?? []).filter((tag) =>
      tag.includes(widgetHref),
    );
    // plugin-rsc links the same CSS (no nonce) when the widget renders; Fizz
    // keeps the first registration of an href, so the nonce-bearing
    // next/dynamic link has to come first.
    expect(stylesheets).toHaveLength(1);
    expect(stylesheets[0]).toContain('data-precedence="dynamic"');
    expect(stylesheets[0]).toContain('nonce="vinext-test-nonce"');
    expect(unrelatedClientEvaluated()).toBeUndefined();

    const warm = await (await fetch(`${baseUrl}/dynamic`)).text();
    const warmStylesheets = (warm.match(/<link\b[^>]*\brel="stylesheet"[^>]*>/g) ?? []).filter(
      (tag) => tag.includes(widgetHref),
    );
    expect(warmStylesheets).toEqual(stylesheets);
  });

  // Issue #3728. Next.js 16 (webpack and Turbopack) links the page's CSS, its
  // Client Components' included, in the shell of both routes. Another route
  // (/loading-css/lazy-viewer) imports the viewer through next/dynamic.
  it.each([
    ["/loading-css/async-page", false],
    ["/loading-css/async-loading", true],
  ])(
    "links the stylesheet of a page's client component in the shell, under loading.js or not (%s)",
    async (route, showsFallback) => {
      const href = cssHref("--loading-css-viewer");
      for (const label of ["cold", "warm"]) {
        const { first, html } = await readStream(`${baseUrl}${route}`);
        expect(html, label).toContain('data-testid="loading-css-viewer"');
        // Under loading.js the shell flushes before the page renders.
        expect(first.includes('data-testid="loading-css-fallback"'), label).toBe(showsFallback);
        expect(first.includes('data-testid="loading-css-viewer"'), label).toBe(!showsFallback);
        // Not only a late preload, which reveals the content unstyled.
        const stylesheets = (html.match(/<link\b[^>]*\brel="stylesheet"[^>]*>/g) ?? []).filter(
          (tag) => tag.includes(`href="${href}"`),
        );
        expect(stylesheets, label).toHaveLength(1);
        expect(stylesheets[0], label).toContain('crossorigin=""');
        expect(first, label).toContain(stylesheets[0]);
      }
    },
  );

  it("links a page's client component stylesheets in import order, under loading.js", async () => {
    const firstHref = cssHref("--loading-css-cascade-first");
    const secondHref = cssHref("--loading-css-cascade-second");
    expect(firstHref).not.toBe(secondHref);
    for (const label of ["cold", "warm"]) {
      const { first, html } = await readStream(`${baseUrl}/loading-css/cascade`);
      expect(first, label).toContain('data-testid="loading-css-cascade-fallback"');
      expect(html, label).toContain('data-testid="loading-css-cascade-second"');
      // The route's not-found boundary preloads Second first; the page
      // imports it last, so its rule wins.
      const hrefs = stylesheetHrefs(first);
      expect(hrefs.indexOf(firstHref), label).toBeGreaterThanOrEqual(0);
      expect(hrefs.indexOf(secondHref), label).toBeGreaterThan(hrefs.indexOf(firstHref));
      expect(winningRule(first, ".loading-css-cascade"), label).toBe("second");
    }
  });

  // Issue #4735. Next.js 16.2.7 (webpack and Turbopack) links the CSS of a
  // segment as React reaches it: in the shell for the async layout's, but
  // only in the loading.js boundary's reveal for the page's below it, so the
  // fallback paints without waiting for it.
  it("links a page's client component stylesheet below an async layout in the boundary's reveal", async () => {
    const panelHref = cssHref("--loading-css-async-layout-panel");
    const noteHref = cssHref("--loading-css-async-layout-note");
    expect(panelHref).not.toBe(noteHref);
    for (const label of ["cold", "warm"]) {
      const { first, html } = await readStream(`${baseUrl}/loading-css/async-layout/inner`);
      // The shell flushes with the fallback before the async layout resolves.
      expect(first, label).toContain('data-testid="loading-css-async-layout-fallback"');
      expect(first, label).not.toContain('data-testid="loading-css-async-layout-panel"');
      expect(html, label).toContain('data-testid="loading-css-async-layout-panel"');
      // The async layout's own CSS still blocks the shell.
      expect(stylesheetHrefs(first), label).toContain(noteHref);
      expect(stylesheetHrefs(html), label).not.toContain(panelHref);
      // React holds the boundary's reveal until the page's CSS loads, linked
      // with the CSP nonce, as Next.js links a segment's CSS.
      const reveal = html.match(/\$RR\("[^"]*","[^"]*",(\[\[.*?\]\])\)/)?.[1];
      expect(reveal, label).toBeDefined();
      expect(JSON.parse(reveal!), label).toEqual([
        [panelHref, "vite-rsc/client-reference", "crossorigin", "", "nonce", "vinext-test-nonce"],
      ]);
    }
  });

  // A parallel slot's layout is its own segment in Next.js, so the slot
  // page's CSS below an async @slot/layout.tsx also waits for the reveal.
  it("links a slot page's client component stylesheet below an async slot layout in the boundary's reveal", async () => {
    const panelHref = cssHref("--loading-css-async-slot-panel");
    for (const label of ["cold", "warm"]) {
      const { first, html } = await readStream(`${baseUrl}/loading-css/async-slot`);
      expect(first, label).toContain('data-testid="loading-css-async-slot-fallback"');
      expect(first, label).not.toContain('data-testid="loading-css-async-slot-panel"');
      expect(html, label).toContain('data-testid="loading-css-async-slot-main"');
      expect(html, label).toContain('data-testid="loading-css-async-slot-panel"');
      expect(stylesheetHrefs(html), label).not.toContain(panelHref);
      const reveals = Array.from(
        html.matchAll(/\$RR\("[^"]*","[^"]*",(\[\[.*?\]\])\)/g),
        (match) => JSON.parse(match[1]!) as string[][],
      );
      expect(
        reveals.flat().map((stylesheet) => stylesheet[0]),
        label,
      ).toEqual([panelHref]);
    }
  });

  // A loading.js fallback can render a streamed component the page below
  // the async layout imports too. Its stylesheet then links with the shell
  // the fallback paints in, as before, not with the boundary's reveal.
  it("links a streamed component's stylesheet in the shell when the loading.js fallback renders it", async () => {
    const href = cssHref("--loading-css-shared-spinner");
    const url = `${baseUrl}/loading-css/async-layout-shared/inner`;
    // A cold render waits for the fallback's component before its shell.
    const cold = await readStream(url);
    expect(cold.html).toContain('data-testid="loading-css-shared-page"');
    expect(stylesheetHrefs(cold.first)).toContain(href);
    for (const label of ["warm", "warm again"]) {
      const { first, html } = await readStream(url);
      expect(first, label).toContain('data-testid="loading-css-shared-spinner"');
      expect(first, label).not.toContain('data-testid="loading-css-shared-page"');
      expect(html, label).toContain('data-testid="loading-css-shared-page"');
      expect(stylesheetHrefs(first), label).toContain(href);
    }
  });

  it("links no stylesheet of the page or layouts a parent not-found boundary replaces", async () => {
    const hrefs = [cssHref("--loading-css-missing-layout"), cssHref("--loading-css-missing-page")];
    for (const label of ["cold", "warm"]) {
      const response = await fetch(`${baseUrl}/loading-css/missing`);
      expect(response.status, label).toBe(404);
      const html = await response.text();
      expect(html, label).toContain('data-testid="not-found-note"');
      for (const href of hrefs) expect(html, label).not.toContain(`href="${href}"`);
    }
  });

  it("links no stylesheet of a slot page its own not-found boundary replaces", async () => {
    const mainHref = cssHref("--loading-css-slot-main");
    const panelHref = cssHref("--loading-css-slot-panel");
    expect(mainHref).not.toBe(panelHref);
    for (const label of ["cold", "warm"]) {
      const response = await fetch(`${baseUrl}/loading-css/slot`);
      const html = await response.text();
      expect(html, label).toContain('data-testid="slot-panel-not-found"');
      expect(html, label).toContain('data-testid="slot-main-note"');
      // The route's page still renders, and links its stylesheet.
      expect(stylesheetHrefs(html), label).toContain(mainHref);
      expect(html, label).not.toContain(`href="${panelHref}"`);
    }
  });

  it("links no stylesheet of the route in the error document a shell error sends", async () => {
    const href = cssHref("--shell-error-note");
    for (const label of ["cold", "warm"]) {
      const response = await fetch(`${baseUrl}/shell-error`);
      expect(response.status, label).toBe(500);
      const html = await response.text();
      expect(html, label).toContain("__next_error__");
      // The page imports the note, but doesn't render it here.
      expect(html, label).not.toContain(`href="${href}"`);
    }
  });

  // The stylesheets a document ends with once hydrated: its own, then those of
  // each module chunk its Flight data names, which the client reference loader
  // appends to <head> as React loads the chunk, whether the reference renders
  // or not (an unrendered boundary's row is in the data too).
  const hydratedStylesheetHrefs = (html: string): string[] => {
    const { appClientReferenceChunks } = JSON.parse(
      fs.readFileSync(
        path.join(fixtureDir, "dist", "client", "vinext-client-entry-manifest.json"),
        "utf8",
      ),
    ) as { appClientReferenceChunks: { modules: { file: string; css: string[] }[] } };
    const cssByFile = new Map(appClientReferenceChunks.modules.map(({ file, css }) => [file, css]));
    const hrefs = stylesheetHrefs(html);
    for (const match of html.matchAll(/\\?"m\/([^"\\]+\.js)/g)) {
      for (const css of cssByFile.get(match[1]!) ?? []) {
        const href = css.startsWith("/") ? css : `/${css}`;
        if (!hrefs.includes(href)) hrefs.push(href);
      }
    }
    return hrefs;
  };

  // The page imports a client component it renders only with `?note`; its
  // not-found boundary renders another, whose global rule has the same
  // specificity. The page's rule must win once the document hydrates.
  it("keeps a page's client component rule ahead of its unrendered not-found boundary's", async () => {
    const files = new Map(clientCssFiles().map(({ href, css }) => [href, css]));
    for (const [label, query] of [
      ["cold", ""],
      ["warm", ""],
      ["rendered", "?note"],
    ]) {
      const response = await fetch(`${baseUrl}/loading-css/grouped${query}`);
      expect(response.status, label).toBe(200);
      const html = await response.text();
      expect(html.includes('data-testid="loading-css-grouped-note"'), label).toBe(query !== "");
      let winner: string | undefined;
      for (const href of hydratedStylesheetHrefs(html)) {
        for (const match of (files.get(href) ?? "").matchAll(
          /\.loading-css-grouped\s*\{[^}]*--css-group-winner:\s*(\w+)/g,
        )) {
          winner = match[1];
        }
      }
      expect(winner, label).toBe("page");
    }
  });

  it("streams a client component that awaits at its top level, as Next.js does", async () => {
    const read = () => readStream(`${baseUrl}/streamed`);

    const cold = await read();
    // The shell carries the fallback; the panel streams in once it loads.
    expect(cold.first).toContain('data-testid="streamed-fallback"');
    expect(cold.first).not.toContain('data-testid="streamed-panel"');
    expect(cold.first).toContain('data-testid="badge"');
    expect(cold.html).toContain('data-testid="streamed-panel"');

    const warm = await read();
    expect(warm.first).toContain('data-testid="streamed-panel"');
    // The panel's stylesheet links in import order, as Turbopack's do, just
    // ahead of the badge's, loaded or not, so both renders link the same.
    expect(stylesheetHrefs(cold.first)).toEqual(stylesheetHrefs(warm.first));
    // The first chunk hints the panel's script, loaded or not.
    const panelJs = clientFileHref(".js", "streamed-panel");
    expect(modulepreloadHrefs(cold.first)).toContain(panelJs);
    expect(modulepreloadHrefs(cold.first)).toEqual(modulepreloadHrefs(warm.first));
    expect(unnoncedModulepreloads(cold.html)).toEqual([]);
    expect(unnoncedModulepreloads(warm.html)).toEqual([]);
    const clientDir = path.join(fixtureDir, "dist", "client");
    const cssFile = (rule: string) =>
      fs
        .readdirSync(clientDir, { recursive: true, encoding: "utf8" })
        .find(
          (file) =>
            file.endsWith(".css") &&
            fs.readFileSync(path.join(clientDir, file), "utf8").includes(rule),
        );
    const panelCss = cssFile(".streamed-panel");
    const badgeCss = cssFile(".streamed-badge");
    expect(panelCss, "panel CSS missing from client output").toBeDefined();
    expect(badgeCss, "badge CSS missing from client output").toBeDefined();
    // /streamed/also renders the panel too, so it isn't grouped with the badge.
    expect(panelCss).not.toBe(badgeCss);
    const hrefs = stylesheetHrefs(cold.first);
    const panelIndex = hrefs.findIndex((href) => href.endsWith(`/${path.basename(panelCss!)}`));
    const badgeIndex = hrefs.findIndex((href) => href.endsWith(`/${path.basename(badgeCss!)}`));
    expect(panelIndex).toBeGreaterThanOrEqual(0);
    expect(badgeIndex).toBeGreaterThan(panelIndex);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("streams a client component importing a top-level-await module from a package without sideEffects", async () => {
    const cold = await readStream(`${baseUrl}/side-effects/undeclared`);

    expect(cold.first).toContain('data-testid="side-effects-fallback"');
    expect(cold.first).not.toContain('data-testid="side-effects-label"');
    expect(cold.html).toContain('data-testid="side-effects-label"');
  });

  it("waits for a client component importing a top-level-await module from a sideEffects: false package", async () => {
    // The emitted output can't tell whether Rolldown dropped this import of a
    // module its package declares free of side effects, so the build doesn't
    // count that module's await, and the render waits for the component.
    // Next.js streams it; this pins the conservative fallback.
    const cold = await readStream(`${baseUrl}/side-effects/declared`);

    expect(cold.first).toContain('data-testid="side-effects-label"');
    expect(cold.first).not.toContain('data-testid="side-effects-fallback"');
  });

  it("streams a layout's top-level-await client component while the page's renders", async () => {
    const cold = await readStream(`${baseUrl}/layout-streamed`);

    expect(cold.first).toContain('data-testid="layout-fallback"');
    expect(cold.first).not.toContain('data-testid="layout-panel"');
    expect(cold.first).toContain('data-testid="page-note"');
    expect(cold.html).toContain('data-testid="layout-panel"');

    const warm = await readStream(`${baseUrl}/layout-streamed`);
    expect(warm.first).toContain('data-testid="layout-panel"');
    expect(stylesheetHrefs(cold.first)).toEqual(stylesheetHrefs(warm.first));
    // The layout's references come before the page's, as in both Next.js
    // bundlers.
    const hrefs = stylesheetHrefs(cold.first);
    const panelIndex = hrefs.indexOf(cssHref(".layout-panel"));
    const noteIndex = hrefs.indexOf(cssHref(".page-note"));
    expect(panelIndex).toBeGreaterThanOrEqual(0);
    expect(noteIndex).toBeGreaterThan(panelIndex);
  });

  it("links a streamed component's stylesheet in import order, not render order, on concurrent first requests", async () => {
    const colds = await Promise.all([1, 2, 3].map(() => readStream(`${baseUrl}/import-order`)));
    const warm = await readStream(`${baseUrl}/import-order`);

    const slowHref = cssHref(".import-order-slow");
    const fastHref = cssHref(".import-order-fast");
    expect(slowHref).not.toBe(fastHref);
    for (const cold of colds) {
      expect(cold.first).toContain('data-testid="import-order-fallback"');
      expect(cold.first).not.toContain('data-testid="import-order-slow"');
      expect(cold.first).toContain('data-testid="import-order-fast"');
      expect(cold.html).toContain('data-testid="import-order-slow"');
      const hrefs = stylesheetHrefs(cold.first);
      expect(new Set(hrefs).size).toBe(hrefs.length);
      expect(hrefs).toEqual(stylesheetHrefs(warm.first));
    }
    // Slow renders first but is imported second. Next.js's Turbopack build
    // links in import order (its webpack build would link Slow first).
    const hrefs = stylesheetHrefs(warm.first);
    expect(hrefs.indexOf(fastHref)).toBeGreaterThanOrEqual(0);
    expect(hrefs.indexOf(slowHref)).toBeGreaterThan(hrefs.indexOf(fastHref));
  });

  // The Flight client may read a client reference just after React writes
  // the shell's head, before the stream transform splices the streamed
  // links in. React can then only preload what that read links, so the
  // splice must still link it. Whether a read lands there depends on timing,
  // so this renders the page many times.
  it("links streamed and later components' stylesheets in the head when a reference is read just after the shell", async () => {
    const panelHref = cssHref(".race-panel");
    const lateHref = cssHref(".race-late");
    expect(panelHref).not.toBe(lateHref);
    const failures: string[] = [];
    for (let delay = 0; delay <= 4; delay++) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const html = await (await fetch(`${baseUrl}/streamed-race?delay=${delay}`)).text();
        expect(html).toContain('data-testid="race-panel"');
        expect(html).toContain('data-testid="race-late"');
        const headHrefs = stylesheetHrefs(html.slice(0, html.indexOf("</head>")));
        expect(new Set(headHrefs).size).toBe(headHrefs.length);
        const missing = [
          ["panel", panelHref],
          ["late", lateHref],
        ].filter(([, href]) => !headHrefs.includes(href!));
        if (missing.length > 0) {
          const names = missing.map(([name]) => name).join(", ");
          failures.push(`delay=${delay} attempt=${attempt}: ${names}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it.each([
    // Turbopack's order: the component imported last wins (webpack's build
    // lets the top-level-await one win here).
    ["slow-first", "fast"],
    ["slow-second", "slow"],
  ])(
    "applies the rule of the component imported last when two in one group share a selector (%s)",
    async (route, winner) => {
      const cold = await readStream(`${baseUrl}/css-group/${route}`);
      const warm = await readStream(`${baseUrl}/css-group/${route}`);

      expect(cold.first).toContain('data-testid="css-group-fallback"');
      expect(winningRule(cold.first, `.css-group-${route}`)).toBe(winner);
      expect(winningRule(warm.first, `.css-group-${route}`)).toBe(winner);
    },
  );

  it("passes a top-level-await client module's function export as a prop", async () => {
    for (const label of ["cold", "warm"]) {
      const { html } = await readStream(`${baseUrl}/value-prop`);
      expect(html, label).toContain(">formatted:42<");
    }
  });

  it("loads another route's client code on that route's first request", async () => {
    const response = await fetch(`${baseUrl}/other`);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('data-testid="unrelated"');
    expect(unrelatedClientEvaluated()).toBe(true);
  });

  it("evaluates a client module two routes share on the first request that renders it", async () => {
    // Every route above has rendered by now; none of them renders the note.
    expect((globalThis as SharedEvaluationMarker).__vinextSharedClientEvaluated).toBeUndefined();

    const response = await fetch(`${baseUrl}/shared/two`);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('data-testid="shared-note"');
    expect((globalThis as SharedEvaluationMarker).__vinextSharedClientEvaluated).toBe(true);
  });

  it("links client components' stylesheets as anonymous when crossOrigin is unset", async () => {
    // Vite's preload helper links a lazily imported component's stylesheet as
    // anonymous, which would fail the CORS check on a no-cors copy the browser
    // cached.
    //
    // The shell links /streamed's panel stylesheet ahead of the badge's, and
    // /streamed/also's in the head; the rest link as the render reads them.
    for (const route of ["/", "/streamed", "/streamed/also", "/layout-streamed/nested"]) {
      const html = await (await fetch(`${baseUrl}${route}`)).text();
      const stylesheets = (html.match(/<link\b[^>]*\brel="stylesheet"[^>]*>/g) ?? []).filter(
        (tag) => tag.includes('data-precedence="vite-rsc/client-reference"'),
      );
      expect(stylesheets.length, route).toBeGreaterThan(0);
      for (const tag of stylesheets) expect(tag, route).toContain('crossorigin=""');
    }
  });

  it("hints every script once, with the CSP nonce", async () => {
    // plugin-rsc hints a client component's scripts without the nonce, which
    // the fixture's `script-src 'nonce-…'` policy blocks.
    for (const route of [
      "/",
      "/dynamic",
      "/streamed/also",
      "/layout-streamed/nested",
      "/shared/one",
    ]) {
      for (const pass of ["first", "second"]) {
        const html = await (await fetch(`${baseUrl}${route}`)).text();
        const hrefs = modulepreloadHrefs(html);
        expect(hrefs.length, `${route} (${pass})`).toBeGreaterThan(1);
        expect(unnoncedModulepreloads(html), `${route} (${pass})`).toEqual([]);
        // next/dynamic links the widget's chunk again, as plugin-rsc hints it.
        if (route !== "/dynamic")
          expect(new Set(hrefs).size, `${route} (${pass})`).toBe(hrefs.length);
      }
    }
  });

  it("preloads the RouteManifest chunk the browser entry imports, at low priority", async () => {
    // A dynamic import() is fetched at high priority; the preload keeps the
    // browser entry's import of the manifest off the document's bandwidth.
    const href = clientFileHref(".js", '"routes":[');
    for (const route of ["/", "/streamed/also"]) {
      const html = await (await fetch(`${baseUrl}${route}`)).text();
      const preload = modulepreloadTags(html).filter((tag) => tag.includes(`href="${href}"`));
      expect(preload, route).toHaveLength(1);
      expect(preload[0], route).toContain('fetchPriority="low"');
    }
  });

  it("names each client reference's chunks in its Flight row, not in the browser entry", async () => {
    // The browser entry once held a loader per client component in the app
    // (#4179): every page downloaded them all, and an added component changed
    // the entry's hash. As in Next.js, each reference's Flight row names the
    // chunks it loads instead.
    const clientDir = path.join(fixtureDir, "dist", "client");
    const { appBrowserEntry, appClientReferenceChunks } = JSON.parse(
      fs.readFileSync(path.join(clientDir, "vinext-client-entry-manifest.json"), "utf8"),
    ) as {
      appBrowserEntry: string;
      appClientReferenceChunks?: {
        references: Record<string, number>;
        modules: { file: string }[];
      };
    };
    expect(appClientReferenceChunks).toBeDefined();
    const moduleFiles = appClientReferenceChunks!.modules.map((module) => module.file);
    expect(moduleFiles.length).toBeGreaterThan(1);
    const buildManifest = JSON.parse(
      fs.readFileSync(path.join(clientDir, ".vite", "manifest.json"), "utf8"),
    ) as Record<string, { file: string; imports?: string[] }>;
    const queue = Object.keys(buildManifest).filter(
      (key) => buildManifest[key]!.file === appBrowserEntry,
    );
    expect(queue).toHaveLength(1);
    const eager = new Set<string>();
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
      const chunk = buildManifest[key]!;
      if (eager.has(chunk.file)) continue;
      eager.add(chunk.file);
      queue.push(...(chunk.imports ?? []));
    }
    // plugin-rsc's reference loaders: `"6a092ae781cf":async()=>{...}`.
    // The minifier drops the quotes of keys that start with a letter.
    const loader = /[{,]"?[0-9a-f]{12}"?:async\(\)=>/;
    for (const file of eager) {
      expect(moduleFiles, file).not.toContain(file);
      const code = fs.readFileSync(path.join(clientDir, file), "utf8");
      expect(code, file).not.toMatch(loader);
      for (const moduleFile of moduleFiles) {
        expect(code, file).not.toContain(path.posix.basename(moduleFile));
      }
    }

    // The document's Flight data names the module chunk of each reference the
    // page renders, which SSR modulepreloads.
    for (const route of ["/", "/streamed/also"]) {
      const html = await (await fetch(`${baseUrl}${route}`)).text();
      expect(html, route).not.toContain("__VINEXT_CLIENT_REFERENCE_REGISTRY__");
      const named = [...html.matchAll(/\\?"m\/([^"\\]+\.js)/g)].map((match) => match[1]!);
      expect(named.length, route).toBeGreaterThan(0);
      const preloads = modulepreloadHrefs(html);
      for (const file of named) {
        expect(moduleFiles, route).toContain(file);
        expect(preloads, route).toContain(`/${file}`);
      }
    }
  });

  it("loads every module script at low priority, like Next.js's async scripts", async () => {
    // Browsers fetch module scripts at high priority unless told otherwise.
    // The shell-error document is built by hand, without React's hints.
    for (const route of ["/", "/dynamic", "/streamed/also", "/shared/one", "/shell-error"]) {
      const html = await (await fetch(`${baseUrl}${route}`)).text();
      const lowPreloads = new Set(
        modulepreloadTags(html)
          .filter((tag) => tag.includes('fetchPriority="low"'))
          .map((tag) => tag.match(/\bhref="([^"]+)"/)![1]!),
      );
      const scripts = (html.match(/<script\b[^>]*>/gi) ?? []).filter(
        (tag) => tag.includes('type="module"') && tag.includes(" src="),
      );
      if (route === "/shell-error") {
        // Only the bootstrap module script.
        expect(html, route).toContain("__next_error__");
        expect(scripts.length, route).toBe(1);
      } else {
        // React's bootstrap script and the client entry's preinitialized chunks.
        expect(scripts.length, route).toBeGreaterThan(1);
      }
      for (const tag of scripts) {
        const src = tag.match(/\bsrc="([^"]+)"/)![1]!;
        // React's bootstrap module script reuses its low-priority preload.
        expect(
          tag.includes('fetchPriority="low"') || lowPreloads.has(src),
          `${route}: ${tag}`,
        ).toBe(true);
      }
      expect(
        modulepreloadTags(html).filter((tag) => !tag.includes('fetchPriority="low"')),
        route,
      ).toEqual([]);
    }
  });
});
