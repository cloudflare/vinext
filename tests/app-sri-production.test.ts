import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { readClientEntryManifest } from "../packages/vinext/src/utils/client-entry-manifest.js";
import { closeProdServer, createIsolatedFixture } from "./helpers.js";

// Ported from Next.js test/production/app-dir/subresource-integrity
// ("includes an integrity attribute on scripts"), with its fixture: an App
// Router page on the node and edge runtimes, and a Pages Router page, which
// Next.js leaves without integrity attributes ("pages router doesn't do
// integrity attribute yet").
//
// The second case moves every asset URL with a basePath (which also becomes
// the asset prefix) and a deployment id: the hashes are keyed by the URLs the
// renderer emits. Adapted from cloudflare/vinext#4459 (james-elicx).
const FIXTURE_SOURCE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-sri");

describe.each([
  { name: "sha256", algorithm: "sha256", basePath: "", config: undefined },
  {
    name: "sha384 with basePath and deploymentId",
    algorithm: "sha384",
    basePath: "/base",
    config: `export default {
  basePath: "/base",
  deploymentId: "sri-deployment",
  experimental: { sri: { algorithm: "sha384" } },
};
`,
  },
] as const)("App Router production experimental.sri ($name)", ({ algorithm, basePath, config }) => {
  let baseUrl = "";
  let fixtureDir = "";
  let server: import("node:http").Server | undefined;

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_SOURCE_DIR, "vinext-app-sri-");
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    if (config) fs.writeFileSync(path.join(fixtureDir, "next.config.mjs"), config);
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(fixtureDir, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    expect(address && typeof address === "object").toBeTruthy();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 180_000);

  afterAll(async () => {
    await closeProdServer(server);
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  const readBuiltClientEntryManifest = () =>
    readClientEntryManifest(path.join(fixtureDir, "dist", "client"));

  /**
   * The served pathname of a file the client entry manifest names. Its paths
   * are relative to the client output directory, which already holds the
   * basePath (`base/_next/static/...`), so they map to URLs as they are.
   */
  const servedPath = (file: string) => `/${file}`;

  /**
   * The chunks the Flight runtime loads for client references. As in Next.js,
   * which can't pass integrity through Flight, these carry no hash.
   */
  function clientReferenceUrls(): Set<string> {
    const urls = new Set<string>();
    for (const module of readBuiltClientEntryManifest()?.appClientReferenceChunks?.modules ?? []) {
      for (const file of [module.file, ...module.imports, module.host?.file]) {
        if (file) urls.add(servedPath(file));
      }
    }
    return urls;
  }

  const scriptTags = (html: string) => html.match(/<script\b[^>]*\bsrc="[^"]+"[^>]*>/g) ?? [];
  const modulepreloadTags = (html: string) =>
    html.match(/<link\b[^>]*\brel="modulepreload"[^>]*>/g) ?? [];

  /**
   * Checks that every script tag and modulepreload link names the hash of the
   * bytes the server sends for that URL, except client reference chunks.
   * Returns the hashed URLs.
   */
  async function expectHashedTags(html: string): Promise<Set<string>> {
    const unhashed = clientReferenceUrls();
    const hashed = new Set<string>();
    for (const tag of [...scriptTags(html), ...modulepreloadTags(html)]) {
      const url = tag.match(/\b(?:src|href)="([^"]+)"/)![1]!;
      const integrity = tag.match(/\bintegrity="([^"]+)"/)?.[1];
      if (unhashed.has(new URL(url, baseUrl).pathname)) {
        expect(integrity, tag).toBeUndefined();
        continue;
      }
      const asset = await fetch(new URL(url, baseUrl));
      expect(asset.status).toBe(200);
      const digest = createHash(algorithm)
        .update(Buffer.from(await asset.arrayBuffer()))
        .digest("base64");
      expect(integrity, tag).toBe(`${algorithm}-${digest}`);
      hashed.add(new URL(url, baseUrl).pathname);
    }
    return hashed;
  }

  for (const runtime of ["node", "edge"] as const) {
    it(`includes an integrity attribute on scripts (${runtime} runtime)`, async () => {
      const response = await fetch(`${baseUrl}${basePath}/${runtime}`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("hello world");

      const scripts = scriptTags(html);
      expect(scripts.some((tag) => tag.includes('id="_R_"'))).toBe(true);
      expect(scripts.every((tag) => tag.includes(`src="${basePath}/_next/static/`))).toBe(true);

      const hashed = await expectHashedTags(html);
      // The bootstrap module and the chunks it preloads, as in Next.js's
      // "A pretty arbitrary number".
      expect(hashed.size).toBeGreaterThanOrEqual(2);
      const routeManifest = readBuiltClientEntryManifest()?.appRouteManifest;
      expect(routeManifest).toBeDefined();
      expect(hashed).toContain(servedPath(routeManifest!));
    });
  }

  it("leaves Pages Router scripts without integrity, as Next.js does", async () => {
    const response = await fetch(`${baseUrl}${basePath}/pages`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("pages-nonce");
    expect(scriptTags(html).length).toBeGreaterThan(0);
    expect(html).not.toContain("integrity=");
  });

  it.runIf(basePath === "")(
    "hashes the same chunks in the error document that replaces a failed shell",
    async () => {
      const page = await (await fetch(`${baseUrl}/node`)).text();
      const response = await fetch(`${baseUrl}/shell-error`);
      expect(response.status).toBe(500);
      const html = await response.text();
      expect(html).toContain("__next_error__");

      expect(await expectHashedTags(html)).toEqual(await expectHashedTags(page));
    },
  );
});
