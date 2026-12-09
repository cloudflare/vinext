/**
 * vinext runs `turbopack.rules` webpack loaders and module types like Next.js
 * 16.4.6 with Turbopack (cloudflare/vinext#5065 and #5067).
 *
 * Ported from Next.js:
 * - test/e2e/app-dir/webpack-loader-binary/webpack-loader-binary.test.ts
 * - test/e2e/app-dir/webpack-loader-ts-transform/webpack-loader-ts-transform.test.ts
 * - test/e2e/app-dir/webpack-loader-misc/webpack-loader-misc.test.ts
 * - test/e2e/app-dir/webpack-loader-conditions/webpack-loader-conditions.test.ts
 * - test/e2e/app-dir/webpack-loader-resource-query/webpack-loader-resource-query.test.js
 * - test/e2e/app-dir/webpack-loader-resolve/webpack-loader-resolve.test.ts
 * - test/e2e/app-dir/webpack-loader-fs/webpack-loader-fs.test.ts
 * - test/e2e/app-dir/webpack-loader-set-environment-variable/webpack-loader-set-environment-variable.test.ts
 * - test/e2e/turbopack-loader-config/index.test.ts
 * - test/e2e/app-dir/webpack-loader-module-type/webpack-loader-module-type.test.ts
 * - test/e2e/app-dir/import-meta-glob-text-type/import-meta-glob-text-type.test.ts
 * - test/e2e/app-dir/turbopack-loader-content-type/turbopack-loader-content-type.test.ts
 * https://github.com/vercel/next.js/tree/v16.4.6/test/e2e/app-dir
 */
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  buildAppFixture,
  closeProdServer,
  fetchHtml,
  startFixtureServer,
  type TestServerResult,
} from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-turbopack-loaders");

/** The text of the element with `id`, with React's text separators removed. */
function textOf(html: string, id: string): string | undefined {
  const match = new RegExp(`<p[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</p>`).exec(html);
  return match?.[1]!
    .replaceAll("<!-- -->", "")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
}

function expectServerOutput(html: string, mode: "development" | "production") {
  expect(textOf(html, "bytes")).toBe("Got a buffer of 18 bytes");
  expect(textOf(html, "typescript")).toBe("typescript from a loader");
  expect(textOf(html, "server-target")).toBe("node");
  expect(textOf(html, "mode")).toBe(mode);
  // SSR renders client components with the server target, so neither of the
  // browser rules applies, and the foreign module matches no rule.
  expect(textOf(html, "client-target")).toBe("node");
  expect(textOf(html, "server-conditions")).toBe('{"default":true}');
  expect(textOf(html, "client-conditions")).toBe('{"default":true}');
  expect(textOf(html, "foreign-client-conditions")).toBe("{}");
  expect(textOf(html, "reversed")).toBe("dlroW olleH");
  expect(textOf(html, "upper")).toBe("HELLO WORLD");
  expect(textOf(html, "custom-query")).toBe("HELLO WORLD");
  expect(textOf(html, "absolute")).toBe("absolute data");
  expect(textOf(html, "relative")).toBe("relative data");
  expect(textOf(html, "callback")).toBe("resolved-value.js");
  expect(textOf(html, "fs")).toBe("Buffer read: 18, string read: 'this is some data'");
  expect(textOf(html, "stub")).toBe(mode === "development" ? "stubbed on dev" : "stubbed on prod");
  expect(textOf(html, "svg")).toBe("The svg rendered");
  expect(textOf(html, "mdx")).toBe("# A note");
  expect(textOf(html, "raw-query")).toBe("HELLO WORLD");
  expect(textOf(html, "dotfile")).toBe("hidden brace");
  expect(textOf(html, "json")).toBe('{"name":"vinext","kind":"loader"}');
  // Turbopack's JSON modules are webpack-compatible CommonJS: keys are named exports.
  expect(textOf(html, "json-named")).toBe("vinext");
  expect(textOf(html, "json-type")).toBe('{"site":"vinext","typed":true}');
  expect(textOf(html, "json-type-named")).toBe("vinext");
  expect(textOf(html, "svg-url")).toMatch(
    mode === "production"
      ? /^\/_next\/static\/media\/test\.asset\.[0-9a-f]+\.svg\?dpl=loaders-test$/
      : // Dev serves the file, never a data URL, like a static image import.
        /^\/app\/test\.asset\.svg\?no-inline&v=[0-9a-f]{8}&dpl=loaders-test$/,
  );
  expect(textOf(html, "bytes-type")).toBe("Uint8Array");
  expect(textOf(html, "bytes-text")).toBe("hello world");
  expect(JSON.parse(textOf(html, "raw")!)).toBe("# alpha\n\nsome markdown\n");
  expect(textOf(html, "raw-equals-text")).toBe("true");
  expect(textOf(html, "renamed-type")).toBe("renamed, not raw");
  // `contentType` conditions match `data:` URL imports (turbopack-loader-content-type).
  expect(textOf(html, "data-text")).toBe("TEXT:Hello World");
  expect(textOf(html, "data-js")).toBe("Hello from loader");
  expect(textOf(html, "data-image")).toMatch(/^IMAGE:\d+ bytes$/);
}

describe("turbopack.rules loaders in production", () => {
  let server: Server | undefined;
  let outDir = "";
  let baseUrl = "";

  beforeAll(async () => {
    const entry = await buildAppFixture(FIXTURE_DIR);
    outDir = path.dirname(path.dirname(entry));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({ port: 0, outDir, noCompression: true }));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 120_000);

  afterAll(async () => {
    await closeProdServer(server);
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("renders the modules the loaders produce", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/");
    expect(res.status).toBe(200);
    expectServerOutput(html, "production");
    // The client build emits a `type: "asset"` module's file.
    const asset = await fetch(new URL(textOf(html, "svg-url")!, baseUrl));
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("<circle");
  });

  it("runs the loaders with the browser target and conditions in the client build", () => {
    const clientDir = path.join(outDir, "client");
    const clientFiles = fs
      .readdirSync(clientDir, { recursive: true, encoding: "utf8" })
      .map((file) => path.join(clientDir, file));
    const js = clientFiles
      .filter((file) => file.endsWith(".js"))
      .map((file) => fs.readFileSync(file, "utf8"))
      .join("\n");
    expect(js).toMatch(/[`"']web[`"']/);
    expect(js).not.toContain("__TARGET__");
    expect(js).toMatch(/\{browser:!0\}/);
    expect(js).toMatch(/\{browser:!0,foreign:!0\}/);
    const css = clientFiles
      .filter((file) => file.endsWith(".css"))
      .map((file) => fs.readFileSync(file, "utf8"))
      .join("\n");
    expect(css).toMatch(/\.tinted\{color:(?:rgb\(1,\s?2,\s?3\)|#010203)\}/);
  });
});

describe("turbopack.rules loaders in development", () => {
  let dev: TestServerResult;

  beforeAll(async () => {
    dev = await startFixtureServer(FIXTURE_DIR, { appRouter: true });
  }, 60_000);

  afterAll(async () => {
    await dev?.server.close();
  });

  it("renders the modules the loaders produce", async () => {
    const { res, html } = await fetchHtml(dev.baseUrl, "/");
    expect(res.status).toBe(200);
    expectServerOutput(html, "development");
    // The URL serves the file itself, not a JS module.
    const asset = await fetch(new URL(textOf(html, "svg-url")!, dev.baseUrl));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("image/svg+xml");
    expect(await asset.text()).toMatch(/^<svg/);
  });

  it("runs the loaders with the browser target and conditions for the client", async () => {
    const client = dev.server.environments.client;
    const target = await client.transformRequest("/app/client/client.misc-test.js");
    expect(target?.code).toContain('"web"');
    const conditions = await client.transformRequest("/app/file.cond.js");
    expect(conditions?.code).toMatch(/\{\s*"browser":\s*true\s*\}/);
    const css = await client.transformRequest("/app/styles.tint.css");
    expect(css?.code).toContain("rgb(1, 2, 3)");
    // Invalid UTF-8 fails a `type: "text"` module, as Turbopack's strict decode does.
    await expect(client.transformRequest("/app/invalid-utf8.notes")).rejects.toThrow(
      "is not valid UTF-8",
    );
    // A lossy decode would turn this JSON into valid JSON with U+FFFD.
    await expect(client.transformRequest("/app/invalid-utf8.conf")).rejects.toThrow(
      "is not valid UTF-8",
    );
    // `getLogger().error()` fails the module, as in Turbopack.
    await expect(client.transformRequest("/app/unused.logged.js")).rejects.toThrow(
      "logged failure",
    );
  });
});
