// Ported from Next.js: test/production/app-dir/subresource-integrity/subresource-integrity.test.ts
// https://github.com/vercel/next.js/blob/canary/test/production/app-dir/subresource-integrity/subresource-integrity.test.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { collectSubresourceIntegrityManifest } from "../packages/vinext/src/build/subresource-integrity.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-subresource-integrity",
);

type Tag = { tag: string; url: string; integrity: string | undefined };

function attribute(tag: string, name: string): string | undefined {
  return tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
}

/** Every `<script src>` and `<link rel="modulepreload">` in a document. */
function scriptTags(html: string): Tag[] {
  const tags: Tag[] = [];
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/gi) ?? []) {
    const isScript = tag.startsWith("<script");
    if (!isScript && attribute(tag, "rel") !== "modulepreload") continue;
    const url = attribute(tag, isScript ? "src" : "href");
    if (url === undefined) continue;
    tags.push({ tag, url, integrity: attribute(tag, "integrity") });
  }
  return tags;
}

describe("App Router production build with experimental.sri", () => {
  let baseUrl = "";
  let fixtureDir = "";
  let server: import("node:http").Server | undefined;

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_SOURCE_DIR, "vinext-sri-");
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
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
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
  });

  async function sha384Of(url: string): Promise<string> {
    const response = await fetch(new URL(url, baseUrl));
    expect(response.status, url).toBe(200);
    const content = new Uint8Array(await response.arrayBuffer());
    return `sha384-${crypto.createHash("sha384").update(content).digest("base64")}`;
  }

  it("includes an integrity attribute on the scripts the page names", async () => {
    const response = await fetch(`${baseUrl}/node`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("hello world");

    const tags = scriptTags(html);
    const bootstrap = tags.find(
      (tag) => tag.tag.startsWith("<script") && /\sid="_R_"/.test(tag.tag),
    );
    expect(bootstrap, html).toBeDefined();
    expect(bootstrap!.integrity).toBe(await sha384Of(bootstrap!.url));

    // The chunks the browser entry imports, preinitialized ahead of it.
    const sidecar = fs.readFileSync(
      path.join(fixtureDir, "dist", "server", "vinext-client-assets.js"),
      "utf8",
    );
    const assets = JSON.parse(sidecar.replace(/^export default /, "").replace(/;\n$/, ""));
    const preinitModules: string[] = assets.appBootstrapPreinitModules ?? [];
    expect(preinitModules.length).toBeGreaterThan(0);
    for (const url of preinitModules) {
      const tag = tags.find((candidate) => candidate.url === url);
      expect(tag, `${url} in ${html}`).toBeDefined();
      expect(tag!.integrity, tag!.tag).toBeDefined();
    }

    // Chunks the Flight client loads for client references have none, as in
    // Next.js: "Flight does not currently support a way to provide integrity
    // hashes for these chunks".
    const clientReferenceChunks = new Set<string>(
      (assets.appClientReferenceChunks?.modules ?? []).flatMap(
        (module: { file: string; imports: string[] }) => [module.file, ...module.imports],
      ),
    );
    // Each integrity matches the bytes the server sends.
    let scriptsWithIntegrity = 0;
    for (const tag of tags) {
      if (tag.integrity === undefined) {
        expect(clientReferenceChunks.has(tag.url), tag.tag).toBe(true);
        continue;
      }
      scriptsWithIntegrity++;
      expect(tag.integrity, tag.tag).toBe(await sha384Of(tag.url));
    }
    expect(scriptsWithIntegrity).toBeGreaterThanOrEqual(2);
  });

  it("covers the bootstrap chunks with integrity in the error document a failed shell sends", async () => {
    // As Next.js's error document preinits its required scripts with their
    // integrity (app-render.tsx, errorPreinitScripts).
    const response = await fetch(`${baseUrl}/shell-error`);
    expect(response.status).toBe(500);
    const html = await response.text();
    const tags = scriptTags(html);

    const bootstrap = tags.find(
      (tag) => tag.tag.startsWith("<script") && /\sid="_R_"/.test(tag.tag),
    );
    expect(bootstrap, html).toBeDefined();
    expect(bootstrap!.integrity).toBe(await sha384Of(bootstrap!.url));

    const sidecar = fs.readFileSync(
      path.join(fixtureDir, "dist", "server", "vinext-client-assets.js"),
      "utf8",
    );
    const assets = JSON.parse(sidecar.replace(/^export default /, "").replace(/;\n$/, ""));
    const bootstrapChunks: string[] = [
      ...(assets.appBootstrapPreinitModules ?? []),
      ...(assets.appBootstrapPreloadModules ?? []),
      ...(assets.appRouteManifestModule ? [assets.appRouteManifestModule] : []),
    ];
    expect(bootstrapChunks.length).toBeGreaterThan(0);
    for (const url of bootstrapChunks) {
      const tag = tags.find((candidate) => candidate.url === url);
      expect(tag, `${url} in ${html}`).toBeDefined();
      expect(tag!.tag).toContain('rel="modulepreload"');
      expect(tag!.integrity, tag!.tag).toBe(await sha384Of(url));
      // Ahead of the entry's script, whose imports reuse it.
      expect(html.indexOf(tag!.tag)).toBeLessThan(html.indexOf(bootstrap!.tag));
    }
  });

  it("adds no integrity attribute to Pages Router documents", async () => {
    // As in Next.js: "pages router doesn't do integrity attribute yet".
    const response = await fetch(`${baseUrl}/pages`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("pages-sri");
    expect(scriptTags(html).length).toBeGreaterThan(0);
    expect(html).not.toContain("integrity=");
  });
});

describe("Pages Router production build with an unsupported experimental.sri algorithm", () => {
  let fixtureDir = "";

  afterAll(() => {
    if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
  });

  it("fails the build, as both Next.js bundlers do without an App Router", async () => {
    fixtureDir = await createIsolatedFixture(
      path.resolve(import.meta.dirname, "./fixtures/pages-subresource-integrity-invalid"),
      "vinext-sri-pages-",
    );
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const builder = await createBuilder({
        root: fixtureDir,
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir })],
        logLevel: "silent",
      });
      await expect(builder.buildApp()).rejects.toThrow("Unsupported SRI algorithm: not-a-hash");
    } finally {
      warn.mockRestore();
    }
  }, 120_000);
});

describe("collectSubresourceIntegrityManifest", () => {
  const file = "app/client.tsx";
  const bytes = () => fs.readFileSync(path.join(FIXTURE_SOURCE_DIR, file));

  it("hashes with an algorithm outside Next.js's schema that Node supports, as webpack does", () => {
    expect(
      collectSubresourceIntegrityManifest(
        FIXTURE_SOURCE_DIR,
        new Map([["/client.js", file]]),
        "md5",
      ),
    ).toEqual({
      "/client.js": `md5-${crypto.createHash("md5").update(bytes()).digest("base64")}`,
    });
  });

  it("fails the build for an algorithm Node can't hash with, as both Next.js bundlers do", () => {
    expect(() =>
      collectSubresourceIntegrityManifest(
        FIXTURE_SOURCE_DIR,
        new Map([["/client.js", file]]),
        "not-a-hash",
      ),
    ).toThrow("Unsupported SRI algorithm: not-a-hash");
  });
});
