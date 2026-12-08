import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  buildKvBulkPutArgs,
  finalizeKvPrerenderOutput,
  readKvPrerenderOutput,
} from "../packages/cloudflare/src/cache/kv-prerender-output.js";
import { createKvKeySpace } from "../packages/cloudflare/src/cache/kv-key.js";
import { KVCacheHandler } from "../packages/cloudflare/src/cache/kv-data-adapter.runtime.js";
import {
  appIsrCacheKey,
  appIsrFallbackShellKey,
  pagesIsrCacheKey,
} from "../packages/vinext/src/server/isr-cache.js";

// cloudflare/vinext#562: with the KV data cache, a deploy populates KV with the
// routes the build prerendered, through Wrangler's bulk upload, as OpenNext
// does. The entries must be exactly what the runtime adapter stores, so a
// deployed Worker reads them as its own.

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(root: string, file: string, contents: string): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
}

function createServerDir(): string {
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-kv-prerender-"));
  roots.push(serverDir);
  const nextData = JSON.stringify({ props: { pageProps: { a: 1 } }, gsp: true });
  write(
    serverDir,
    "vinext-prerender.json",
    JSON.stringify({
      buildId: "build-kv",
      routes: [
        { route: "/about", status: "rendered", revalidate: 60, router: "app", tags: ["about"] },
        {
          route: "/blog/:slug",
          path: "/blog/[slug]",
          status: "rendered",
          revalidate: false,
          router: "app",
          fallback: true,
        },
        { route: "/legacy", status: "rendered", revalidate: 30, router: "pages" },
      ],
    }),
  );
  write(serverDir, "prerendered-routes/about.html", "<html>about</html>");
  write(serverDir, "prerendered-routes/about.rsc", "about-rsc");
  write(serverDir, "prerendered-routes/blog/[slug].html", "<html>shell</html>");
  write(
    serverDir,
    "prerendered-routes/legacy.html",
    `<html><script id="__NEXT_DATA__" type="application/json">${nextData}</script></html>`,
  );
  return serverDir;
}

/** A KV namespace double that keeps what `KVCacheHandler` writes and reads. */
function createKvNamespace(initial: Map<string, string>) {
  return {
    async get(key: string | string[]) {
      if (Array.isArray(key)) return new Map(key.map((k) => [k, initial.get(k) ?? null]));
      return initial.get(key) ?? null;
    },
    async put(key: string, value: string) {
      initial.set(key, value);
    },
    async delete(key: string) {
      initial.delete(key);
    },
    async list() {
      return { keys: [], list_complete: true };
    },
  };
}

describe("KV prerender output", () => {
  it("writes the build's prerendered routes as entries the runtime adapter reads", async () => {
    const serverDir = createServerDir();
    const manifest = await finalizeKvPrerenderOutput({
      serverDir,
      hasCdnAdapter: false,
      options: { appPrefix: "shop" },
    });
    expect(manifest).toMatchObject({ binding: "VINEXT_KV_CACHE", files: ["0.json"] });

    const output = readKvPrerenderOutput(serverDir)!;
    const bulk = JSON.parse(
      fs.readFileSync(path.join(output.dir, output.files[0]!), "utf8"),
    ) as Array<{ key: string; value: string; expiration_ttl: number; metadata?: object }>;
    const keySpace = createKvKeySpace("shop");
    const keys = bulk.map((entry) => entry.key).sort();
    expect(keys).toEqual(
      [
        keySpace.entryKey(appIsrCacheKey("/about", "html", "build-kv")),
        keySpace.entryKey(appIsrCacheKey("/about", "rsc", "build-kv")),
        keySpace.entryKey(appIsrFallbackShellKey("/blog/[slug]", "html", "build-kv")),
        keySpace.entryKey(pagesIsrCacheKey("/legacy", "build-kv")),
      ].sort(),
    );
    expect(bulk.every((entry) => entry.expiration_ttl >= 60)).toBe(true);

    // The runtime adapter reads the bulk entries back as its own.
    const store = new Map(bulk.map((entry) => [entry.key, entry.value]));
    const handler = new KVCacheHandler(createKvNamespace(store) as never, { appPrefix: "shop" });
    const about = await handler.get(appIsrCacheKey("/about", "html", "build-kv"));
    expect(about?.value).toMatchObject({ kind: "APP_PAGE", html: "<html>about</html>" });
    expect(about?.cacheControl).toMatchObject({ revalidate: 60 });
    const legacy = await handler.get(pagesIsrCacheKey("/legacy", "build-kv"));
    expect(legacy?.value).toMatchObject({ kind: "PAGES", pageData: { pageProps: { a: 1 } } });
  });

  it("leaves pages to a configured CDN adapter and keeps fallback shells", async () => {
    const serverDir = createServerDir();
    await finalizeKvPrerenderOutput({ serverDir, hasCdnAdapter: true, options: undefined });
    const output = readKvPrerenderOutput(serverDir)!;
    const bulk = JSON.parse(
      fs.readFileSync(path.join(output.dir, output.files[0]!), "utf8"),
    ) as Array<{ key: string }>;
    expect(bulk.map((entry) => entry.key)).toEqual([
      createKvKeySpace(undefined).entryKey(
        appIsrFallbackShellKey("/blog/[slug]", "html", "build-kv"),
      ),
    ]);
  });

  it("uploads to the configured binding in the remote namespace", () => {
    expect(
      buildKvBulkPutArgs("/out/0.json", {
        binding: "CACHE",
        config: "wrangler.jsonc",
        env: "staging",
      }),
    ).toEqual([
      "kv",
      "bulk",
      "put",
      "/out/0.json",
      "--binding",
      "CACHE",
      "--remote",
      "--config",
      "wrangler.jsonc",
      "--env",
      "staging",
    ]);
  });
});
