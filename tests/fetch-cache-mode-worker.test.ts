/**
 * #5270: a segment fetchCache mode that resolves to "force-cache" (the
 * default for `dynamic = "error"`, or `fetchCache = "force-cache"`) must not
 * reach the runtime's native fetch as `cache: "force-cache"`. workerd rejects
 * every cache mode but "no-store" (and "no-cache" behind a flag) with
 * `TypeError: Unsupported cache mode`. Next.js never writes the segment mode
 * into the request's init, and deletes `init.cache` on the edge runtime
 * because Cloudflare Workers throws on it (server/lib/patch-fetch.ts). vinext
 * drops a caller's own unsupported mode on workerd the same way.
 */
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, sourceVinextWorkerDeps, testCacheDir } from "./helpers.js";

const CF_APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/cf-app-basic");
const CLOUDFLARE_NODE_MODULES = path.join(CF_APP_FIXTURE_DIR, "node_modules");

type CloudflarePluginFactory = (options: {
  viteEnvironment: { name: string; childEnvironments: string[] };
}) => import("vite").Plugin;

async function readResult(url: URL): Promise<string> {
  const response = await fetch(url);
  const html = await response.text();
  return (
    html.match(/<p id="fetch-cache-mode-result">([\s\S]*?)<\/p>/)?.[1] ??
    `status ${response.status}`
  );
}

describe("segment fetchCache modes on the Workers runtime in dev", () => {
  let root = "";
  let server: ViteDevServer | undefined;
  let upstream: http.Server | undefined;
  let baseUrl = "";
  // Requests the upstream server received, by path. Each one answers with its
  // path's running count, so a data-cache hit shows as a repeated count.
  const upstreamHits = new Map<string, number>();

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://upstream").pathname;
      const hits = (upstreamHits.get(pathname) ?? 0) + 1;
      upstreamHits.set(pathname, hits);
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(String(hits));
      });
    });
    await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve));
    const upstreamAddress = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${typeof upstreamAddress === "object" && upstreamAddress ? upstreamAddress.port : 0}/`;

    root = await createIsolatedFixture(
      CF_APP_FIXTURE_DIR,
      "vinext-fetch-cache-mode-worker-dev-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as { cloudflare: CloudflarePluginFactory };
    server = await createServer({
      root,
      cacheDir: testCacheDir(root),
      configFile: false,
      define: {
        "process.env.VINEXT_FETCH_CACHE_MODE_PROBE_URL": JSON.stringify(upstreamUrl),
      },
      plugins: [
        vinext({ appDir: root }),
        cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
        sourceVinextWorkerDeps(),
      ],
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    await server.listen();
    const address = server.httpServer?.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    // A cold dependency cache can fail the first request while Vite optimizes
    // the Worker's dependencies. Wait until a page renders once.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await fetch(new URL("/about", baseUrl));
      await response.arrayBuffer();
      if (response.ok) break;
    }
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it.each([
    ["no segment config (control)", "auto"],
    ['dynamic = "error"', "dynamic-error"],
    ['fetchCache = "force-cache"', "force-cache"],
    ['no segment config and an explicit cache: "force-cache"', "explicit-force-cache"],
  ])(
    "a server-side fetch on a page with %s reaches the upstream server",
    async (_, name) => {
      expect(await readResult(new URL(`/fetch-cache-mode/${name}`, baseUrl))).toBe("ok:1");
      expect(upstreamHits.get(`/${name}`)).toBe(1);
    },
    60_000,
  );

  it("keys a body built into a Request on the caller's cache mode", async () => {
    // force-cache and reload, each with next.revalidate, are two data-cache
    // entries, as in Next.js's generateCacheKey, even though workerd's
    // Request can't hold force-cache or reload.
    expect(await readResult(new URL("/fetch-cache-mode/non-keyable-body", baseUrl))).toBe("ok:1,2");
    expect(upstreamHits.get("/non-keyable-body")).toBe(2);
  }, 60_000);
});
