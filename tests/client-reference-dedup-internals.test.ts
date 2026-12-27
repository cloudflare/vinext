/**
 * experimental.clientReferenceDedup must not change which exports a client
 * reference gets. `fake-widget-lib` exports only ".", and its root renders
 * `InternalButton`, a "use client" component in `internal/button.js` that the
 * root does not re-export. The browser module behind that client reference has
 * to be the internal file itself, as it is without the option (and in Next.js,
 * where a client reference always loads its own file). Redirecting it to the
 * package root made the reference resolve to `undefined`, and hydration failed
 * with "Element type is invalid".
 */
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createServer, type ViteDevServer } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";
import { testCacheDir } from "./helpers.js";

const FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures/client-reference-dedup-internals");
const PROXY_URL_RE =
  /\/@id\/__x00__virtual:vite-rsc\/client-in-server-package-proxy\/[^"\\$]*internal%2Fbutton\.js/;
const IMPORT_RE = /\bfrom\s+"([^"]+)"/g;

let server: ViteDevServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

/**
 * Renders the page, finds the client reference to `internal/button.js` in the
 * inlined RSC payload, and returns the source of every module the browser
 * proxy for it imports.
 */
async function loadClientReferenceTargets(clientReferenceDedup: boolean): Promise<string[]> {
  server = await createServer({
    root: FIXTURE_ROOT,
    // The fixture has no package.json, so keep Vite's cache next to it rather
    // than in the repository root's node_modules.
    cacheDir: testCacheDir(FIXTURE_ROOT) ?? path.join(FIXTURE_ROOT, "node_modules/.vite"),
    configFile: false,
    plugins: [vinext({ appDir: FIXTURE_ROOT, experimental: { clientReferenceDedup } })],
    optimizeDeps: { holdUntilCrawlEnd: true, force: true },
    server: { host: "127.0.0.1", port: 0 },
    logLevel: "silent",
  });
  await server.listen();
  const addr = server.httpServer!.address();
  if (!addr || typeof addr !== "object") throw new Error("no server address");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const pageResponse = await fetch(`${baseUrl}/`);
  expect(pageResponse.status).toBe(200);
  const html = await pageResponse.text();
  const proxyUrl = PROXY_URL_RE.exec(html)?.[0];
  expect(proxyUrl).toBeDefined();

  const proxyResponse = await fetch(`${baseUrl}${proxyUrl}`);
  expect(proxyResponse.status).toBe(200);
  const proxyCode = await proxyResponse.text();

  const imports = [...new Set([...proxyCode.matchAll(IMPORT_RE)].map((match) => match[1]))];
  expect(imports.length).toBeGreaterThan(0);
  return Promise.all(
    imports.map(async (url) => {
      const response = await fetch(new URL(url, baseUrl));
      expect(response.status).toBe(200);
      return response.text();
    }),
  );
}

describe("clientReferenceDedup with a package's unexported client internals", () => {
  it("loads the internal file for its client reference without the option (control)", async () => {
    const targets = await loadClientReferenceTargets(false);
    expect(targets.some((code) => /export function InternalButton\b/.test(code))).toBe(true);
  }, 60_000);

  it("keeps the internal file for its client reference with the option", async () => {
    const targets = await loadClientReferenceTargets(true);
    expect(targets.some((code) => /export function InternalButton\b/.test(code))).toBe(true);
  }, 60_000);
});
