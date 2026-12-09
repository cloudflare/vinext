/**
 * #880: a root layout below a dynamic segment (`app/[locale]/layout.tsx`)
 * that returns `<html>`, `<head>` and `<body>` must be the whole document,
 * not nested inside another one. A nested document repeats `<head>`, so
 * crawlers read its JSON-LD twice ("multiple aggregate ratings").
 */
import path from "node:path";
import fs from "node:fs/promises";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-dynamic-root-document");

function expectOneDocument(html: string): void {
  for (const tag of ["<html", "<head", "<body"]) {
    expect(html.split(tag).length - 1, tag).toBe(1);
  }
  expect(html).toContain('<html lang="en"');
  expect(html.split('<script type="application/ld+json"').length - 1).toBe(1);
  expect(html).toContain('<h1 id="home">home</h1>');
}

describe("App Router document from a dynamic root layout (#880)", () => {
  const roots: string[] = [];

  afterAll(async () => {
    await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it("renders one document in dev", async () => {
    const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-dynamic-root-dev-");
    roots.push(root);
    const { server, baseUrl } = await startFixtureServer(root, { appRouter: true });
    try {
      const response = await fetch(`${baseUrl}/en`);
      expect(response.status).toBe(200);
      expectOneDocument(await response.text());
    } finally {
      await server.close();
    }
  }, 120_000);

  it("renders one document in a production build", async () => {
    const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-dynamic-root-prod-");
    roots.push(root);
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      host: "127.0.0.1",
      port: 0,
      outDir: path.join(root, "dist"),
      noCompression: true,
      silent: true,
    });
    try {
      const { port } = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/en`);
      expect(response.status).toBe(200);
      expectOneDocument(await response.text());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 300_000);
});
