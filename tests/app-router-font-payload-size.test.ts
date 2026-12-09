import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { closeProdServer, fetchRsc } from "./helpers.js";

// Issue #4975: a route's next/font @font-face text must not travel in RSC
// payloads. Next.js ships font CSS in the route's stylesheet files and links
// them, so the document's flight data and each navigation payload carry no
// @font-face rules; the build writes them to hashed CSS files the browser
// caches. Adapted from the reproduction in the issue's triage.
const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-font-route-isolation");
const outDir = path.resolve(FIXTURE_DIR, "dist");
const nodeModulesLink = path.join(FIXTURE_DIR, "node_modules");

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("App Router next/font CSS stays out of RSC payloads (production)", () => {
  let server: import("node:http").Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fs.rmSync(nodeModulesLink, { recursive: true, force: true });
    fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), nodeModulesLink);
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

  afterAll(async () => {
    await closeProdServer(server);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(nodeModulesLink, { recursive: true, force: true });
  });

  it("serves the document's @font-face rules from linked stylesheets, not inline", async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    expect(count(html, "@font-face")).toBe(0);

    const stylesheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+\.css)"/g)].map(
      (match) => match[1],
    );
    const css = (
      await Promise.all(stylesheets.map(async (href) => (await fetch(baseUrl + href)).text()))
    ).join("\n");
    expect(css).toMatch(/@font-face\s*\{[^}]*font-root\./);
  });

  it("sends no @font-face text in a navigation payload", async () => {
    const payload = await (await fetchRsc(baseUrl, "/b")).text();
    expect(count(payload, "@font-face")).toBe(0);
  });

  // cloudflare/vinext#5001: the class and variable rules of a server
  // module's fonts ship in its font CSS module as well, as next-font-loader's
  // CSS module holds them, so neither the document nor a payload carries any
  // font rule text, and the payload names the stylesheet instead.
  it("sends no font class rules in the document or a navigation payload", async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    expect(html).not.toContain("<style data-vinext-fonts");
    const payload = await (await fetchRsc(baseUrl, "/b")).text();
    expect(count(payload, "font-family")).toBe(0);
    expect(payload).toMatch(/"stylesheets":\["[^"]+\.css/);
  });
});
