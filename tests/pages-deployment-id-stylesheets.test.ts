/**
 * With a deployment ID, the client must not load a stylesheet the server
 * already linked a second time.
 *
 * The server renders `_app`'s stylesheet links with `?dpl=`, and the client
 * chunk that loads the page preloads the same stylesheets. Vite's preload
 * helper skips a stylesheet only when a link with the same URL exists, so an
 * unversioned URL in the chunk appended a second link after everything the
 * server rendered in the head, which then overrode later head styles (such as
 * styled-jsx's).
 *
 * Next.js links each stylesheet once, with the deployment query:
 * test/e2e/css-features/css-and-styled-jsx.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/css-features/css-and-styled-jsx.test.ts
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { build } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-css-adoption");
const DEPLOYMENT_ID = "dpl_stylesheets";

async function readClientJavaScript(dir: string): Promise<string> {
  const files = (await fs.readdir(dir, { recursive: true })).filter((file) => file.endsWith(".js"));
  const sources = await Promise.all(files.map((file) => fs.readFile(path.join(dir, file), "utf8")));
  return sources.join("\n");
}

describe("Pages Router stylesheets with a deployment ID", () => {
  let outDir: string;
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-dpl-stylesheets-"));
    await fs.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(outDir, "node_modules"),
      "junction",
    );
    for (const config of [
      {
        outDir: path.join(outDir, "server"),
        ssr: "virtual:vinext-server-entry",
        rolldownOptions: { output: { entryFileNames: "entry.js" } },
      },
      {
        outDir: path.join(outDir, "client"),
        manifest: true,
        ssrManifest: true,
        rolldownOptions: { input: "virtual:vinext-client-entry" },
      },
    ]) {
      await build({
        root: FIXTURE,
        configFile: false,
        plugins: [
          vinext({ disableAppRouter: true, nextConfig: () => ({ deploymentId: DEPLOYMENT_ID }) }),
        ],
        logLevel: "silent",
        build: config,
      });
    }
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const started = await startProdServer({ port: 0, host: "127.0.0.1", outDir });
    server = "server" in started ? started.server : started;
    const address = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
  });

  it("preloads the stylesheet URLs the server linked", async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    const hrefs = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(
      (match) => match[1]!,
    );
    expect(hrefs.length).toBeGreaterThan(0);

    const javascript = await readClientJavaScript(path.join(outDir, "client"));
    for (const href of hrefs) {
      expect(href).toContain(`?dpl=${DEPLOYMENT_ID}`);
      const file = new URL(href, baseUrl).pathname;
      // The client names the stylesheet (in its preload list) with the URL the
      // server linked, so the preload helper reuses that link.
      expect(javascript).toContain(file);
      expect(javascript).toContain(href);
    }
  });
});
