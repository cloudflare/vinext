/**
 * Local workerd check for #4162: a cancel/auto-HEAD that aborts a stream
 * producer must drain the work registered by that producer before the request
 * closes. The producer waits on an event-type Promise.race, so its refresh
 * lands after the abort callback returns.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startWorkerdWorker, type WorkerdWorker } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/abort-race-worker");
const CLOUDFLARE_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-app-basic/node_modules",
);

type CloudflarePluginFactory = (options: {
  viteEnvironment: { name: string; childEnvironments: string[] };
}) => import("vite").Plugin;

describe("abort-woken producer on the Cloudflare Workers runtime", () => {
  let root = "";
  let worker: WorkerdWorker | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-abort-race-worker-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    await fs.writeFile(
      path.join(root, "wrangler.jsonc"),
      JSON.stringify({
        name: "vinext-abort-race-worker-fixture",
        compatibility_date: "2026-04-01",
        compatibility_flags: ["nodejs_compat"],
        main: "./worker/index.ts",
        assets: { not_found_handling: "none", binding: "ASSETS" },
      }),
    );
    await fs.mkdir(path.join(root, "worker"), { recursive: true });
    await fs.writeFile(
      path.join(root, "worker/index.ts"),
      'import handler from "vinext/server/fetch-handler";\n\nexport default handler;\n',
    );
    const cacheHandlerPath = path.resolve(
      import.meta.dirname,
      "../packages/vinext/src/shims/cache-handler.ts",
    );
    const cacheAdapterPath = path.join(root, "late-cache-adapter.ts");
    await fs.writeFile(
      cacheAdapterPath,
      `import { MemoryCacheHandler } from ${JSON.stringify(cacheHandlerPath)};

export default function createLateCacheAdapter() {
  const inner = new MemoryCacheHandler();
  return {
    get: (...args: Parameters<typeof inner.get>) => inner.get(...args),
    set: (...args: Parameters<typeof inner.set>) => inner.set(...args),
    async revalidateTag(tags: string | string[], durations?: { expire?: number }) {
      const list = Array.isArray(tags) ? tags : [tags];
      if (list.includes("late-worker")) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await inner.revalidateTag(tags, durations);
    },
  };
}
`,
    );
    const cloudflarePluginPath = path.join(
      root,
      "node_modules/@cloudflare/vite-plugin/dist/index.mjs",
    );
    const { cloudflare } = (await import(pathToFileURL(cloudflarePluginPath).href)) as {
      cloudflare: CloudflarePluginFactory;
    };
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [
        vinext({ appDir: root, cache: { data: { adapter: cacheAdapterPath } } }),
        cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
      ],
      logLevel: "silent",
    });
    await builder.buildApp();
    worker = await startWorkerdWorker(root, path.join(root, "dist/server/wrangler.json"));
    baseUrl = worker.baseUrl;
  }, 180_000);

  afterAll(async () => {
    await worker?.teardown();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("drains an abort-woken producer before an auto HEAD returns", async () => {
    await fetch(`${baseUrl}/api/abort-race?reset=1`);
    const before = (await (await fetch(`${baseUrl}/api/abort-race?check=1`)).json()) as {
      value: number;
    };
    expect(before.value).toBe(0);

    const head = await fetch(`${baseUrl}/api/abort-race`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    const afterHead = (await (await fetch(`${baseUrl}/api/abort-race?check=1`)).json()) as {
      value: number;
    };
    expect(afterHead.value).toBe(1);
  }, 30_000);
});
